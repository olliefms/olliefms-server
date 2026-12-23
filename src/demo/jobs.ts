import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { demoTruck, principal } from "../db/schema/index.js";
import { enqueue } from "../jobs/queue.js";
import { type JobHandler, RetryableJobError } from "../jobs/runner.js";
import { currentDemoCode, isDemoCompany, revokeDemoCode } from "./codes.js";
import { clearDemoTruck, freshTrip, tripIsStale } from "./data.js";

// Keeps a demo company looking like a working day. demo.refresh, every quarter
// of an hour while there is a code or something to clear up, ends an expired
// code with its tablets, puts away what visitors whose tablets stopped had, and
// gives a truck in use another trip when its own is over or late.

export const DEMO_REFRESH_JOB = "demo.refresh";
const EVERY_MS = 15 * 60_000;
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
    const code = await currentDemoCode(tx);
    if (code && code.expiresAt <= now) await revokeDemoCode(tx, now);
    return code !== undefined && code.expiresAt > now;
  });

  const gone = await db
    .select({ truckId: demoTruck.truckId })
    .from(demoTruck)
    .where(isNotNull(demoTruck.retiredAt))
    .orderBy(asc(demoTruck.retiredAt))
    .limit(CLEAR_AT_MOST + 1);
  for (const { truckId } of gone.slice(0, CLEAR_AT_MOST)) {
    try {
      await db.transaction((tx) => clearDemoTruck(tx, truckId, now));
    } catch (err) {
      // Only untidy: nobody's tablet shows it. Not tried for ever.
      console.error(`demo truck ${truckId}: could not be put away`, err);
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
  return working || gone.length > CLEAR_AT_MOST ? made : undefined;
}

export function demoHandlers(db: Db, wake?: () => void): JobHandler[] {
  const backoff = { baseMs: 5_000, capMs: EVERY_MS };
  return [
    {
      kind: DEMO_REFRESH_JOB,
      lane: "default",
      recurring: true,
      heldWhenClosed: true,
      maxAttempts: 5,
      backoff,
      async run() {
        let made: number | undefined;
        try {
          made = await refreshDemo(db);
        } catch (err) {
          // A lost connection must not end the chain.
          throw new RetryableJobError(`the demo could not be looked after: ${err}`);
        }
        if (made === undefined) return;
        await queueDemoRefresh(db, new Date(Date.now() + EVERY_MS));
        if (made) wake?.();
      },
    },
  ];
}
