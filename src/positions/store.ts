import { and, asc, eq, gt, gte, inArray, isNull, lte, or, type SQL, sql } from "drizzle-orm";
import type { PositionsConfig } from "../config.js";
import type { SignedIn } from "../core/auth/principal.js";
import type { Db, Tx } from "../db/client.js";
import { driver, type PositionSource, position, truck, truckSeat } from "../db/schema/index.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { assetUnavailable, driverUnavailable, tooManyRequests } from "../http/problems.js";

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

export type PositionLimits = Pick<PositionsConfig, "minIntervalSeconds" | "hourlyLimit">;

// What a point is about, for spacing: the driver when it names one, else the
// truck. Matches coalesce(driver_id, truck_id) below.
const subjectOf = (p: Pick<PositionPoint, "truckId" | "driverId">) => (p.driverId ?? p.truckId) as string;

// The points of a batch at least gapMs after the previous one kept for the
// same subject, earliest first.
function spaced(points: PositionPoint[], gapMs: number): PositionPoint[] {
  const sorted = [...points].sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime());
  const last = new Map<string, number>();
  return sorted.filter((p) => {
    const at = p.recordedAt.getTime();
    const prev = last.get(subjectOf(p));
    if (prev !== undefined && at - prev < gapMs) return false;
    last.set(subjectOf(p), at);
    return true;
  });
}

// Stores the points. A point the same sender already sent for the same moment
// is a duplicate and ignored, so a batch sent again adds nothing. Points older
// than ones already held are stored too: a device that was offline sends its
// backlog late. A driver's own points name the truck they sat in then.
// A sender keeps at most one point per limits.minIntervalSeconds for each truck
// or driver (a closer one counts as a duplicate), so what one sender can hold
// inside the retention is bounded, and stores at most limits.hourlyLimit points
// in any hour (a batch that would pass it is refused whole, 429). Both are
// judged under a per-sender lock, so concurrent batches can't each slip under.
export async function recordPositions(
  tx: Tx,
  actor: SignedIn,
  source: PositionSource,
  given: PositionPoint[],
  limits: PositionLimits,
): Promise<RecordedPositions> {
  if (!given.length) return { accepted: 0, duplicates: 0, points: [] };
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
  const fresh = await unspacedFromHeld(
    tx,
    actor.principalId,
    spaced(points, limits.minIntervalSeconds * 1000),
    limits,
  );
  if (!fresh.length) return { accepted: 0, duplicates: given.length, points: [] };
  const window = await tx.execute<{ n: number; wait: number | null }>(sql`
    select count(*)::int as n,
           ceil(extract(epoch from min(received_at) + interval '1 hour' - now()))::int as wait
    from ${position}
    where reported_by = ${actor.principalId}::uuid and received_at > now() - interval '1 hour'`);
  const held = Number(window.rows[0]?.n ?? 0);
  if (held + fresh.length > limits.hourlyLimit) {
    console.warn(
      `positions: sender ${actor.principalId} refused, ${held} stored in the last hour (POSITION_HOURLY_LIMIT ${limits.hourlyLimit})`,
    );
    throw tooManyRequests(
      `At most ${limits.hourlyLimit} positions are stored per sender per hour`,
      Math.max(1, Number(window.rows[0]?.wait ?? 60)),
    );
  }
  const rows = await tx
    .insert(position)
    .values(
      fresh.map((p) => ({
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
    .onConflictDoNothing({ target: [position.reportedBy, position.recordedAt] })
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

// Takes the sender's lock, then drops the points within the interval of one
// the sender already holds for the same subject (the same moment included).
async function unspacedFromHeld(
  tx: Tx,
  principalId: string,
  points: PositionPoint[],
  limits: PositionLimits,
): Promise<PositionPoint[]> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`position:${principalId}`}))`);
  const near = await tx.execute<{ i: number }>(sql`
    select v.i from (values ${sql.join(
      points.map(
        (p, i) => sql`(${i}::int, ${p.recordedAt.toISOString()}::timestamptz, ${subjectOf(p)}::uuid)`,
      ),
      sql`, `,
    )}) as v(i, at, subject)
    where exists (
      select 1 from ${position} p
      where p.reported_by = ${principalId}::uuid
        and p.recorded_at > v.at - ${limits.minIntervalSeconds}::int * interval '1 second'
        and p.recorded_at < v.at + ${limits.minIntervalSeconds}::int * interval '1 second'
        and coalesce(p.driver_id, p.truck_id) = v.subject)`);
  const drop = new Set(near.rows.map((r) => Number(r.i)));
  return points.filter((_, i) => !drop.has(i));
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

// Deletes up to batch points recorded before cutoff, oldest first. Returns
// how many went.
export async function prunePositions(db: Db, cutoff: Date, batch: number): Promise<number> {
  const result = await db.execute(sql`
    delete from ${position} where id in (
      select id from ${position} where recorded_at < ${cutoff.toISOString()}
      order by recorded_at limit ${batch}
    )`);
  return result.rowCount ?? 0;
}
