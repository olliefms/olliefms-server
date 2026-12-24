import { createHmac, randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { CliError } from "../cli/errors.js";
import type { Config, DemoVisitorsConfig } from "../config.js";
import type { Db, Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import { tenant } from "../db/schema/index.js";
import { type BlobStore, blobStoreFor } from "../documents/blobStore.js";
import { enqueue } from "../jobs/queue.js";
import { asSystem, DEFAULT_TENANT_ID, requireTenantId, runInTenant } from "../tenancy/context.js";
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
import { noteTenant, onTenantGone, TENANT_PLACEHOLDER } from "../tenancy/urls.js";
import { driveFleet } from "./drive.js";
import { SAMPLE_COMPANY, seedFleet } from "./fleet.js";

// A demo company for each visitor (docs/design/demo-company.md, DM11 to DM19):
// made when somebody presses a button on the demo's sign-in page, seen by them
// and whoever they give its address to, and deleted whole a day after it was
// last used, or sooner when others wait for its place.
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
const MAY_GIVE_WAY_MS = 30 * 60_000;
// One that was opened and left at once is not waited for as long.
const LOOKED_IN_MS = 5 * 60_000;
const LOOKED_IN_GIVES_WAY_MS = 10 * 60_000;
// How many stand ready, for how long, and how long making one may take.
export const SPARES = 3;
const SPARE_FOR_MS = 4 * HOUR;
// Another is made this long before one that waits is too old to give.
const REPLACED_MS = 10 * 60_000;
const MAKING_MS = 5 * 60_000;
// A write that began before the deletion did is over by then, as is the time each
// process trusts what it knows of a tenant (src/tenancy/service.ts).
const SETTLE_MS = 60_000;
// How many one network may have at a time: more on a server with more places,
// for an office or a trade show behind one address.
const perNetwork = (max: number) => Math.max(4, Math.floor(max / 5));
// A network with more than this many makes room for others when none is left.
const FAIR_SHARE = 3;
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
  const lookedIn = usedAt(row) - (row.demoGivenAt ?? row.createdAt).getTime() < LOOKED_IN_MS;
  return now - usedAt(row) >= (lookedIn ? LOOKED_IN_GIVES_WAY_MS : MAY_GIVE_WAY_MS);
}

// Where the demos are counted, made and given out, one caller at a time. As the
// default company, which is what making one from the host runs as.
const underLock = <T>(db: Db, fn: (tx: Tx, live: TenantRow[]) => Promise<T>): Promise<T> =>
  runInTenant(DEFAULT_TENANT_ID, () =>
    db.transaction(async (tx) => {
      await lockForTenant(tx, START_LOCK);
      return fn(
        tx,
        (await visitorDemos(tx)).filter((t) => t.deletedAt === null),
      );
    }),
  );

// Makes a demo that is nobody's yet, if fewer than wanted stand ready. One at a
// time, whatever the number of servers, and in a job, never while a request
// waits: it is seconds of work for the database that real companies use too.
async function makeDemo(db: Db, config: Config, accounts: VisitorAccounts, wanted: number): Promise<boolean> {
  const settings = config.demoVisitors as DemoVisitorsConfig;
  const row = await underLock(db, async (tx, live) => {
    const now = Date.now();
    const spare = live.filter((t) => !t.demoUsedAt && endsAt(t) > now + (t.demoReadyAt ? REPLACED_MS : 0));
    if (spare.length >= wanted || spare.some((t) => !t.demoReadyAt) || live.length >= settings.max)
      return undefined;
    const slug = newSlug();
    return addTenant(tx, config, {
      slug,
      name: SAMPLE_COMPANY,
      baseUrl: settings.url.replace(TENANT_PLACEHOLDER, slug),
      demo: true,
      demoEndsAt: new Date(now + VISIT_MAX_MS),
    });
  });
  if (!row) return false;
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
  return true;
}

export const DEMO_SPARES_JOB = "demo.spares";
export const queueDemoSpares = (db: Db, runAfter?: Date) =>
  asSystem(() =>
    enqueue(db, {
      kind: DEMO_SPARES_JOB,
      dedupeKey: DEMO_SPARES_JOB,
      maxAttempts: 5,
      ...(runAfter ? { runAfter } : {}),
    }),
  );

// "making": the next one is ready in half a minute or so. "full": as many as fit
// are in use. "theirs": this network has as many as one may.
export type Started = { visit: Visit } | { none: "making" | "full" | "theirs" };

const byLastUse = (a: TenantRow, b: TenantRow) => usedAt(a) - usedAt(b);

// The one whose place somebody else needs most: unused for long, or else the
// least used of the network that holds the most, if that is more than its share.
function toEnd(live: TenantRow[], now: number): TenantRow | undefined {
  const idle = live.filter((t) => mayGiveWay(t, now) || endsAt(t) <= now).sort(byLastUse)[0];
  if (idle) return idle;
  const held = new Map<string, TenantRow[]>();
  for (const t of live) if (t.demoNetwork) held.set(t.demoNetwork, [...(held.get(t.demoNetwork) ?? []), t]);
  const [most] = [...held.values()].sort((a, b) => b.length - a.length);
  return most && most.length > FAIR_SHARE ? most.sort(byLastUse)[0] : undefined;
}

// Gives a visitor a demo that stands ready. network: the one they come from,
// null when it isn't known, which is then not counted.
export async function startVisit(db: Db, config: Config, network: string | null): Promise<Started> {
  const { max } = config.demoVisitors as DemoVisitorsConfig;
  // Only to count by; nobody can read an address back from it without the secret.
  const from =
    network && createHmac("sha256", config.authSecret).update(`demo network ${network}`).digest("base64url");
  const started = await underLock(db, async (tx, all): Promise<Started> => {
    const now = Date.now();
    let live = all;
    const theirs = live.filter((t) => from !== null && t.demoNetwork === from && endsAt(t) > now);
    if (theirs.length >= perNetwork(max)) {
      const old = theirs.filter((t) => mayGiveWay(t, now)).sort(byLastUse)[0];
      if (!old) return { none: "theirs" };
      await endVisitorDemo(tx, old.id);
      live = live.filter((t) => t !== old);
    }
    const row = await takeReadyDemo(tx, new Date(now - SPARE_FOR_MS), from);
    if (row) return { visit: visitOf(row) };
    // None ready. Room is made for one unless one is on its way already.
    if (live.length >= max && !live.some((t) => !t.demoUsedAt && endsAt(t) > now)) {
      const old = toEnd(live, now);
      if (!old) return { none: "full" };
      await endVisitorDemo(tx, old.id);
    }
    return { none: "making" };
  });
  if ("visit" in started || started.none === "making") await queueDemoSpares(db);
  return started;
}

const SPARES_DRIVEN_EVERY_MS = 15 * 60_000;
let sparesDrivenAt = 0;

// Keeps some ready, since making one takes a while: at most one for each call.
// Whether it made one, so that there may be more to make. The trucks of those
// that wait are kept near the present, so that whoever is given one doesn't wait
// for hours of driving.
export async function keepSpares(db: Db, config: Config, accounts: VisitorAccounts): Promise<boolean> {
  const { max } = config.demoVisitors as DemoVisitorsConfig;
  const made = await makeDemo(db, config, accounts, Math.min(SPARES, max));
  if (Date.now() - sparesDrivenAt < SPARES_DRIVEN_EVERY_MS) return made;
  sparesDrivenAt = Date.now();
  for (const row of await visitorDemos(db)) {
    if (row.demoReadyAt && !row.demoUsedAt && stateOf(row) === "active") {
      noteTenant(row);
      await runInTenant(row.id, () => driveFleet(db));
    }
  }
  return made;
}

// Each demo's trucks are brought up to date at most this often by people coming in.
const ENTERED_EVERY_MS = 20_000;
const enteredAt = new Map<string, number>();
onTenantGone(({ id }) => enteredAt.delete(id));

// Somebody came in: their fleet is brought up to now before they see it.
export async function enterVisit(db: Db): Promise<void> {
  const id = requireTenantId();
  await noteDemoUsed(db, id);
  if (Date.now() - (enteredAt.get(id) ?? 0) < ENTERED_EVERY_MS) return;
  enteredAt.set(id, Date.now());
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
      // A file whose slow upload began before the end, and was stored since.
      await deleteFiles(store, row.id);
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
// The largest of them, and how many are taken in at a time by this process, from
// one demo and from all: each is held in memory whole.
export const DEMO_UPLOAD_BYTES = 6 * 1024 * 1024;
const UPLOADS_AT_ONCE = 2;
const UPLOADS_AT_ONCE_ALL = 20;
const uploading = new Map<string, number>();

// Runs fn as one of the current demo's uploads; undefined when it must wait.
export async function whileUploading<T>(fn: () => Promise<T>): Promise<{ done: T } | undefined> {
  const id = requireTenantId();
  const here = uploading.get(id) ?? 0;
  const all = [...uploading.values()].reduce((sum, n) => sum + n, 0);
  if (here >= UPLOADS_AT_ONCE || all >= UPLOADS_AT_ONCE_ALL) return undefined;
  uploading.set(id, here + 1);
  try {
    return { done: await fn() };
  } finally {
    const left = (uploading.get(id) ?? 1) - 1;
    if (left > 0) uploading.set(id, left);
    else uploading.delete(id);
  }
}

export async function uploadsFull(db: Pick<Db, "execute">, coming: number): Promise<boolean> {
  const { rows } = await db.execute<{ n: string; bytes: string }>(
    sql`select count(*) as n, coalesce(sum(size), 0) as bytes from blob`,
  );
  return Number(rows[0]?.n) >= DEMO_FILES || Number(rows[0]?.bytes) + coming > DEMO_FILE_BYTES;
}
