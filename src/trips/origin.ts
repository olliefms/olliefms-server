import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { facility, loadStop, trip, tripStop } from "../db/schema/index.js";
import type { TripRow } from "./store.js";

// Where a chained trip starts: the last stop not skipped of the trip before,
// unless that one was cancelled. It is the place the routing service is asked
// from (legsOfTrips, src/routing/store.ts); keep the two rules the same.
export type TripOrigin = {
  tripId: string;
  tripNumber: string;
  owners: Pick<TripRow, "driverId" | "coDriverId" | "truckId">;
  place: { id: string; name: string; city: string; state: string };
  zone: string;
  departedAt: Date | null;
};

// By the id of the trip that starts there. Worked out when read, never stored.
export async function originsOf(
  db: Pick<Tx, "selectDistinctOn">,
  trips: ReadonlyArray<Pick<TripRow, "id" | "previousTripId">>,
): Promise<Map<string, TripOrigin>> {
  const before = [...new Set(trips.flatMap((t) => (t.previousTripId === null ? [] : [t.previousTripId])))];
  if (!before.length) return new Map();
  const rows = await db
    .selectDistinctOn([tripStop.tripId], {
      tripId: trip.id,
      tripNumber: trip.tripNumber,
      driverId: trip.driverId,
      coDriverId: trip.coDriverId,
      truckId: trip.truckId,
      facilityId: facility.id,
      name: facility.name,
      city: facility.city,
      state: facility.state,
      ownZone: tripStop.timezone,
      loadZone: loadStop.timezone,
      departedAt: tripStop.actualDeparture,
    })
    .from(tripStop)
    .innerJoin(trip, eq(trip.id, tripStop.tripId))
    .leftJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
    .innerJoin(facility, eq(facility.id, sql`coalesce(${tripStop.facilityId}, ${loadStop.facilityId})`))
    .where(and(inArray(tripStop.tripId, before), isNull(tripStop.skippedAt), isNull(trip.cancelledAt)))
    .orderBy(tripStop.tripId, desc(tripStop.position));
  const ends = new Map(
    rows.map((r): [string, TripOrigin] => [
      r.tripId,
      {
        tripId: r.tripId,
        tripNumber: r.tripNumber,
        owners: { driverId: r.driverId, coDriverId: r.coDriverId, truckId: r.truckId },
        place: { id: r.facilityId, name: r.name, city: r.city, state: r.state },
        zone: (r.ownZone ?? r.loadZone) as string,
        departedAt: r.departedAt,
      },
    ]),
  );
  return new Map(
    trips.flatMap((t) => {
      const end = t.previousTripId === null ? undefined : ends.get(t.previousTripId);
      return end ? [[t.id, end] as const] : [];
    }),
  );
}
