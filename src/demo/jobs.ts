import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { Config } from "../config.js";
import type { Db, Tx } from "../db/client.js";
import { demoTruck, principal } from "../db/schema/index.js";
import { blobStoreFor } from "../documents/blobStore.js";
import { enqueue } from "../jobs/queue.js";
import type { JobHandler } from "../jobs/runner.js";
import { asSystem, runInTenant } from "../tenancy/context.js";
import { currentDemoCode, isDemoCompany, revokeDemoCode } from "./codes.js";
import { clearDemoTruck, freshTrip, tripIsStale } from "./data.js";
import { driveFleet } from "./drive.js";
import {
  DEMO_SPARES_JOB,
  keepSpares,
  queueDemoSpares,
  sweepVisits,
  type VisitorAccounts,
  visitsInUse,
} from "./visitors.js";

// Keeps a demo company looking like a working day. demo.refresh, every quarter
// of an hour while there is a code or something to clear up, ends an expired
// code with its tablets, puts away what visitors whose tablets stopped had, and
// gives a truck in use another trip when its own is over or late.

export const DEMO_REFRESH_JOB = "demo.refresh";
const EVERY_MS = 15 * 60_000;
// What still can't be put away after this long is left as it is.
const GIVE_UP_MS = 24 * 3_600_000;
// Clearing up is spread out, so it never keeps other companies' jobs waiting.
const CLEAR_AT_MOST = 20;
// A tablet not seen for this long is not in use.
const IN_USE_MS = 48 * 3_600_000;

export const queueDemoRefresh = (db: Tx | Db, runAfter: Date) =>
  enqueue(db, { kind: DEMO_REFRESH_JOB, dedupeKey: DEMO_REFRESH_JOB, maxAttempts: 5, runAfter });

// How many trips it made, or undefined when there is no code any more and
// nothing left to clear up.
export async function refreshDemo(db: Db, now = new Date()): Promise<number | undefined> {
  if (!(await isDemoCompany(db))) return undefined;
  const working = await db.transaction(async (tx) => {
    await revokeDemoCode(tx, now, true);
    return (await currentDemoCode(tx)) !== undefined;
  });

  // In no order, so that some that fail don't keep the rest waiting.
  const gone = await db
    .select({ truckId: demoTruck.truckId, retiredAt: demoTruck.retiredAt })
    .from(demoTruck)
    .where(isNotNull(demoTruck.retiredAt))
    .orderBy(sql`random()`)
    .limit(CLEAR_AT_MOST);
  for (const { truckId, retiredAt } of gone) {
    try {
      await db.transaction((tx) => clearDemoTruck(tx, truckId, now));
    } catch (err) {
      // Only untidy: nobody's tablet shows it.
      console.error(`demo truck ${truckId}: could not be put away`, err);
      if (retiredAt && now.getTime() - retiredAt.getTime() > GIVE_UP_MS)
        await db.delete(demoTruck).where(eq(demoTruck.truckId, truckId));
    }
  }

  const live = await db
    .select({ truckId: demoTruck.truckId, tripId: demoTruck.tripId, seen: principal.lastSeenAt })
    .from(demoTruck)
    .innerJoin(principal, and(eq(principal.id, demoTruck.deviceId), eq(principal.status, "active")))
    .where(isNull(demoTruck.retiredAt));
  let made = 0;
  for (const { truckId, tripId, seen } of live) {
    if (!seen || now.getTime() - seen.getTime() > IN_USE_MS) continue;
    // One truck's trouble keeps no other from being looked after.
    try {
      const done = await db.transaction(
        async (tx) => (await tripIsStale(tx, tripId, now)) && (await freshTrip(tx, truckId, now)),
      );
      if (done) made += 1;
    } catch (err) {
      console.error(`demo truck ${truckId}: its trip could not be made afresh`, err);
    }
  }
  const [left] = await db
    .select({ truckId: demoTruck.truckId })
    .from(demoTruck)
    .where(isNotNull(demoTruck.retiredAt))
    .limit(1);
  return working || left ? made : undefined;
}

