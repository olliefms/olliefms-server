import { and, asc, desc, eq, gt, gte, inArray, isNull, lte, ne, or, type SQL, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Db, Tx } from "../db/client.js";
import {
  driver,
  iftaProfile,
  iftaReturn,
  type PositionSource,
  position,
  trip,
  truck,
  truckSeat,
} from "../db/schema/index.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { assetUnavailable, driverUnavailable, tooManyRequests } from "../http/problems.js";
import { UNDER_WAY } from "../policy/positions.js";
import { METERS_PER_MILE } from "../routing/router.js";

// Every write to the position table, and its reads. Positions never go in the
// event journal (issue #19) and write no event: a write here is one insert,
// and the geofence is judged afterwards by a job (src/positions/geofence.ts).

export type PositionRow = typeof position.$inferSelect;

export type PositionPoint = {
  recordedAt: Date;
  lat: number;
  lng: number;
  accuracyMeters?: number | null | undefined;
  headingDegrees?: number | null | undefined;
  speedMph?: number | null | undefined;
  odometerMiles?: number | null | undefined;
  truckId: string | null;
  driverId: string | null;
};

export type RecordedPositions = {
  accepted: number;
  duplicates: number;
  // The trucks and drivers whose new points were stored, for the geofence.
  points: Array<Pick<PositionRow, "truckId" | "driverId" | "source" | "recordedAt" | "lat" | "lng">>;
};

// The truck a driver sat in at each moment, from the seat history. Null where
// they sat in none.
async function seatsOf(db: Pick<Tx, "select">, driverId: string, times: Date[]): Promise<(string | null)[]> {
  if (!times.length) return [];
  const first = new Date(Math.min(...times.map((t) => t.getTime())));
  const last = new Date(Math.max(...times.map((t) => t.getTime())));
  const seats = await db
    .select({ truckId: truckSeat.truckId, from: truckSeat.seatedAt, to: truckSeat.unseatedAt })
    .from(truckSeat)
    .where(
      and(
        eq(truckSeat.driverId, driverId),
        lte(truckSeat.seatedAt, last),
        or(isNull(truckSeat.unseatedAt), gt(truckSeat.unseatedAt, first)),
      ),
    );
  return times.map((t) => seats.find((s) => s.from <= t && (s.to === null || s.to > t))?.truckId ?? null);
}

export type PositionLimits = { minIntervalSeconds: number; hourlyLimit: number };

// Refuses a driver's app or a truck's device once it had hourlyLimit points
// stored in the last hour; it sends the rest later. By arrival, not by when
// they were taken, so a backlog is only slowed down.
async function assertHourly(tx: Tx, principalId: string, limit: number) {
  const [r] = await tx
    .select({
      wait: sql<number>`ceil(3600 - extract(epoch from clock_timestamp() - ${position.receivedAt}))::int`,
    })
    .from(position)
    .where(
      and(
        eq(position.reportedBy, principalId),
        sql`${position.receivedAt} > clock_timestamp() - interval '1 hour'`,
      ),
    )
    .orderBy(desc(position.receivedAt))
    .offset(limit - 1)
    .limit(1);
  if (r) throw tooManyRequests(`At most ${limit} positions an hour from one sender`, Math.max(1, r.wait));
}

// The points at least seconds apart: those too near one the sender already has
// stored for the same truck or driver are dropped, then those too near the
// last one kept. A point that read the odometer is never dropped for one that
// didn't (IFTA wants the reading).
async function spaced(
  tx: Tx,
  principalId: string,
  points: PositionPoint[],
  seconds: number,
): Promise<PositionPoint[]> {
  const rows = points.map((p, i) => ({
    i,
    at: p.recordedAt.toISOString(),
    truck: p.truckId,
    driver: p.driverId,
    read: p.odometerMiles != null,
  }));
  const near = await tx.execute<{ i: number }>(sql`
    select g.i from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
      as g(i int, at timestamptz, truck uuid, driver uuid, read boolean)
    where exists (
      select 1 from ${position} p
      where p.reported_by = ${principalId}
        and p.recorded_at > g.at - make_interval(secs => ${seconds})
        and p.recorded_at < g.at + make_interval(secs => ${seconds})
        and p.truck_id is not distinct from g.truck and p.driver_id is not distinct from g.driver
        and (p.odometer_miles is not null or not g.read))`);
  const taken = new Set(near.rows.map((r) => Number(r.i)));
  const kept = new Map<string, PositionPoint[]>();
  const inOrder = points
    .filter((_, i) => !taken.has(i))
    .sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime());
  for (const p of inOrder) {
    const key = `${p.truckId}:${p.driverId}`;
    const track = kept.get(key) ?? [];
    kept.set(key, track);
    const last = track.at(-1);
    if (!last || p.recordedAt.getTime() - last.recordedAt.getTime() >= seconds * 1000) track.push(p);
    else if (last.odometerMiles == null && p.odometerMiles != null) track[track.length - 1] = p;
  }
  return [...kept.values()].flat();
}

