import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { loadStop, trip, tripStop } from "../db/schema/index.js";
import { writeEvent } from "../events/journal.js";
import { lockFleet } from "../fleet/common.js";
import { enqueue } from "../jobs/queue.js";
import { type JobHandler, RetryableJobError } from "../jobs/runner.js";
import { crewNotices } from "./notices.js";
import { settlePlans } from "./plans.js";
import { findTrip } from "./store.js";

// A trip's crew is told things that are not the trip's own: a load's
// appointments, numbers and instructions, a facility's name, address and
// instructions. A write to one of those queues trip.plan, which looks at the
// trips under way it touches, as a trip's own write does for itself. A job,
// because it takes the fleet write lock, which comes before a load's row.

export const PLAN_JOB = "trip.plan";
type Of = { loadId: string } | { facilityId: string };

export const askPlans = (tx: Tx, of: Of) =>
  enqueue(tx, {
    kind: PLAN_JOB,
    payload: of,
    dedupeKey: `${PLAN_JOB}:${"loadId" in of ? of.loadId : of.facilityId}`,
    maxAttempts: 5,
  });

async function tripsTold(db: Db, of: Of): Promise<string[]> {
  const rows = await db
    .selectDistinct({ id: trip.id })
    .from(trip)
    .innerJoin(tripStop, eq(tripStop.tripId, trip.id))
    .leftJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
    .where(
      and(
        inArray(trip.status, ["dispatched", "in_transit"]),
        "loadId" in of
          ? eq(loadStop.loadId, of.loadId)
          : and(
              or(eq(tripStop.facilityId, of.facilityId), eq(loadStop.facilityId, of.facilityId)),
              isNull(tripStop.actualDeparture),
            ),
      ),
    )
    .orderBy(asc(trip.id));
  return rows.map((r) => r.id);
}

// Safe to repeat: a version is written only when what the crew is told differs
// from the last one.
export async function planTrips(db: Db, of: Of, now = new Date()): Promise<number> {
  let told = 0;
  let failed: unknown;
  const settle = (id: string) =>
    db.transaction(async (tx) => {
      await lockFleet(tx);
      await tx.select({ id: trip.id }).from(trip).where(eq(trip.id, id)).for("update");
      const row = await findTrip(tx, id);
      if (!row) return;
      const actor = { kind: "system" } as const;
      const [settled] = await settlePlans(tx, null, row, actor, now);
      if (!settled) return;
      writeEvent(tx, {
        type: "trip.updated",
        entityKind: "trip",
        entityId: id,
        actor,
        payload: {
          changed: ["planVersion"],
          version: settled.version,
          owners: {
            driverIds: [row.driverId, row.coDriverId].filter((d): d is string => d !== null),
            truckId: row.truckId,
          },
        },
      });
      // One under way since before trips had versions starts at what it is now:
      // what changed is not known.
      if (settled.was) crewNotices(tx, row, settled);
      told += 1;
    });
  // One trip that fails holds up no other, and is tried again.
  for (const id of await tripsTold(db, of)) await settle(id).catch((error) => (failed = error));
  if (failed) throw new RetryableJobError(`trip.plan: ${failed instanceof Error ? failed.message : failed}`);
  return told;
}

export function planHandler(db: Db, wake?: () => void): JobHandler {
  return {
    kind: PLAN_JOB,
    lane: "default",
    maxAttempts: 5,
    backoff: { baseMs: 5_000, capMs: 5 * 60_000 },
    async run(payload) {
      const of =
        typeof payload.loadId === "string"
          ? { loadId: payload.loadId }
          : typeof payload.facilityId === "string"
            ? { facilityId: payload.facilityId }
            : undefined;
      if (!of) throw new Error("trip.plan: payload names no load or facility");
      if (await planTrips(db, of)) wake?.();
    },
  };
}
