import { and, eq, exists, inArray, or, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { trip, tripTrailer } from "../db/schema/index.js";

// The trips that still need a driver, truck or trailer: not completed and not
// cancelled. Driver and asset writes ask before archiving one, under the
// fleet lock that trip writes take too. Kept apart from src/trips/store.ts,
// which imports the asset store.
const OPEN = ["planned", "assigned", "dispatched", "in_transit", "delivered"] as const;

// Whether an unfinished trip names this driver, truck or trailer. Driver and
// asset archiving asks, under the fleet lock.
export async function openTripOf(
  db: Pick<Tx, "select">,
  who: { driverId: string } | { truckId: string } | { trailerId: string },
): Promise<string | null> {
  const cond =
    "driverId" in who
      ? or(eq(trip.driverId, who.driverId), eq(trip.coDriverId, who.driverId))
      : "truckId" in who
        ? eq(trip.truckId, who.truckId)
        : exists(
            db
              .select({ one: sql`1` })
              .from(tripTrailer)
              .where(and(eq(tripTrailer.tripId, trip.id), eq(tripTrailer.trailerId, who.trailerId))),
          );
  const [row] = await db
    .select({ tripNumber: trip.tripNumber })
    .from(trip)
    .where(and(cond, inArray(trip.status, [...OPEN])))
    .limit(1);
  return row?.tripNumber ?? null;
}