// Stores the points. A point the same sender already sent for the same moment
// is a duplicate and ignored, so a batch sent again adds nothing. Points older
// than ones already held are stored too: a device that was offline sends its
// backlog late. A driver's own points name the truck they sat in then. Points
// closer together than minIntervalSeconds are thinned out, and count as
// duplicates.
export async function recordPositions(
  tx: Tx,
  actor: SignedIn,
  source: PositionSource,
  given: PositionPoint[],
  limits: PositionLimits,
): Promise<RecordedPositions> {
  if (!given.length) return { accepted: 0, duplicates: 0, points: [] };
  // One batch at a time per sender, so neither limit is passed by sending many at once.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`position:${actor.principalId}`}, 0))`,
  );
  if (source !== "integration" && limits.hourlyLimit > 0) {
    await assertHourly(tx, actor.principalId, limits.hourlyLimit);
  }
  let points = given;
  if (source === DRIVER_KIND) {
    const driverId = given[0]?.driverId as string;
    const seats = await seatsOf(
      tx,
      driverId,
      given.map((p) => p.recordedAt),
    );
    points = given.map((p, i) => ({ ...p, truckId: seats[i] ?? null }));
  }
  if (source === "integration") {
    const truckIds = [...new Set(points.map((p) => p.truckId).filter((v): v is string => v !== null))];
    const driverIds = [...new Set(points.map((p) => p.driverId).filter((v): v is string => v !== null))];
    if (truckIds.length) {
      const found = await tx.select({ id: truck.id }).from(truck).where(inArray(truck.id, truckIds));
      if (found.length !== truckIds.length)
        throw assetUnavailable("No truck has one of these truckId values");
    }
    if (driverIds.length) {
      const found = await tx.select({ id: driver.id }).from(driver).where(inArray(driver.id, driverIds));
      if (found.length !== driverIds.length)
        throw driverUnavailable("No driver has one of these driverId values");
    }
  }
  if (limits.minIntervalSeconds > 0) {
    points = await spaced(tx, actor.principalId, points, limits.minIntervalSeconds);
  }
  if (!points.length) return { accepted: 0, duplicates: given.length, points: [] };
  const rows = await tx
    .insert(position)
    .values(
      points.map((p) => ({
        truckId: p.truckId,
        driverId: p.driverId,
        recordedAt: p.recordedAt,
        lat: p.lat,
        lng: p.lng,
        accuracyMeters: p.accuracyMeters ?? null,
        headingDegrees: p.headingDegrees ?? null,
        speedMph: p.speedMph ?? null,
        odometerMiles: p.odometerMiles == null ? null : p.odometerMiles.toFixed(1),
        source,
        reportedBy: actor.principalId,
      })),
    )
    .onConflictDoNothing({
      target: [position.reportedBy, position.recordedAt, position.truckId, position.driverId],
    })
    .returning({
      truckId: position.truckId,
      driverId: position.driverId,
      source: position.source,
      recordedAt: position.recordedAt,
      lat: position.lat,
      lng: position.lng,
    });
  return { accepted: rows.length, duplicates: given.length - rows.length, points: rows };
}

export type PositionQuery = {
  limit: number;
  truckId?: string | undefined;
  driverId?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  after?: { at: Date; id: number } | undefined;
};

