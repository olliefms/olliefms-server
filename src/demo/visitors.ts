import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { CliError } from "../cli/errors.js";
import type { Config, DemoVisitorsConfig } from "../config.js";
import type { Db, Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import { tenant } from "../db/schema/index.js";
import { type BlobStore, blobStoreFor } from "../documents/blobStore.js";
import { DEFAULT_TENANT_ID, requireTenantId, runInTenant } from "../tenancy/context.js";
import { deleteFiles, deleteRows, endVisitorDemo, jobsDone } from "../tenancy/deletion.js";
import { addTenant } from "../tenancy/ops.js";
import { stateOf } from "../tenancy/state.js";
import {
  dropVisitorDemo,
  findTenantBySlug,
  noteDemoReady,
  noteDemoUsed,
  type TenantRow,
  takeReadyDemo,
  visitorDemos,
} from "../tenancy/store.js";
import { noteTenant, TENANT_PLACEHOLDER } from "../tenancy/urls.js";
import { driveFleet } from "./drive.js";
import { SAMPLE_COMPANY, seedFleet } from "./fleet.js";

// A demo company for each visitor (docs/design/demo-company.md, DM11 to DM18):
// made when somebody presses a button on the demo's sign-in page, seen by them
// and whoever they give its address to, and deleted whole a day after it was
// last used.
//
// What tells one from every other company is tenant.demo_ends_at. It is set in
// one place, below, on a row that is being inserted; a trigger refuses to change
// it afterwards. Signing in without a password (demoKind, read from the database
// each time) and being deleted without notice (endVisitorDemo) both need it.

const HOUR = 3_600_000;
export const VISIT_IDLE_MS = 24 * HOUR;
export const VISIT_MAX_MS = 7 * 24 * HOUR;
// When no more fit, the one unused for longest makes room, but not one somebody
// may only have looked away from.
const MAY_GIVE_WAY_MS = 2 * HOUR;
// One that was opened and left at once is not waited for as long.
const LOOKED_IN_MS = 5 * 60_000;
const LOOKED_IN_GIVES_WAY_MS = 20 * 60_000;
// How many stand ready, for how long, and how long making one may take.
export const SPARES = 2;
const SPARE_FOR_MS = 48 * HOUR;
const MAKING_MS = 15 * 60_000;
// A write that began before the deletion did is over by then, as is the time each
// process trusts what it knows of a tenant (src/tenancy/service.ts).
const SETTLE_MS = 60_000;
const START_LOCK = 0x6f6c6c6476;
const SLUG = /^demo-[a-z2-7]{12}$/;

// Letters nobody can guess: whoever knows the address may look in.
const newSlug = () =>
  `demo-${Array.from(randomBytes(12), (b) => "abcdefghijklmnopqrstuvwxyz234567"[b & 31]).join("")}`;

export type VisitorAccounts = {
  // Readies the new company's identity provider, as its first request would.
  prepare(): Promise<void>;
  // The accounts anybody may sign in to, none with a password; the principal of
  // the one who drives.
  make(tx: Tx): Promise<{ driverPrincipalId: string }>;
};

// Whether the company the code runs as is a demo people start from, one made for
// a visitor, or neither. Read afresh: a sign-in depends on it.
export async function demoKind(db: Pick<Db, "select">): Promise<"front-door" | "visitor" | null> {
  const [row] = await db.select().from(tenant).where(eq(tenant.id, requireTenantId()));
  if (!row?.demo || stateOf(row) !== "active") return null;
  if (row.demoEndsAt === null) return "front-door";
  return row.demoUsedAt !== null && row.demoEndsAt.getTime() > Date.now() ? "visitor" : null;
}

export type Visit = { slug: string; baseUrl: string };
const visitOf = (row: TenantRow): Visit => ({ slug: row.slug, baseUrl: row.baseUrl as string });

// The visitor's demo with this slug, while it lasts.
export async function visitAt(db: Pick<Db, "select">, slug: string | undefined): Promise<Visit | undefined> {
  if (!slug || !SLUG.test(slug)) return undefined;
  const row = await findTenantBySlug(db, slug);
  if (!row?.demo || !row.demoEndsAt || !row.demoUsedAt || stateOf(row) !== "active") return undefined;
  return endsAt(row) > Date.now() ? visitOf(row) : undefined;
}

const usedAt = (row: TenantRow) => (row.demoUsedAt ?? row.createdAt).getTime();
const endsAt = (row: TenantRow) =>
  Math.min(
    (row.demoEndsAt as Date).getTime(),
    usedAt(row) + (row.demoUsedAt ? VISIT_IDLE_MS : row.demoReadyAt ? SPARE_FOR_MS : MAKING_MS),
  );

function mayGiveWay(row: TenantRow, now: number): boolean {
  if (!row.demoUsedAt) return false;
  const lookedIn = usedAt(row) - row.createdAt.getTime() < LOOKED_IN_MS;
  return now - usedAt(row) >= (lookedIn ? LOOKED_IN_GIVES_WAY_MS : MAY_GIVE_WAY_MS);
}

// Makes a demo that is nobody's yet. Undefined: as many as fit are in use, or
// spare is given and that many stand ready or are being made.
async function makeDemo(
  db: Db,
  config: Config,
  accounts: VisitorAccounts,
  spare?: number,
): Promise<TenantRow | undefined> {
  const settings = config.demoVisitors as DemoVisitorsConfig;
  const now = Date.now();
  // As the default company, which is what making one from the host runs as.
  const make = async (tx: Tx) => {
    await lockForTenant(tx, START_LOCK);
    const live = (await visitorDemos(tx)).filter((t) => t.deletedAt === null);
    if (spare !== undefined && live.filter((t) => !t.demoUsedAt && endsAt(t) > now).length >= spare)
      return undefined;
    if (live.length >= settings.max) {
      const [oldest] = live.filter((t) => mayGiveWay(t, now)).sort((a, b) => usedAt(a) - usedAt(b));
      if (!oldest || !(await endVisitorDemo(tx, oldest.id))) return undefined;
    }
    const slug = newSlug();
    return addTenant(tx, config, {
      slug,
      name: SAMPLE_COMPANY,
      baseUrl: settings.url.replace(TENANT_PLACEHOLDER, slug),
      demo: true,
      demoEndsAt: new Date(now + VISIT_MAX_MS),
    });
  };
  const row = await runInTenant(DEFAULT_TENANT_ID, () => db.transaction(make));
  if (!row) return undefined;
  noteTenant(row);
  try {
    await runInTenant(row.id, async () => {
      await accounts.prepare();
      await seedFleet(db, blobStoreFor(config.documents), accounts, new Date());
    });
    await noteDemoReady(db, row.id);
  } catch (err) {
    // Half made: the sweep takes it away.
    await endVisitorDemo(db, row.id);
    throw err;
  }
  return row;
}

const takeOne = (db: Db) => takeReadyDemo(db, new Date(Date.now() - SPARE_FOR_MS));

// A demo for a visitor: one that stands ready, or else made while they wait.
// Undefined: as many as fit are in use.
export async function startVisit(
  db: Db,
  config: Config,
  accounts: VisitorAccounts,
): Promise<Visit | undefined> {
  let row = await takeOne(db);
  // Another visitor may be given the one just made.
  for (let i = 0; !row && i < 2; i += 1) {
    if (!(await makeDemo(db, config, accounts))) return undefined;
    row = await takeOne(db);
  }
  return row && visitOf(row);
}

const SPARES_DRIVEN_EVERY_MS = 15 * 60_000;
let sparesDrivenAt = 0;

// Keeps some ready, since making one takes a while: at most one for each call.
// The trucks of those that wait are kept near the present, so that whoever is
// given one doesn't wait for hours of driving.
export async function keepSpares(db: Db, config: Config, accounts: VisitorAccounts): Promise<void> {
  await makeDemo(db, config, accounts, Math.min(SPARES, (config.demoVisitors as DemoVisitorsConfig).max));
  if (Date.now() - sparesDrivenAt < SPARES_DRIVEN_EVERY_MS) return;
  sparesDrivenAt = Date.now();
  for (const row of await visitorDemos(db)) {
    if (row.demoReadyAt && !row.demoUsedAt && stateOf(row) === "active") {
      noteTenant(row);
      await runInTenant(row.id, () => driveFleet(db));
    }
  }
}

// Somebody came in: their fleet is brought up to now before they see it.
export async function enterVisit(db: Db): Promise<void> {
  const id = requireTenantId();
  await noteDemoUsed(db, id);
  try {
    await driveFleet(db);
  } catch (err) {
    console.error(`demo ${id}: its trucks could not be moved`, err);
  }
}

// Ends the demos whose time is over and clears away those that ended. Returns
// how many went. One that can't be cleared yet is tried again at the next sweep.
export async function sweepVisits(db: Db, store: BlobStore, now = Date.now()): Promise<number> {
  let gone = 0;
  for (const row of await visitorDemos(db)) {
    try {
      if (row.deletedAt === null) {
        if (endsAt(row) <= now) await endIfOver(db, row.id, now);
        continue;
      }
      if (now - row.deletedAt.getTime() < SETTLE_MS) continue;
      await jobsDone(db, row.id, 0);
      await deleteFiles(store, row.id);
      await deleteRows(db, row.id);
      await dropVisitorDemo(db, row.id);
      gone += 1;
    } catch (err) {
      // A job of its is still running.
      if (!(err instanceof CliError)) console.error(`demo ${row.slug}: could not be cleared away`, err);
    }
  }
  return gone;
}

// Judged again under its lock: somebody may have come back this moment.
const endIfOver = (db: Db, id: string, now: number) =>
  db.transaction(async (tx) => {
    const [row] = await tx.select().from(tenant).where(eq(tenant.id, id)).for("update");
    if (row?.demoEndsAt && endsAt(row) <= now) await endVisitorDemo(tx, id);
  });

// The demos somebody is looking at, whose trucks move.
export async function visitsInUse(db: Pick<Db, "select">, withinMs: number): Promise<TenantRow[]> {
  const since = Date.now() - withinMs;
  return (await visitorDemos(db)).filter(
    (t) => stateOf(t) === "active" && t.demoUsedAt !== null && t.demoUsedAt.getTime() >= since,
  );
}

// Files and bytes a demo may hold: enough to try scanning a few papers.
export const DEMO_FILES = 60;
export const DEMO_FILE_BYTES = 40 * 1024 * 1024;
export async function uploadsFull(db: Pick<Db, "execute">, coming: number): Promise<boolean> {
  const { rows } = await db.execute<{ n: string; bytes: string }>(
    sql`select count(*) as n, coalesce(sum(size), 0) as bytes from blob`,
  );
  return Number(rows[0]?.n) >= DEMO_FILES || Number(rows[0]?.bytes) + coming > DEMO_FILE_BYTES;
}