// Visitors' demos (src/demo/visitors.ts), for as long as the server runs: their
// trucks move while somebody looks, and the demos whose time is over go.
export const DEMO_DRIVE_JOB = "demo.drive";
export const DEMO_SWEEP_JOB = "demo.sweep";
const DRIVE_EVERY_MS = 30_000;
const SWEEP_EVERY_MS = 5 * 60_000;
const SPARES_EVERY_MS = 60_000;
const LOOKING_MS = 10 * 60_000;
// What one run may take; those it did not reach come first in the next, more or
// less, as each run takes them in another order.
const DRIVE_AT_MOST_MS = 20_000;
// The pause after a run is at least this many times as long as the run, so that
// however many demos are in use, moving their trucks takes at most a quarter of
// the time and leaves the database to real companies.
const PAUSE_TIMES = 3;
export const pauseAfter = (tookMs: number) => Math.max(DRIVE_EVERY_MS, PAUSE_TIMES * tookMs);

const queueFor = (kind: string) => (db: Db, runAfter?: Date) =>
  asSystem(() => enqueue(db, { kind, dedupeKey: kind, maxAttempts: 5, ...(runAfter ? { runAfter } : {}) }));
export const queueDemoDrive = queueFor(DEMO_DRIVE_JOB);
export const queueDemoSweep = queueFor(DEMO_SWEEP_JOB);
export { DEMO_SPARES_JOB, queueDemoSpares };

export async function driveVisits(db: Db): Promise<void> {
  const until = Date.now() + DRIVE_AT_MOST_MS;
  const inUse = (await visitsInUse(db, LOOKING_MS))
    .map((t) => ({ id: t.id, turn: Math.random() }))
    .sort((a, b) => a.turn - b.turn);
  for (const { id } of inUse) {
    if (Date.now() > until) return;
    try {
      await runInTenant(id, () => driveFleet(db));
    } catch (err) {
      console.error(`demo ${id}: its trucks could not be moved`, err);
    }
  }
}

export function demoHandlers(
  db: Db,
  config: Config,
  accounts: VisitorAccounts | undefined,
  wake?: () => void,
): JobHandler[] {
  const store = blobStoreFor(config.documents);
  const backoff = { baseMs: 5_000, capMs: EVERY_MS };
  return [
    {
      kind: DEMO_SPARES_JOB,
      lane: "demo",
      outside: "never",
      recurring: true,
      maxAttempts: 5,
      backoff,
      async run() {
        // Switched off since it was queued: it ends.
        if (!config.demoVisitors || !accounts) return;
        const made = await keepSpares(db, config, accounts);
        await queueDemoSpares(db, new Date(Date.now() + (made ? 0 : SPARES_EVERY_MS)));
        if (made) wake?.();
      },
    },
    {
      kind: DEMO_DRIVE_JOB,
      lane: "demo",
      outside: "never",
      recurring: true,
      maxAttempts: 5,
      backoff,
      async run() {
        const began = Date.now();
        await driveVisits(db);
        await queueDemoDrive(db, new Date(Date.now() + pauseAfter(Date.now() - began)));
      },
    },
    {
      kind: DEMO_SWEEP_JOB,
      lane: "demo",
      outside: "never",
      recurring: true,
      maxAttempts: 5,
      backoff,
      async run() {
        await sweepVisits(db, store);
        await queueDemoSweep(db, new Date(Date.now() + SWEEP_EVERY_MS));
      },
    },
    {
      kind: DEMO_REFRESH_JOB,
      lane: "default",
      recurring: true,
      heldWhenClosed: true,
      maxAttempts: 5,
      backoff,
      async run() {
        const made = await refreshDemo(db);
        if (made === undefined) return;
        await queueDemoRefresh(db, new Date(Date.now() + EVERY_MS));
        if (made) wake?.();
      },
    },
  ];
}