// A truck's or a driver's points in time order, oldest first.
export function listPositions(db: Pick<Tx, "select">, q: PositionQuery) {
  const conditions: (SQL | undefined)[] = [
    q.truckId ? eq(position.truckId, q.truckId) : undefined,
    q.driverId ? eq(position.driverId, q.driverId) : undefined,
    q.from ? gte(position.recordedAt, q.from) : undefined,
    q.to ? lte(position.recordedAt, q.to) : undefined,
    q.after
      ? or(
          gt(position.recordedAt, q.after.at),
          and(eq(position.recordedAt, q.after.at), gt(position.id, q.after.id)),
        )
      : undefined,
  ];
  return db
    .select()
    .from(position)
    .where(and(...conditions))
    .orderBy(asc(position.recordedAt), asc(position.id))
    .limit(q.limit + 1);
}

// The newest point of each active truck (or of the trucks named), for a fleet
// map. A truck that never reported is left out.
export async function latestTruckPositions(db: Pick<Tx, "execute">, truckIds?: string[]) {
  const only = truckIds?.length
    ? sql`and t.id in (${sql.join(
        truckIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`
    : sql`and t.archived_at is null`;
  const result = await db.execute(sql`
    select t.id as truck_id, t.unit_number, p.*
    from ${truck} t
    cross join lateral (
      select id, driver_id, recorded_at, received_at, lat, lng, accuracy_meters, heading_degrees,
             speed_mph, odometer_miles, source
      from ${position} where truck_id = t.id
      order by recorded_at desc, id desc limit 1
    ) p
    where true ${only}
    order by t.unit_number`);
  return result.rows as Array<{
    truck_id: string;
    unit_number: string;
    id: number | string;
    driver_id: string | null;
    recorded_at: Date | string;
    received_at: Date | string;
    lat: number;
    lng: number;
    accuracy_meters: number | null;
    heading_degrees: number | null;
    speed_mph: number | null;
    odometer_miles: string | null;
    source: PositionSource;
  }>;
}

export type OnTrip = Pick<typeof trip.$inferSelect, "truckId" | "driverId" | "coDriverId" | "crewSince">;

// The positions of a trip's own truck: nothing from before it had this truck
// and these drivers, and no point of another driver's phone, which names the
// truck when they are still seated in it (as the geofence trusts none,
// src/positions/geofence.ts).
const onTrip = (t: OnTrip & { truckId: string }) => {
  const drivers = [t.driverId, t.coDriverId].filter((d): d is string => d !== null);
  return and(
    eq(position.truckId, t.truckId),
    gte(position.recordedAt, t.crewSince),
    or(ne(position.source, DRIVER_KIND), drivers.length ? inArray(position.driverId, drivers) : undefined),
  );
};

// The latest few of them for each of many trips, by trip id, newest first: the
// same rule as onTrip, asked once.
export async function latestOnTrips(db: Pick<Tx, "execute">, tripIds: string[], count: number) {
  const out = new Map<
    string,
    Array<{ lat: number; lng: number; accuracyMeters: number | null; recordedAt: Date }>
  >();
  if (!tripIds.length) return out;
  const result = await db.execute(sql`
    select t.id as trip_id, p.*
    from ${trip} t
    cross join lateral (
      select id, lat, lng, accuracy_meters, recorded_at
      from ${position}
      where truck_id = t.truck_id and recorded_at >= t.crew_since
        and (source <> ${DRIVER_KIND} or driver_id in (t.driver_id, t.co_driver_id))
      order by recorded_at desc, id desc limit ${count}
    ) p
    where t.id in (${sql.join(
      tripIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})
    order by t.id, p.recorded_at desc, p.id desc`);
  for (const r of result.rows as Array<{
    trip_id: string;
    lat: number;
    lng: number;
    accuracy_meters: number | null;
    recorded_at: Date | string;
  }>) {
    const own = out.get(r.trip_id) ?? [];
    out.set(r.trip_id, own);
    own.push({
      lat: r.lat,
      lng: r.lng,
      accuracyMeters: r.accuracy_meters,
      recordedAt: new Date(r.recorded_at),
    });
  }
  return out;
}

