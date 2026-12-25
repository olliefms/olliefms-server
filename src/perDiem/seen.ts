import { and, eq, gt, inArray, isNull, lte, or, type SQL, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { facility, loadStop, tripStop, truckSeat } from "../db/schema/index.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { haversineMiles, localDay } from "../ifta/distance.js";
import type { Place, Seen, Span } from "./days.js";
import type { CrewTrip } from "./trips.js";

// Where a driver was, as far as their trucks, their phone and their trips'
// stops tell, for src/perDiem/days.ts.

// One point for each of these.
const EVERY_SECONDS = 600;
// Positions no better than this don't say where a truck was.
const WORST_ACCURACY_METERS = 500;
// Trucks swapped in the seat and on the trip this far apart are no conflict.
const SWAP = 3_600_000;

// The way home after the last delivery is part of no trip: this long after one,
// its truck is still with its driver unless somebody else has it.
const WAY_HOME = 24 * 3_600_000;

const overlap = (a: Span, b: Span) => Math.min(a.to, b.to) - Math.max(a.from, b.from);

// What is left of a span without these.
function without(span: Span, taken: Span[]): Span[] {
  let left = [span];
  for (const t of taken)
    left = left.flatMap((s) =>
      overlap(s, t) <= 0
        ? [s]
        : [
            { from: s.from, to: t.from },
            { from: t.to, to: s.to },
          ].filter((x) => x.to > x.from),
    );
  return left;
}

// When somebody else had the truck next, from this moment on.
async function takenOver(tx: Tx, driverId: string, truckId: string, from: number): Promise<number> {
  const start = sql`${new Date(from).toISOString()}::timestamptz`;
  const { rows } = await tx.execute<{ at: string | null }>(sql`
    select extract(epoch from min(at)) * 1000 as at from (
      select greatest(s.seated_at, ${start}) as at from truck_seat s
      where s.truck_id = ${truckId}::uuid and s.driver_id <> ${driverId}::uuid
        and (s.unseated_at is null or s.unseated_at > ${start})
      union all
      select greatest(t.dispatched_at, ${start}) from trip t
      where t.truck_id = ${truckId}::uuid and t.dispatched_at is not null
        and t.driver_id <> ${driverId}::uuid and t.co_driver_id is distinct from ${driverId}::uuid
        and coalesce(t.delivered_at, t.completed_at, t.cancelled_at, 'infinity') > ${start}
    ) x`);
  const at = rows[0]?.at;
  return at === null || at === undefined ? Number.POSITIVE_INFINITY : Number(at);
}

type Point = Seen & { phone: boolean };

async function points(tx: Tx, driverId: string, whose: SQL, span: Span): Promise<Point[]> {
  if (span.to <= span.from) return [];
  const { rows } = await tx.execute<{ at: string; lat: number; lng: number; phone: boolean }>(sql`
    select distinct on (phone, slot) at, lat, lng, phone
    from (
      select extract(epoch from recorded_at) * 1000 as at, lat, lng, source = ${DRIVER_KIND} as phone,
        floor(extract(epoch from recorded_at) / ${EVERY_SECONDS}::int) as slot
      from position
      where ${whose}
        and recorded_at >= ${new Date(span.from).toISOString()}::timestamptz
        and recorded_at < ${new Date(span.to).toISOString()}::timestamptz
        and (source <> ${DRIVER_KIND} or driver_id = ${driverId}::uuid)
        and coalesce(accuracy_meters, 0) <= ${WORST_ACCURACY_METERS}::int
    ) p
    order by phone, slot, at`);
  return rows.map((p) => ({ at: Number(p.at), lat: p.lat, lng: p.lng, phone: p.phone }));
}

export async function seenOf(
  tx: Tx,
  driverId: string,
  trips: CrewTrip[],
  homes: { places: Place[]; miles: number },
  since: Date,
  now: Date,
  zone: string,
): Promise<{ seen: Seen[]; doubts: Span[] }> {
  const window = { from: since.getTime(), to: now.getTime() };
  const clip = <T extends Span>(s: T): T => ({
    ...s,
    from: Math.max(s.from, window.from),
    to: Math.min(s.to, window.to),
  });
  const seats = (
    await tx
      .select({ truckId: truckSeat.truckId, from: truckSeat.seatedAt, to: truckSeat.unseatedAt })
      .from(truckSeat)
      .where(
        and(
          eq(truckSeat.driverId, driverId),
          or(isNull(truckSeat.unseatedAt), gt(truckSeat.unseatedAt, since)),
          lte(truckSeat.seatedAt, now),
        ),
      )
  ).map((s) => clip({ truckId: s.truckId, from: s.from.getTime(), to: (s.to ?? now).getTime() }));
  const inTruck = (truckId: string, s: Span) => points(tx, driverId, sql`truck_id = ${truckId}::uuid`, s);

  let trucks: Point[] = [];
  for (const s of seats) trucks.push(...(await inTruck(s.truckId, s)));
  const away = (p: Place) =>
    homes.places.every((h) => haversineMiles(h.lat, h.lng, p.lat, p.lng) > homes.miles);
  const doubts: Span[] = [];
  for (const r of trips.flatMap((t) => t.rides.map(clip))) {
    // Where no seat says otherwise, the trip's truck is theirs.
    for (const s of without(r, seats)) trucks.push(...(await inTruck(r.truckId, s)));
    // Signed in to another truck all along: one left signed in, or a trip whose
    // truck was changed and not written down. The one that went somewhere was
    // likely theirs, and somebody has to look.
    if (seats.some((s) => s.truckId === r.truckId && overlap(s, r) > 0)) continue;
    for (const seat of seats.filter((s) => overlap(s, r) > SWAP)) {
      const both = { from: Math.max(seat.from, r.from), to: Math.min(seat.to, r.to) };
      const other = await inTruck(r.truckId, both);
      doubts.push(both);
      if (!other.some(away)) continue;
      trucks = trucks.filter((p) => p.at < both.from || p.at >= both.to).concat(other);
    }
  }
  const rides = trips.flatMap((t) => t.rides);
  for (const t of trips) {
    const last = t.rides.at(-1);
    if (!t.present || !last || last.to + WAY_HOME <= window.from) continue;
    const to = Math.min(last.to + WAY_HOME, await takenOver(tx, driverId, last.truckId, last.to));
    for (const s of without(clip({ from: last.to, to }), [...seats, ...rides]))
      trucks.push(...(await inTruck(last.truckId, s)));
  }
  // Their phone says where they are with no truck too.
  const alone = await points(tx, driverId, sql`driver_id = ${driverId}::uuid and truck_id is null`, window);

  const stops: Seen[] = [];
  if (trips.length) {
    const rows = await tx
      .select({
        tripId: tripStop.tripId,
        arrived: tripStop.actualArrival,
        left: tripStop.actualDeparture,
        lat: facility.lat,
        lng: facility.lng,
      })
      .from(tripStop)
      .leftJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
      .innerJoin(facility, sql`${facility.id} = coalesce(${tripStop.facilityId}, ${loadStop.facilityId})`)
      .where(
        inArray(
          tripStop.tripId,
          trips.map((t) => t.id),
        ),
      );
    for (const s of rows) {
      const t = clip(trips.find((x) => x.id === s.tripId) as CrewTrip);
      for (const at of [s.arrived?.getTime(), s.left?.getTime()]) {
        if (at === undefined || s.lat === null || s.lng === null) continue;
        if (at >= t.from && at <= t.to) stops.push({ at, lat: s.lat, lng: s.lng, stop: true });
      }
    }
  }
  // Each source only for the days a better one is silent.
  const seen: Seen[] = [];
  const told = new Set<string>();
  const dayOf = (s: Seen) => localDay(new Date(s.at), zone);
  const phone = [...trucks.filter((p) => p.phone), ...alone];
  for (const source of [trucks.filter((p) => !p.phone), phone, stops]) {
    const kept = source.filter((s) => !told.has(dayOf(s)));
    seen.push(...kept.map(({ at, lat, lng, stop }) => ({ at, lat, lng, ...(stop ? { stop } : {}) })));
    for (const s of kept) told.add(dayOf(s));
  }
  return { seen: seen.sort((a, b) => a.at - b.at), doubts };
}
