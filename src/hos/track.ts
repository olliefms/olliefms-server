import { and, eq, gt, inArray, isNotNull, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { facility, loadStop, position, trip, tripStop, truckSeat } from "../db/schema/index.js";
import { SERVICE_STOP_KINDS } from "../db/schema/trip.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { currentTenantId } from "../tenancy/context.js";
import { type Chunk, SEEN_EVERY, type StopVisit, type Track } from "./parked.js";
import { MINUTE } from "./rules.js";

// What the trucks of drivers did since their hours were entered, read from
// their positions for src/hos/parked.ts. Only a driver alone in a truck: with
// two aboard nobody can tell from outside who drove or slept.

// Positions no better than this say nothing of whether a truck moved.
const WORST_ACCURACY_METERS = 500;
// Taken off the distance between two positions before it counts as moving.
const JITTER_METERS = { least: 50, most: 100 };
// 5 mph: what an ELD takes for driving.
const MOVING_METERS_PER_SECOND = 2.2;
const SAME_PLACE_METERS = 400;
// An odometer that did not turn says the truck stood however long it was silent.
const ODOMETER_STOOD_MILES = 0.2;
const METERS_PER_DEGREE = 111_320;
// 110 mph.
const NO_TRUCK_METERS_PER_SECOND = 49;
// A truck swapped on the trip and in its seat a little apart.
const SWAP = 15 * MINUTE;

type Asked = { driverId: string; since: Date };
type Ride = { driverId: string; truckId: string; from: number; to: number };

const overlap = (a: { from: number; to: number }, b: { from: number; to: number }) =>
  Math.min(a.to, b.to) - Math.max(a.from, b.from);

// The truck each driver was in, by the seats and else their trips; a driver
// not alone in it, or whom the two place in different trucks, is left out.
async function ridesOf(db: Pick<Tx, "select">, asked: Asked[], now: number) {
  const ids = asked.map((a) => a.driverId);
  const oldest = new Date(Math.min(...asked.map((a) => a.since.getTime())));
  const sinceStart = or(isNull(truckSeat.unseatedAt), gt(truckSeat.unseatedAt, oldest));
  const own = await db
    .select({ truckId: truckSeat.truckId })
    .from(truckSeat)
    .where(and(inArray(truckSeat.driverId, ids), sinceStart));
  const ended = sql`coalesce(${trip.deliveredAt}, ${trip.completedAt}, ${trip.cancelledAt})`;
  const live = and(
    isNotNull(trip.dispatchedAt),
    isNotNull(trip.truckId),
    or(sql`${ended} is null`, sql`${ended} > ${oldest.toISOString()}`),
  );
  const tripColumns = {
    id: trip.id,
    truckId: trip.truckId,
    driverId: trip.driverId,
    coDriverId: trip.coDriverId,
    dispatchedAt: trip.dispatchedAt,
    crewSince: trip.crewSince,
    ended: sql<string | null>`${ended}`,
  };
  const ownTrips = await db
    .select({ truckId: trip.truckId })
    .from(trip)
    .where(and(live, or(inArray(trip.driverId, ids), inArray(trip.coDriverId, ids))));
  const trucks = [...new Set([...own, ...ownTrips].flatMap((r) => (r.truckId ? [r.truckId] : [])))];
  if (!trucks.length) return { rides: [], tripsOf: new Map<string, string[]>() };
  const seats = (
    await db
      .select({
        truckId: truckSeat.truckId,
        driverId: truckSeat.driverId,
        from: truckSeat.seatedAt,
        to: truckSeat.unseatedAt,
      })
      .from(truckSeat)
      .where(and(inArray(truckSeat.truckId, trucks), sinceStart, lt(truckSeat.seatedAt, new Date(now))))
  ).map((s) => ({ ...s, from: s.from.getTime(), to: s.to?.getTime() ?? now }));
  const trips = (
    await db
      .select(tripColumns)
      .from(trip)
      .where(and(live, inArray(trip.truckId, trucks)))
  ).map((t) => ({
    id: t.id,
    truckId: t.truckId as string,
    crew: [t.driverId, t.coDriverId].filter((d): d is string => d !== null),
    from: Math.max((t.dispatchedAt as Date).getTime(), t.crewSince.getTime()),
    to: t.ended ? new Date(t.ended).getTime() : now,
  }));
  const rides: Ride[] = [];
  const tripsOf = new Map<string, string[]>();
  for (const { driverId, since } of asked) {
    const clip = <T extends { from: number; to: number }>(x: T): T[] => {
      const from = Math.max(x.from, since.getTime());
      return x.to > from ? [{ ...x, from }] : [];
    };
    const mine = trips.filter((t) => t.crew.includes(driverId)).flatMap(clip);
    const sat = seats.filter((s) => s.driverId === driverId).flatMap(clip);
    const at: Ride[] = (sat.length ? sat : mine).map((r) => ({
      driverId,
      truckId: r.truckId,
      from: r.from,
      to: r.to,
    }));
    const others =
      mine.some((t) => t.crew.length > 1) ||
      at.some(
        (r) =>
          seats.some((s) => s.driverId !== driverId && s.truckId === r.truckId && overlap(s, r) > 0) ||
          trips.some(
            (t) =>
              t.truckId === r.truckId &&
              t.crew.length > 0 &&
              !t.crew.includes(driverId) &&
              overlap(t, r) > SWAP,
          ) ||
          mine.some((t) => t.truckId !== r.truckId && overlap(t, r) > SWAP),
      );
    if (others) continue;
    rides.push(...at);
    tripsOf.set(
      driverId,
      mine.map((t) => t.id),
    );
  }
  return { rides, tripsOf };
}

// A truck's positions one after the other, as columns: a week of them is read
// at once for a whole page of drivers.
export type Points = {
  at: number[];
  lat: number[];
  lng: number[];
  accuracy: (number | null)[];
  odometer: (number | null)[];
};

const metersBetween = (p: Points, i: number, j: number) => {
  const [lat0, lng0, lat, lng] = [p.lat[i], p.lng[i], p.lat[j], p.lng[j]] as [number, number, number, number];
  return METERS_PER_DEGREE * Math.hypot(lat - lat0, (lng - lng0) * Math.cos((lat * Math.PI) / 180));
};

// Without the lone positions that jump away and back, when a rough fix or a
// speed no truck has says it was the GPS and not the truck.
function withoutStrays(p: Points): number[] {
  const kept = p.at.length ? [0] : [];
  for (let i = 1; i < p.at.length; i++) {
    const last = kept.at(-1) as number;
    if (i + 1 < p.at.length && metersBetween(p, last, i + 1) <= JITTER_METERS.most) {
      const away = metersBetween(p, last, i);
      const [before, at, after] = [p.at[last], p.at[i], p.at[i + 1]] as [number, number, number];
      const fastest = away / Math.max(1, Math.min(at - before, after - at) / 1000);
      if (
        away > JITTER_METERS.most &&
        ((p.accuracy[i] ?? 0) > JITTER_METERS.most || fastest > NO_TRUCK_METERS_PER_SECOND)
      ) {
        continue;
      }
    }
    kept.push(i);
  }
  return kept;
}

// What each position says of the time since the one before, those alike put
// together: standing only while all of it is one spot, so that a slow crawl
// out of a yard does not spoil the night before it.
export function chunksFrom(p: Points): Chunk[] {
  const out: Chunk[] = [];
  const kept = withoutStrays(p);
  for (let n = 1; n < kept.length; n++) {
    const [h, i] = [kept[n - 1], kept[n]] as [number, number];
    const [from, to] = [p.at[h], p.at[i]] as [number, number];
    if (to <= from) continue;
    const [lat0, lng0, lat, lng] = [p.lat[h], p.lng[h], p.lat[i], p.lng[i]] as [
      number,
      number,
      number,
      number,
    ];
    const meters = metersBetween(p, h, i);
    const jitter = Math.min(
      JITTER_METERS.most,
      Math.max(p.accuracy[i] ?? 0, p.accuracy[h] ?? 0, JITTER_METERS.least),
    );
    const [odo0, odo] = [p.odometer[h] ?? null, p.odometer[i] ?? null];
    const stood =
      meters <= SAME_PLACE_METERS &&
      odo0 !== null &&
      odo !== null &&
      Math.abs(odo - odo0) < ODOMETER_STOOD_MILES;
    const kind: Chunk["kind"] = stood
      ? "still"
      : to - from > SEEN_EVERY
        ? "silent"
        : (meters - jitter) / ((to - from) / 1000) >= MOVING_METERS_PER_SECOND
          ? "moving"
          : "still";
    const last = out.at(-1);
    const [south, north] = [Math.min(lat0, lat), Math.max(lat0, lat)];
    const [west, east] = [Math.min(lng0, lng), Math.max(lng0, lng)];
    if (last && last.kind === kind && last.to === from && kind !== "silent") {
      const whole = {
        south: Math.min(last.south, south),
        north: Math.max(last.north, north),
        west: Math.min(last.west, west),
        east: Math.max(last.east, east),
      };
      const wide = Math.max(
        whole.north - whole.south,
        (whole.east - whole.west) * Math.cos((lat * Math.PI) / 180),
      );
      if (kind === "moving" || wide * METERS_PER_DEGREE <= JITTER_METERS.most) {
        Object.assign(last, whole, { to });
        continue;
      }
    }
    out.push({ from, to, kind, south, north, west, east });
  }
  return out;
}

// What was made of a ride's positions up to an hour ago, so that a list asked
// for all day does not read a week of them each time. Good while as many
// positions lie there as did: one that came late, or was pruned, reads it anew.
type Read = { until: number; count: number; own: boolean; chunks: Chunk[] };
const read = new Map<string, Read>();
const MAX_READ = 1_000;
const SETTLED = 60 * MINUTE;
const RIDES_AT_ONCE = 10;
export const forgetTracks = () => read.clear();

// What the truck did on each ride. Its own device and telematics are believed
// before the driver's phone, which may be in their pocket somewhere else.
async function chunksOf(db: Pick<Tx, "execute">, rides: Ride[], now: number): Promise<Map<string, Chunk[]>> {
  const out = new Map<string, Chunk[]>();
  for (let i = 0; i < rides.length; i += RIDES_AT_ONCE) {
    const some = rides.slice(i, i + RIDES_AT_ONCE);
    for (const [n, chunks] of await readRides(db, some, now)) {
      const ride = some[n] as Ride;
      const own = out.get(ride.driverId) ?? [];
      out.set(ride.driverId, own);
      for (const c of chunks) {
        // A pair from just before the ride tells of its first minutes.
        if (c.to > ride.from) own.push({ ...c, from: Math.max(c.from, ride.from) });
      }
    }
  }
  for (const own of out.values()) own.sort((a, b) => a.from - b.from);
  return out;
}

async function readRides(db: Pick<Tx, "execute">, rides: Ride[], now: number) {
  const iso = (ms: number) => new Date(ms).toISOString();
  const keyOf = (r: Ride) => `${currentTenantId()}:${r.driverId}:${r.truckId}:${r.from}`;
  const before = rides.map((r) => {
    const had = read.get(keyOf(r));
    return had && had.until <= r.to ? had : undefined;
  });
  const asked = sql.join(
    rides.map((r, i) => {
      const had = before[i];
      return sql`(${i}::int, ${r.driverId}::uuid, ${r.truckId}::uuid, ${iso(r.from - SEEN_EVERY)}::timestamptz,
        ${iso(r.to)}::timestamptz, ${had ? iso(had.until) : null}::timestamptz, ${had?.count ?? null}::int,
        ${had?.own ?? null}::boolean)`;
    }),
    sql`, `,
  );
  // As text, which JSON.parse reads far faster than the driver reads arrays.
  const column = (value: SQL) => sql`array_agg(${value} order by p.recorded_at, p.id)::text`;
  const counts = sql`(p.accuracy_meters is null or p.accuracy_meters <= ${WORST_ACCURACY_METERS})
      and case when s.own then p.source <> ${DRIVER_KIND}
               else p.source = ${DRIVER_KIND} and p.driver_id = s.driver_id end`;
  const result = await db.execute(sql`
    with asked(ride, driver_id, truck_id, since, until, had_until, had_count, had_own) as (values ${asked}),
    sourced as materialized (
      select a.*, exists (
        select 1 from ${position} p
        where p.truck_id = a.truck_id and p.recorded_at between a.since and a.until
          and p.source <> ${DRIVER_KIND}) as own
      from asked a
    ),
    known as materialized (
      select s.*, coalesce(s.own = s.had_own and s.had_count = (
        select count(*) from ${position} p
        where p.truck_id = s.truck_id and p.recorded_at between s.since and s.had_until and ${counts}), false) as same
      from sourced s
    )
    select s.ride, s.own, s.same, ${column(sql`(extract(epoch from p.recorded_at) * 1000)::bigint`)} as at,
           ${column(sql`p.lat`)} as lat, ${column(sql`p.lng`)} as lng,
           ${column(sql`p.accuracy_meters`)} as accuracy, ${column(sql`p.odometer_miles`)} as odometer
    from known s
    join ${position} p on p.truck_id = s.truck_id and p.recorded_at <= s.until
      and p.recorded_at >= case when s.same then s.had_until else s.since end and ${counts}
    group by s.ride, s.own, s.same`);
  const list = (text: unknown) => JSON.parse(`[${String(text).slice(1, -1).replaceAll("NULL", "null")}]`);
  const out = new Map<number, Chunk[]>();
  for (const r of result.rows as Array<Record<string, unknown>>) {
    const n = Number(r.ride);
    const points: Points = {
      at: list(r.at),
      lat: list(r.lat),
      lng: list(r.lng),
      accuracy: list(r.accuracy),
      odometer: list(r.odometer),
    };
    const had = r.same ? before[n] : undefined;
    out.set(n, [...(had?.chunks ?? []), ...chunksFrom(points)]);
    // Up to a position nothing later can make a stray of, or doubt.
    const settled = withoutStrays(points).filter(
      (i) => (points.at[i] as number) <= now - SETTLED && points.at[i + 1] !== points.at[i],
    );
    const upto = settled.at(-1);
    if (!upto || upto + 1 >= points.at.length) continue;
    const key = keyOf(rides[n] as Ride);
    const slice = <T>(x: T[]) => x.slice(0, upto + 1);
    read.delete(key);
    read.set(key, {
      until: points.at[upto] as number,
      // Those of the moment read up to before are read again.
      count: (had ? had.count - points.at.filter((at) => at === had.until).length : 0) + upto + 1,
      own: r.own as boolean,
      chunks: [
        ...(had?.chunks ?? []),
        ...chunksFrom({
          at: slice(points.at),
          lat: slice(points.lat),
          lng: slice(points.lng),
          accuracy: slice(points.accuracy),
          odometer: slice(points.odometer),
        }),
      ],
    });
    for (const oldest of read.keys()) {
      if (read.size <= MAX_READ) break;
      read.delete(oldest);
    }
  }
  return out;
}

async function stopsOf(db: Pick<Tx, "select">, tripIds: string[]) {
  const out = new Map<string, StopVisit[]>();
  if (!tripIds.length) return out;
  const rows = await db
    .select({
      tripId: tripStop.tripId,
      kind: sql<string>`coalesce(${loadStop.type}, ${tripStop.kind})`,
      arrived: tripStop.actualArrival,
      departed: tripStop.actualDeparture,
      lat: facility.lat,
      lng: facility.lng,
    })
    .from(tripStop)
    .leftJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
    .innerJoin(facility, eq(facility.id, sql`coalesce(${tripStop.facilityId}, ${loadStop.facilityId})`))
    .where(and(inArray(tripStop.tripId, tripIds), isNull(tripStop.skippedAt)));
  for (const r of rows) {
    if (!SERVICE_STOP_KINDS.includes(r.kind)) continue;
    const list = out.get(r.tripId) ?? [];
    out.set(r.tripId, list);
    list.push({
      arrived: r.arrived?.getTime() ?? null,
      departed: r.departed?.getTime() ?? null,
      lat: r.lat,
      lng: r.lng,
    });
  }
  return out;
}

// By driver, what their truck did since; without one, nothing to go by.
export async function tracksOf(
  db: Pick<Tx, "select" | "execute">,
  asked: Asked[],
  now: number,
): Promise<Map<string, Track>> {
  const out = new Map<string, Track>();
  if (!asked.length) return out;
  const { rides, tripsOf } = await ridesOf(db, asked, now);
  const chunks = await chunksOf(db, rides, now);
  const stops = await stopsOf(db, [...new Set([...chunks.keys()].flatMap((id) => tripsOf.get(id) ?? []))]);
  for (const [driverId, list] of chunks) {
    if (!list.length) continue;
    out.set(driverId, {
      chunks: list,
      stops: (tripsOf.get(driverId) ?? []).flatMap((id) => stops.get(id) ?? []),
    });
  }
  return out;
}
