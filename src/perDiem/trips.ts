import { and, asc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { trip, tripPlan, tripStop } from "../db/schema/index.js";
import type { Span, TripSpan } from "./days.js";

type Ride = Span & { truckId: string };
export type CrewTrip = TripSpan & {
  // From when it is theirs, dispatched ahead or not.
  from: number;
  // Still on it: it goes on their statement, not another's.
  present: boolean;
  // Its last arrival or departure; null: it got to no stop.
  lastStopAt: number | null;
  // Not delivered, completed or cancelled.
  open: boolean;
  // The trucks it went with, one after the other.
  rides: Ride[];
};

// The dispatched trips a driver was on since a moment, those given to another
// since included, and the part of each that was theirs. Who was on a trip in
// which truck, and when, is what its crew was told (trip_plan); a trip from
// before that was kept has only its present crew.
export async function crewTrips(
  db: Pick<Tx, "select">,
  driverId: string,
  since: Date,
  now: Date,
): Promise<CrewTrip[]> {
  const ended = sql`coalesce(${trip.deliveredAt}, ${trip.completedAt}, ${trip.cancelledAt})`;
  const rows = await db
    .select({
      id: trip.id,
      truckId: trip.truckId,
      dispatchedAt: trip.dispatchedAt,
      deliveredAt: trip.deliveredAt,
      completedAt: trip.completedAt,
      cancelledAt: trip.cancelledAt,
      lastStop: sql<
        string | null
      >`(select max(greatest(s.actual_arrival, s.actual_departure)) from ${tripStop} s where s.trip_id = ${trip}.id)`,
      present: sql<boolean>`${driverId}::uuid in (${trip.driverId}, coalesce(${trip.coDriverId}, ${trip.driverId}))`,
      firstIn: sql<
        string | null
      >`(select min(s.actual_arrival) from ${tripStop} s where s.trip_id = ${trip}.id)`,
    })
    .from(trip)
    .where(
      and(
        or(
          eq(trip.driverId, driverId),
          eq(trip.coDriverId, driverId),
          sql`${trip.id} in (select p.trip_id from trip_plan_driver p where p.driver_id = ${driverId}::uuid)`,
        ),
        isNotNull(trip.dispatchedAt),
        or(sql`${ended} is null`, sql`${ended} > ${since.toISOString()}`),
      ),
    );
  const plans = rows.length
    ? await db
        .select({ tripId: tripPlan.tripId, at: tripPlan.at, plan: tripPlan.plan })
        .from(tripPlan)
        .where(
          inArray(
            tripPlan.tripId,
            rows.map((r) => r.id),
          ),
        )
        .orderBy(asc(tripPlan.tripId), asc(tripPlan.version))
    : [];
  const out: CrewTrip[] = [];
  for (const t of rows) {
    const first = t.firstIn ? new Date(t.firstIn).getTime() : null;
    // Dispatched only on paper, after the fact: from its first stop.
    const from = Math.min((t.dispatchedAt as Date).getTime(), first ?? Number.POSITIVE_INFINITY);
    const to = (t.deliveredAt ?? t.completedAt ?? t.cancelledAt ?? now).getTime();
    const told = plans.filter((p) => p.tripId === t.id);
    const rides: Ride[] = [];
    let mine: Span | null = null;
    const versions = told.length
      ? told.map((p, i) => ({
          from: i === 0 ? from : p.at.getTime(),
          to: told[i + 1]?.at.getTime() ?? to,
          theirs: p.plan.state !== "taken_back" && p.plan.drivers.some((d) => d.id === driverId),
          truckId: p.plan.truck?.id ?? null,
        }))
      : [{ from, to, theirs: t.present, truckId: t.truckId }];
    for (const v of versions) {
      const [a, b] = [Math.max(from, v.from), Math.min(to, v.to)];
      if (!v.theirs || b <= a) continue;
      const had: Span | null = mine;
      mine = { from: had ? (had as Span).from : a, to: b };
      const last = rides.at(-1);
      if (!v.truckId) continue;
      if (last && last.truckId === v.truckId && last.to === a) last.to = b;
      else rides.push({ truckId: v.truckId, from: a, to: b });
    }
    // Put on it once it was over, to set the record straight: all of it theirs.
    if (!mine && t.present) {
      mine = { from, to };
      if (t.truckId) rides.push({ truckId: t.truckId, from, to });
    }
    if (!mine || mine.to <= mine.from) continue;
    // Cancelled before it got anywhere, the way out is all there is of it.
    const began = first ?? (t.cancelledAt ? from : null);
    out.push({
      id: t.id,
      present: t.present,
      lastStopAt: t.lastStop ? new Date(t.lastStop).getTime() : null,
      open: !(t.deliveredAt ?? t.completedAt ?? t.cancelledAt),
      ...(mine as Span),
      began: began === null || began >= mine.to ? null : Math.max(mine.from, began),
      rides,
    });
  }
  // One dispatched while another was still being driven has its truck only
  // once that one is over.
  out.sort((a, b) => (a.began ?? a.from) - (b.began ?? b.from));
  for (const [i, t] of out.entries()) {
    const free = Math.max(...out.slice(0, i).map((b) => b.to), Number.NEGATIVE_INFINITY);
    const start = Math.min(free, t.began ?? t.to);
    t.rides = t.rides.map((r) => ({ ...r, from: Math.max(r.from, start) })).filter((r) => r.to > r.from);
  }
  return out;
}
