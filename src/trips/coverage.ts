import { type AnyColumn, and, eq, exists, inArray, isNotNull, isNull, or, type SQL, sql } from "drizzle-orm";
import type { RecordOwners } from "../core/auth/reach.js";
import type { Tx } from "../db/client.js";
import { loadStop, trip, tripStop } from "../db/schema/index.js";

// What trips say about loads: which trip carries each planned stop, and
// whether the load is delivered. Read by the load store and the trip store,
// so it imports neither.

const carriesLoad = (db: Pick<Tx, "select">, loadId: string) =>
  exists(
    db
      .select({ one: sql`1` })
      .from(tripStop)
      .innerJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
      .where(and(eq(tripStop.tripId, trip.id), eq(loadStop.loadId, loadId), isNull(tripStop.skippedAt))),
  );

export type StopCoverage = {
  tripId: string;
  tripNumber: string;
  actualArrival: Date | null;
  actualDeparture: Date | null;
};

// When a load was delivered: the last departure from its delivery stops, once
// every one of them has a departure on a trip that is not cancelled (a stop
// skipped there does not count). Null otherwise, and for a load with no
// delivery stop.
export async function deliveredAtOf(
  db: Pick<Tx, "select">,
  loadIds: string[],
): Promise<Map<string, Date | null>> {
  const out = new Map<string, Date | null>();
  if (!loadIds.length) return out;
  const rows = await db
    .select({
      loadId: loadStop.loadId,
      at: sql<string | null>`max(${tripStop.actualDeparture})`,
    })
    .from(loadStop)
    .leftJoin(
      tripStop,
      and(
        eq(tripStop.loadStopId, loadStop.id),
        isNull(tripStop.skippedAt),
        isNotNull(tripStop.actualDeparture),
        exists(
          db
            .select({ one: sql`1` })
            .from(trip)
            .where(and(eq(trip.id, tripStop.tripId), isNull(trip.cancelledAt))),
        ),
      ),
    )
    .where(and(inArray(loadStop.loadId, loadIds), eq(loadStop.type, "delivery")))
    .groupBy(loadStop.loadId, loadStop.id);
  const byLoad = new Map<string, Array<string | null>>();
  for (const r of rows) byLoad.set(r.loadId, [...(byLoad.get(r.loadId) ?? []), r.at]);
  for (const id of loadIds) {
    const times = byLoad.get(id) ?? [];
    out.set(
      id,
      !times.length || times.some((t) => t === null)
        ? null
        : new Date(Math.max(...times.map((t) => new Date(t as string).getTime()))),
    );
  }
  return out;
}

export const loadDeliveredAt = async (db: Pick<Tx, "select">, loadId: string) =>
  (await deliveredAtOf(db, [loadId])).get(loadId) ?? null;

// The live trip stops on a load's stops, per load stop: on trips not
// cancelled, and not skipped. What load reads show next to each planned stop.
export async function coverageOf(
  db: Pick<Tx, "select">,
  loadIds: string[],
): Promise<
  Map<
    string,
    { tripId: string; tripNumber: string; actualArrival: Date | null; actualDeparture: Date | null }
  >
> {
  const out = new Map();
  if (!loadIds.length) return out;
  const rows = await db
    .select({
      loadStopId: tripStop.loadStopId,
      tripId: trip.id,
      tripNumber: trip.tripNumber,
      actualArrival: tripStop.actualArrival,
      actualDeparture: tripStop.actualDeparture,
    })
    .from(tripStop)
    .innerJoin(trip, eq(trip.id, tripStop.tripId))
    .innerJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
    .where(and(inArray(loadStop.loadId, loadIds), isNull(trip.cancelledAt), isNull(tripStop.skippedAt)));
  for (const { loadStopId, ...r } of rows) if (loadStopId) out.set(loadStopId, r);
  return out;
}

// Whether any trip that is not cancelled carries a stop of this load.
export async function loadOnLiveTrip(db: Pick<Tx, "select">, loadId: string): Promise<string | null> {
  const [row] = await db
    .select({ tripNumber: trip.tripNumber })
    .from(trip)
    .where(and(isNull(trip.cancelledAt), carriesLoad(db, loadId)))
    .limit(1);
  return row?.tripNumber ?? null;
}

// The drivers and truck of each trip, not cancelled, with a stop on the load:
// whose load it is, for :self reach.
export async function loadOwners(db: Pick<Tx, "select">, loadId: string): Promise<RecordOwners[]> {
  const rows = await db
    .select({ driverId: trip.driverId, coDriverId: trip.coDriverId, truckId: trip.truckId })
    .from(trip)
    .where(and(isNull(trip.cancelledAt), carriesLoad(db, loadId)));
  return rows.map((r) => ({ driverProfileIds: [r.driverId, r.coDriverId], truckId: r.truckId }));
}

// A condition on a load row: a trip not cancelled, of this driver or truck,
// has a stop on it that is not skipped.
export const carriedBy = (
  db: Pick<Tx, "select">,
  loadIdColumn: SQL | AnyColumn,
  who: { driverId: string } | { truckId: string },
) =>
  exists(
    db
      .select({ one: sql`1` })
      .from(tripStop)
      .innerJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
      .innerJoin(trip, eq(trip.id, tripStop.tripId))
      .where(
        and(
          eq(loadStop.loadId, loadIdColumn),
          isNull(trip.cancelledAt),
          isNull(tripStop.skippedAt),
          "driverId" in who
            ? or(eq(trip.driverId, who.driverId), eq(trip.coDriverId, who.driverId))
            : eq(trip.truckId, who.truckId),
        ),
      ),
  );
