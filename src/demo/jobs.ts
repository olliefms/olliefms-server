import { and, eq } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { demoTruck, principal } from "../db/schema/index.js";
import { UUID_RE } from "../ids.js";
import { enqueue } from "../jobs/queue.js";
import type { JobHandler } from "../jobs/runner.js";
import { currentDemoCode, isDemoCompany } from "./codes.js";
import { freshTrip, tripIsStale, tripMadeAt } from "./data.js";

// Keeps a demo company looking like a working day: demo.reset gives the truck a
// tablet was just paired to a fresh trip, and demo.refresh looks every quarter
// of an hour at the trucks whose tablets are in use.

export const DEMO_RESET_JOB = "demo.reset";
export const DEMO_REFRESH_JOB = "demo.refresh";
const EVERY_MS = 15 * 60_000;
// A trip younger than this is fresh enough for whoever pairs next, so that
// pairing over and over makes few trips.
const FRESH_MS = 10 * 60_000;
// A tablet not seen for this long is not in use; pairing again makes its trip.
const IN_USE_MS = 48 * 3_600_000;

export const queueDemoReset = (tx: Tx, truckId: string) =>
  enqueue(tx, {
    kind: DEMO_RESET_JOB,
    payload: { truckId },
    dedupeKey: `${DEMO_RESET_JOB}:${truckId}`,
    maxAttempts: 5,
  });

export const queueDemoRefresh = (db: Tx | Db, runAfter: Date) =>
  enqueue(db, { kind: DEMO_REFRESH_JOB, dedupeKey: DEMO_REFRESH_JOB, maxAttempts: 5, runAfter });

export async function resetDemoTruck(db: Db, truckId: string, now = new Date()): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (!(await isDemoCompany(tx))) return false;
    const [mine] = await tx.select().from(demoTruck).where(eq(demoTruck.truckId, truckId));
    const madeAt = mine?.tripId ? await tripMadeAt(tx, mine.tripId) : null;
    if (madeAt && now.getTime() - madeAt.getTime() < FRESH_MS) return false;
    return freshTrip(tx, truckId, now);
  });
}

// Undefined when there is no code any more, and so nothing to keep up.
export async function refreshDemo(db: Db, now = new Date()): Promise<number | undefined> {
  const live = await db.transaction(async (tx) => {
    const code = await currentDemoCode(tx);
    if (!code || code.expiresAt <= now || !(await isDemoCompany(tx))) return undefined;
    return tx
      .select({ truckId: demoTruck.truckId, tripId: demoTruck.tripId, seen: principal.lastSeenAt })
      .from(demoTruck)
      .innerJoin(principal, and(eq(principal.id, demoTruck.deviceId), eq(principal.status, "active")));
  });
  if (!live) return undefined;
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
  return made;
}

export function demoHandlers(db: Db, wake?: () => void): JobHandler[] {
  const backoff = { baseMs: 5_000, capMs: EVERY_MS };
  return [
    {
      kind: DEMO_RESET_JOB,
      lane: "default",
      maxAttempts: 5,
      backoff,
      async run({ truckId }) {
        if (typeof truckId !== "string" || !UUID_RE.test(truckId))
          throw new Error("demo.reset: names no truck");
        if (await resetDemoTruck(db, truckId)) wake?.();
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