// Of these stops, by id, those a trip's truck may have been to since a moment,
// at up to so many miles an hour, going by the same positions: between two of them
// there was time to go there and on. Each is taken with the one before the last,
// so that a stray one doesn't hide a visit; before the first there may have been
// one anywhere near enough.
export async function perhapsVisited(
  db: Pick<Tx, "execute">,
  stops: ReadonlyArray<{ tripId: string; stopId: string; at: { lat: number; lng: number }; since: Date }>,
  mph: number,
): Promise<Set<string>> {
  if (!stops.length) return new Set();
  const result = await db.execute(sql`
    select s.stop_id
    from (values ${sql.join(
      stops.map(
        (s) =>
          sql`(${s.tripId}::uuid, ${s.stopId}::uuid, ${s.at.lat}::float8, ${s.at.lng}::float8, ${s.since.toISOString()}::timestamptz)`,
      ),
      sql`, `,
    )}) as s (trip_id, stop_id, lat, lng, since)
    join ${trip} t on t.id = s.trip_id
    where exists (
      select 1 from (
        select x.recorded_at, x.away, lag(x.recorded_at, 2) over w as before_at, lag(x.away, 2) over w as before_away
        from (
          select p.id, p.recorded_at,
            greatest(0, 7917.6 * asin(sqrt(least(1,
              power(sin(radians(p.lat - s.lat) / 2), 2) +
              cos(radians(p.lat)) * cos(radians(s.lat)) * power(sin(radians(p.lng - s.lng) / 2), 2))))
              - 1 - coalesce(p.accuracy_meters, 0) / ${METERS_PER_MILE}::float8) as away
          from ${position} p
          where p.truck_id = t.truck_id and p.recorded_at >= greatest(t.crew_since, s.since)
            and (p.source <> ${DRIVER_KIND} or p.driver_id in (t.driver_id, t.co_driver_id))
        ) x
        window w as (order by x.recorded_at, x.id)
      ) y
      where y.away + coalesce(y.before_away, 0)
        <= ${mph}::float8 * extract(epoch from y.recorded_at - coalesce(y.before_at, s.since)) / 3600
    )`);
  return new Set((result.rows as Array<{ stop_id: string }>).map((r) => r.stop_id));
}

// The first and the last of them since a moment.
export async function endsOnTrip(db: Pick<Tx, "select">, t: OnTrip, since: Date) {
  const { truckId } = t;
  if (!truckId) return undefined;
  const end = (dir: typeof asc) =>
    db
      .select({
        lat: position.lat,
        lng: position.lng,
        accuracyMeters: position.accuracyMeters,
        speedMph: position.speedMph,
      })
      .from(position)
      .where(and(onTrip({ ...t, truckId }), gte(position.recordedAt, since)))
      .orderBy(dir(position.recordedAt), dir(position.id))
      .limit(1);
  const [[first], [last]] = [await end(asc), await end(desc)];
  return first && last ? { first, last } : undefined;
}

// A phone's first fix may be by cell tower, miles off.
const START_ACCURACY_METERS = 500;

// Where a trip under way set off from, as its own positions show it: the first to
// reach us since it was dispatched, and since it had this truck and these drivers.
// The first to arrive, not the earliest taken: older ones sent late would move the
// start each time, and the routing service would be asked again for each. None
// taken after until (its first arrival at a stop): by then the leg was driven.
export async function setOffFrom(
  db: Pick<Tx, "select">,
  t: OnTrip & Pick<typeof trip.$inferSelect, "status" | "dispatchedAt">,
  until: Date | null,
) {
  const { truckId, dispatchedAt } = t;
  if (!truckId || !dispatchedAt || !UNDER_WAY.includes(t.status)) return undefined;
  const [row] = await db
    .select({ lat: position.lat, lng: position.lng })
    .from(position)
    .where(
      and(
        onTrip({ ...t, truckId }),
        gte(position.recordedAt, dispatchedAt),
        // Says no more than the line above, but bounds a read by arrival.
        gte(position.receivedAt, dispatchedAt),
        until ? lte(position.recordedAt, until) : undefined,
        or(isNull(position.accuracyMeters), lte(position.accuracyMeters, START_ACCURACY_METERS)),
      ),
    )
    .orderBy(asc(position.receivedAt), asc(position.recordedAt), asc(position.id))
    .limit(1);
  return row;
}

