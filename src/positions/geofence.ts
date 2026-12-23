import { and, asc, eq, gte, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { PositionsConfig } from "../config.js";
import type { Db, Tx } from "../db/client.js";
import {
  facility,
  type LatLng,
  loadStop,
  type PositionSource,
  position,
  trip,
  tripStop,
} from "../db/schema/index.js";
import { metersOutside } from "../facilities/polygon.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { enqueue } from "../jobs/queue.js";
import type { JobHandler } from "../jobs/runner.js";
import { tenantOverrides } from "../tenancy/settings.js";
import { applyGeofenceTimes } from "../trips/store.js";
import type { RecordedPositions } from "./store.js";

// Automatic arrival and departure at a facility's geofence (review D7). A
// position write only asks whether its points could change a trip's current
// stop and, if so, queues the trip.geofence job; the job reads the points
// again and writes the times through applyGeofenceTimes (src/trips/store.ts),
// which takes the fleet lock and fills only empty times. So positions never
// wait on the fleet lock, and a repeated job writes nothing new.
//
// Arrival: the truck is inside the radius, and a later point still inside is
// at least the dwell time after the first; the arrival is the first point's
// time. Departure: after the arrival, a point outside the radius by a margin,
// and a later point still outside at least the dwell time after it; the
// departure is the first outside point's time. Points in the margin between
// the radius and 1.2 times it neither start nor end a run, so GPS jitter at
// the edge does not flap. A facility with a polygon drawn is judged by that
// in place of the circle: inside it, and outside it by more than 50 m.

export const GEOFENCE_JOB = "trip.geofence";

// The instance's geofence settings with the current tenant's own over them
// (src/tenancy/settings.ts).
async function withTenantTunables(db: Pick<Db, "select">, config: PositionsConfig): Promise<PositionsConfig> {
  const own = await tenantOverrides(db);
  return {
    ...config,
    ...(own.geofence !== undefined ? { geofence: own.geofence } : {}),
    ...(own.geofenceRadiusMeters !== undefined ? { geofenceRadiusMeters: own.geofenceRadiusMeters } : {}),
    ...(own.geofenceDwellSeconds !== undefined ? { geofenceDwellSeconds: own.geofenceDwellSeconds } : {}),
  };
}
const EXIT_MARGIN = 1.2;
const POLYGON_EXIT_METERS = 50;
// How far back the job reads points; a stop longer than this is not judged.
const LOOKBACK_MS = 48 * 3600_000;
const MAX_POINTS = 20_000;
// Stops judged in one run, for a backlog that covers several.
const MAX_STOPS_PER_RUN = 10;

const EARTH_RADIUS_M = 6_371_008.8;
const rad = (deg: number) => (deg * Math.PI) / 180;

// Great-circle distance in metres.
export function distanceMeters(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const dLat = rad(bLat - aLat);
  const dLng = rad(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

type Point = LatLng & { recordedAt: Date };
type Zone = "in" | "edge" | "out";
const zoneOf = (p: LatLng, fence: Fence): Zone => {
  if ("polygon" in fence) {
    const outside = metersOutside(fence.polygon, p);
    return outside === 0 ? "in" : outside > POLYGON_EXIT_METERS ? "out" : "edge";
  }
  const d = distanceMeters(p.lat, p.lng, fence.lat, fence.lng);
  return d <= fence.radius ? "in" : d > fence.radius * EXIT_MARGIN ? "out" : "edge";
};

export type Fence = { lat: number; lng: number; radius: number } | { polygon: LatLng[] };

// A facility's fence; null with neither coordinates nor a polygon.
export const fenceOf = (
  f: { lat: number | null; lng: number | null; radius: number | null; polygon: LatLng[] | null },
  defaultRadius: number,
): Fence | null =>
  f.polygon
    ? { polygon: f.polygon }
    : f.lat !== null && f.lng !== null
      ? { lat: f.lat, lng: f.lng, radius: f.radius ?? defaultRadius }
      : null;

export const insideFence = (p: LatLng, fence: Fence) => zoneOf(p, fence) === "in";

// The first run of points in zone `want` that lasts at least dwellMs, among
// points at or after `from`: the time of its first point, or undefined. A
// point in the opposite zone ends a run; an edge point neither starts nor ends one.
function firstRun(points: Point[], fence: Fence, want: "in" | "out", from: Date, dwellMs: number) {
  let start: Date | undefined;
  for (const p of points) {
    if (p.recordedAt < from) continue;
    const z = zoneOf(p, fence);
    if (z === want) {
      start ??= p.recordedAt;
      if (p.recordedAt.getTime() - start.getTime() >= dwellMs) return start;
    } else if (z !== "edge") {
      start = undefined;
    }
  }
  return undefined;
}

// What the points say about one stop: when the truck arrived and when it left.
export function judgeStop(
  points: Point[],
  fence: Fence,
  stop: { arrival: Date | null; since: Date },
  dwellMs: number,
  departures: boolean,
): { arrival?: Date; departure?: Date } {
  const out: { arrival?: Date; departure?: Date } = {};
  const arrival = stop.arrival ?? firstRun(points, fence, "in", stop.since, dwellMs);
  if (!arrival) return out;
  if (!stop.arrival) out.arrival = arrival;
  if (departures) {
    const departure = firstRun(points, fence, "out", arrival, dwellMs);
    if (departure) out.departure = departure;
  }
  return out;
}

// Whose points may judge a trip: the truck's device, a telematics
// integration, and the trip's own driver and co-driver. A driver's app point
// names the truck from the seat history, so without this anyone who once sat
// in the truck could set the stop times of a trip they are not on.
const tripDriverIds = (c: Pick<Current, "driverId" | "coDriverId">) =>
  [c.driverId, c.coDriverId].filter((v): v is string => v !== null);

function trustedSource(c: Pick<Current, "driverId" | "coDriverId">) {
  const drivers = tripDriverIds(c);
  return drivers.length
    ? or(ne(position.source, DRIVER_KIND), inArray(position.driverId, drivers))
    : ne(position.source, DRIVER_KIND);
}

const trusts = (
  c: Pick<Current, "driverId" | "coDriverId">,
  p: { source: PositionSource; driverId: string | null },
) => p.source !== DRIVER_KIND || (p.driverId !== null && tripDriverIds(c).includes(p.driverId));

type Current = {
  tripId: string;
  truckId: string | null;
  driverId: string | null;
  coDriverId: string | null;
  stopId: string;
  arrival: Date | null;
  since: Date;
  fence: Fence;
};

// The current stop of each trip asked about, with its geofence: the first stop
// neither departed nor skipped on a dispatched or moving trip, at a facility
// with coordinates or a polygon, not paused. since is when the truck could first have
// reached it: the last departure before it, else the dispatch.
async function currentStops(
  db: Pick<Tx, "select">,
  config: PositionsConfig,
  where: { tripId?: string; truckIds?: string[]; driverIds?: string[] },
): Promise<Current[]> {
  const trips = await db
    .select({
      id: trip.id,
      truckId: trip.truckId,
      driverId: trip.driverId,
      coDriverId: trip.coDriverId,
      dispatchedAt: trip.dispatchedAt,
    })
    .from(trip)
    .where(
      and(
        inArray(trip.status, ["dispatched", "in_transit"]),
        where.tripId ? eq(trip.id, where.tripId) : undefined,
        where.truckIds || where.driverIds
          ? or(
              where.truckIds?.length ? inArray(trip.truckId, where.truckIds) : undefined,
              where.driverIds?.length
                ? and(
                    isNull(trip.truckId),
                    or(inArray(trip.driverId, where.driverIds), inArray(trip.coDriverId, where.driverIds)),
                  )
                : undefined,
              sql`false`,
            )
          : undefined,
      ),
    );
  if (!trips.length) return [];
  const stops = await db
    .select({
      tripId: tripStop.tripId,
      id: tripStop.id,
      arrival: tripStop.actualArrival,
      departure: tripStop.actualDeparture,
      skippedAt: tripStop.skippedAt,
      paused: tripStop.geofencePaused,
      lat: facility.lat,
      lng: facility.lng,
      radius: facility.geofenceRadiusMeters,
      polygon: facility.geofencePolygon,
    })
    .from(tripStop)
    .leftJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
    .innerJoin(facility, eq(facility.id, sql`coalesce(${tripStop.facilityId}, ${loadStop.facilityId})`))
    .where(
      inArray(
        tripStop.tripId,
        trips.map((t) => t.id),
      ),
    )
    .orderBy(asc(tripStop.tripId), asc(tripStop.position));
  const out: Current[] = [];
  for (const t of trips) {
    const own = stops.filter((s) => s.tripId === t.id);
    const index = own.findIndex((s) => s.departure === null && s.skippedAt === null);
    const s = own[index];
    if (!s || s.paused || !t.dispatchedAt) continue;
    const fence = fenceOf(s, config.geofenceRadiusMeters);
    if (!fence) continue;
    const before = own
      .slice(0, index)
      .map((x) => x.departure)
      .filter((d): d is Date => d !== null);
    const since = before.length ? new Date(Math.max(...before.map((d) => d.getTime()))) : t.dispatchedAt;
    out.push({
      tripId: t.id,
      truckId: t.truckId,
      driverId: t.driverId,
      coDriverId: t.coDriverId,
      stopId: s.id,
      arrival: s.arrival,
      since,
      fence,
    });
  }
  return out;
}

// After a position write: queue the geofence job for each trip whose current
// stop the new points could change (a point inside before an arrival, or
// outside after one). Cheap enough to run in the position write's transaction.
// True when a job was queued.
export async function queueGeofenceChecks(
  tx: Tx,
  config: PositionsConfig,
  recorded: RecordedPositions,
): Promise<boolean> {
  config = await withTenantTunables(tx, config);
  if (config.geofence === "off" || !recorded.points.length) return false;
  const truckIds = [...new Set(recorded.points.map((p) => p.truckId).filter((v): v is string => v !== null))];
  const driverIds = [
    ...new Set(
      recorded.points
        .filter((p) => p.truckId === null)
        .map((p) => p.driverId)
        .filter((v): v is string => v !== null),
    ),
  ];
  const current = await currentStops(tx, config, { truckIds, driverIds });
  let queued = false;
  for (const c of current) {
    const mine = recorded.points.filter(
      (p) =>
        trusts(c, p) &&
        (c.truckId ? p.truckId === c.truckId : p.truckId === null && p.driverId === c.driverId),
    );
    const interesting = mine.some((p) => {
      if (p.recordedAt < c.since) return false;
      const z = zoneOf(p, c.fence);
      return c.arrival === null ? z === "in" : config.geofence === "on" && z === "out";
    });
    if (!interesting) continue;
    await enqueue(tx, {
      kind: GEOFENCE_JOB,
      payload: { tripId: c.tripId },
      dedupeKey: `${GEOFENCE_JOB}:${c.tripId}`,
      maxAttempts: 5,
    });
    queued = true;
  }
  return queued;
}

// Judges a trip's current stop against its truck's points (a trip with no
// truck: its driver's), writes what they show, and goes on to the next stop
// while a backlog of points covers it too.
export async function judgeTrip(db: Db, config: PositionsConfig, tripId: string, now = new Date()) {
  config = await withTenantTunables(db, config);
  if (config.geofence === "off") return;
  for (let i = 0; i < MAX_STOPS_PER_RUN; i++) {
    const [c] = await currentStops(db, config, { tripId });
    if (!c) return;
    const from = new Date(Math.max(c.since.getTime(), now.getTime() - LOOKBACK_MS));
    const points = await db
      .select({ recordedAt: position.recordedAt, lat: position.lat, lng: position.lng })
      .from(position)
      .where(
        and(
          c.truckId ? eq(position.truckId, c.truckId) : eq(position.driverId, c.driverId as string),
          trustedSource(c),
          gte(position.recordedAt, from),
        ),
      )
      .orderBy(asc(position.recordedAt), asc(position.id))
      .limit(MAX_POINTS);
    const times = judgeStop(
      points,
      c.fence,
      { arrival: c.arrival, since: from },
      config.geofenceDwellSeconds * 1000,
      config.geofence === "on",
    );
    if (!times.arrival && !times.departure) return;
    const crew = { truckId: c.truckId, driverId: c.driverId, coDriverId: c.coDriverId };
    const wrote = await db.transaction((tx) => applyGeofenceTimes(tx, c.tripId, c.stopId, times, crew, now));
    if (wrote === "crew-changed") continue;
    if (!wrote || !times.departure) return;
  }
}

export function geofenceHandler(db: Db, config: PositionsConfig): JobHandler {
  return {
    kind: GEOFENCE_JOB,
    lane: "default",
    maxAttempts: 5,
    backoff: { baseMs: 5_000, capMs: 5 * 60_000 },
    async run(payload) {
      const id = payload.tripId;
      if (typeof id !== "string") throw new Error("trip.geofence: payload has no tripId");
      await judgeTrip(db, config, id);
    },
  };
}