// Where the truck of a trip under way is now, for its own drivers and its
// truck's device.
export async function latestOnTrip(db: Pick<Tx, "select">, t: OnTrip) {
  const { truckId } = t;
  if (!truckId) return undefined;
  const [row] = await db
    .select({ position, truck: { id: truck.id, unitNumber: truck.unitNumber } })
    .from(position)
    .innerJoin(truck, eq(truck.id, position.truckId))
    .where(onTrip({ ...t, truckId }))
    .orderBy(desc(position.recordedAt), desc(position.id))
    .limit(1);
  return row;
}

// The same for each trip under way of this driver (at most one, TR8).
export async function latestOnOwnTrips(db: Pick<Tx, "select">, driverId: string, truckId?: string) {
  const trips = await db
    .select({
      truckId: trip.truckId,
      driverId: trip.driverId,
      coDriverId: trip.coDriverId,
      crewSince: trip.crewSince,
    })
    .from(trip)
    .where(
      and(
        or(eq(trip.driverId, driverId), eq(trip.coDriverId, driverId)),
        inArray(trip.status, [...UNDER_WAY]),
        truckId ? eq(trip.truckId, truckId) : undefined,
      ),
    );
  const found = await Promise.all(trips.map((t) => latestOnTrip(db, t)));
  return found.filter((r) => r !== undefined);
}

// How long IFTA's records are kept (decision IF14): 4 years after the later
// of a quarter's due date and its filing date. A position is at most 3 months
// before its quarter ends and the return is due a month after that, so 52
// months from when it was taken covers a return filed on time.
export const IFTA_KEEP_MONTHS = 52;

export const iftaKeepFrom = (now: Date) => {
  const d = new Date(now);
  d.setUTCMonth(d.getUTCMonth() - IFTA_KEEP_MONTHS);
  return d;
};

// The keep window, reaching back further for a return filed late: a filed
// quarter's points are kept until its keep_until (4 years after the later of
// its due date and its filing date). Read as the system, over every tenant:
// one tenant's late filing keeps the window wider for every tenant's own
// trucks, which costs space, never records.
export async function iftaKeepFromFilings(db: Db, now: Date): Promise<Date> {
  const floor = iftaKeepFrom(now);
  const [r] = await db
    .select({ quarter: sql<string | null>`min(${iftaReturn.quarter})` })
    .from(iftaReturn)
    .where(sql`${iftaReturn.keepUntil} >= ${now.toISOString().slice(0, 10)}`);
  const q = r?.quarter;
  if (!q) return floor;
  const start = new Date(Date.UTC(Number(q.slice(0, 4)), (Number(q.slice(6)) - 1) * 3, 1));
  return start < floor ? start : floor;
}

// Deletes up to batch points recorded before cutoff, from each of three
// sets, oldest first where an index allows. Returns how many went. A truck
// reported in its fleet's IFTA return (ifta_coverage own, in a tenant with an
// IFTA profile) keeps its points from keepIftaFrom on, whatever the cutoff:
// they are the GPS records an IFTA audit asks for. Each set is found through
// its own index, so the kept points are never walked.
export async function prunePositions(
  db: Db,
  cutoff: Date,
  batch: number,
  keepIftaFrom: Date = iftaKeepFrom(new Date()),
): Promise<number> {
  const old = cutoff < keepIftaFrom ? cutoff : keepIftaFrom;
  // Older than anything kept.
  const a = await db.execute(sql`
    delete from ${position} where id in (
      select id from ${position} where recorded_at < ${old.toISOString()}
      order by recorded_at limit ${batch})`);
  let gone = a.rowCount ?? 0;
  if (cutoff <= keepIftaFrom) return gone;
  // Points with no truck.
  const b = await db.execute(sql`
    delete from ${position} where id in (
      select id from ${position} where truck_id is null and recorded_at < ${cutoff.toISOString()}
      order by recorded_at limit ${batch})`);
  gone += b.rowCount ?? 0;
  // Trucks not reported for IFTA, one truck's points at a time by its index.
  const c = await db.execute(sql`
    delete from ${position} where id in (
      select p.id from ${truck} t
      cross join lateral (
        select id from ${position} p
        where p.truck_id = t.id and p.recorded_at < ${cutoff.toISOString()}
        order by p.recorded_at limit ${batch}) p
      where not (t.ifta_coverage = 'own' and exists (
        select 1 from ${iftaProfile} f where f.tenant_id = t.tenant_id))
      limit ${batch})`);
  return gone + (c.rowCount ?? 0);
}
