import { and, asc, eq, exists, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { facility, load, loadStop, routeLeg, trip, tripStop } from "../db/schema/index.js";
import { centreOf } from "../facilities/polygon.js";
import { deliveredAtOf } from "../trips/coverage.js";
import {
  type Leg,
  legsOf,
  loadLegsOf,
  type PathStop,
  type Point,
  type RoutedLeg,
  roundPoint,
} from "./legs.js";

// The legs of trips and loads and the distances kept for them. What their
// miles would be is worked out here each time it is asked for, never written on
// them: trip.loaded_miles and deadhead_miles and load.miles hold only what a
// person entered.

type TripRef = { id: string; previousTripId: string | null };

// How long an answer is used before the service is asked again (roads and map
// data change), and how long "no route" is, which better data may change.
const FRESH_DAYS = 180;
const NO_ROUTE_DAYS = 7;
// How long after delivery an uncompleted trip, or a load not invoiced, still
// has distances asked for.
const DELIVERED_DAYS = 30;
const PAGE = 500;

// Whether distances are still asked for on this trip (as tripsToAsk selects).
export const stillAsked = (
  row: { completedAt: Date | null; cancelledAt: Date | null; deliveredAt: Date | null },
  now = Date.now(),
) =>
  row.completedAt === null &&
  row.cancelledAt === null &&
  (row.deliveredAt === null || row.deliveredAt.getTime() > now - DELIVERED_DAYS * 86_400_000);

// The same for a load (as loadsToAsk selects). One that never rode a trip is
// never delivered, so a load nobody has touched, and whose last appointment
// has passed, as long ago is left alone too.
export function loadStillAsked(
  row: {
    status: string;
    deliveredAt: Date | null;
    updatedAt: Date;
    stops: ReadonlyArray<{ appointmentStart: Date | null }>;
  },
  now = Date.now(),
): boolean {
  const since = now - DELIVERED_DAYS * 86_400_000;
  if (row.status !== "open") return false;
  if (row.deliveredAt !== null) return row.deliveredAt.getTime() > since;
  return [row.updatedAt, ...row.stops.map((s) => s.appointmentStart)].some((d) => d && d.getTime() > since);
}

const same = (a: Point, b: Point) => a.lat === b.lat && a.lng === b.lng;
const keyOf = (from: Point, to: Point, hazmat: boolean) =>
  `${from.lat},${from.lng},${to.lat},${to.lng},${hazmat}`;

// A site drawn but not geocoded is taken to be at its drawing's centre.
function pointOf(site: Pick<typeof facility.$inferSelect, "lat" | "lng" | "geofencePolygon">): Point | null {
  const { lat, lng, geofencePolygon: drawn } = site;
  const at = lat !== null && lng !== null ? { lat, lng } : drawn ? centreOf(drawn) : null;
  return at && roundPoint(at);
}

async function pathsOf(
  db: Pick<Tx, "select">,
  ids: string[],
): Promise<Map<string, { cancelled: boolean; stops: PathStop[] }>> {
  const rows = await db
    .select({
      tripId: tripStop.tripId,
      cancelledAt: trip.cancelledAt,
      id: tripStop.id,
      kind: tripStop.kind,
      loadType: loadStop.type,
      loadId: loadStop.loadId,
      hazmat: load.hazmat,
      lat: facility.lat,
      lng: facility.lng,
      geofencePolygon: facility.geofencePolygon,
    })
    .from(tripStop)
    .innerJoin(trip, eq(trip.id, tripStop.tripId))
    .leftJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
    .leftJoin(load, eq(load.id, loadStop.loadId))
    .innerJoin(facility, eq(facility.id, sql`coalesce(${tripStop.facilityId}, ${loadStop.facilityId})`))
    .where(and(inArray(tripStop.tripId, ids), isNull(tripStop.skippedAt)))
    .orderBy(asc(tripStop.tripId), asc(tripStop.position));
  const out = new Map<string, { cancelled: boolean; stops: PathStop[] }>();
  for (const r of rows) {
    const path = out.get(r.tripId) ?? { cancelled: r.cancelledAt !== null, stops: [] };
    out.set(r.tripId, path);
    path.stops.push({
      id: r.id,
      type: (r.loadType ?? r.kind) as string,
      loadId: r.loadId,
      hazmat: r.hazmat ?? false,
      at: pointOf(r),
    });
  }
  return out;
}

// Each trip's legs, skipped stops left out. The first starts where the trip
// before ends, unless that one was cancelled: then nobody knows.
async function legsOfTrips(
  db: Pick<Tx, "select">,
  trips: TripRef[],
): Promise<Array<{ trip: TripRef; legs: Leg[]; follows: boolean }>> {
  if (!trips.length) return [];
  const paths = await pathsOf(db, [
    ...new Set(trips.flatMap((t) => (t.previousTripId === null ? [t.id] : [t.id, t.previousTripId]))),
  ]);
  return trips.map((t) => {
    const before = t.previousTripId === null ? undefined : paths.get(t.previousTripId);
    const last = before && !before.cancelled ? before.stops.at(-1) : undefined;
    return {
      trip: t,
      legs: legsOf(paths.get(t.id)?.stops ?? [], last?.at ?? null),
      follows: last !== undefined,
    };
  });
}

export type Wanted = { from: Point; to: Point; hazmat: boolean };
type Kept = { miles: number | null; stale: boolean };

// The distances kept for these legs, by keyOf.
async function keptFor(db: Pick<Tx, "execute">, wanted: Map<string, Wanted>): Promise<Map<string, Kept>> {
  if (!wanted.size) return new Map();
  const list = JSON.stringify(
    [...wanted].map(([key, w]) => ({
      key,
      a: w.from.lat,
      b: w.from.lng,
      c: w.to.lat,
      d: w.to.lng,
      h: w.hazmat,
    })),
  );
  const result = await db.execute(sql`
    select w.key, r.miles::float8 as miles,
      r.answered_at < now() - make_interval(days =>
        case when r.miles is null then ${NO_ROUTE_DAYS}::int else ${FRESH_DAYS}::int end) as stale
    from jsonb_to_recordset(${list}::jsonb) as w(key text, a float8, b float8, c float8, d float8, h boolean)
    join ${routeLeg} r on r.from_lat = w.a and r.from_lng = w.b and r.to_lat = w.c and r.to_lng = w.d
      and r.hazmat = w.h`);
  return new Map(
    (result.rows as Array<{ key: string } & Kept>).map((r) => [r.key, { miles: r.miles, stale: r.stale }]),
  );
}

function wantedOf(legs: Leg[]): Map<string, Wanted> {
  const out = new Map<string, Wanted>();
  for (const l of legs) {
    if (l.from && l.to && !same(l.from, l.to)) {
      out.set(keyOf(l.from, l.to, l.hazmat), { from: l.from, to: l.to, hazmat: l.hazmat });
    }
  }
  return out;
}

function routed(l: Leg, kept: Map<string, Kept>): RoutedLeg {
  if (!l.from || !l.to) return { ...l, miles: null, why: "no_coordinates" };
  if (same(l.from, l.to)) return { ...l, miles: 0, why: null };
  const answer = kept.get(keyOf(l.from, l.to, l.hazmat));
  if (!answer) return { ...l, miles: null, why: "waiting" };
  return { ...l, miles: answer.miles, why: answer.miles === null ? "no_route" : null };
}

// The legs of these trips with the miles known for each, by trip id.
export async function routesOf(
  db: Pick<Tx, "select" | "execute">,
  trips: TripRef[],
): Promise<Map<string, RoutedLeg[]>> {
  const found = await legsOfTrips(db, trips);
  const kept = await keptFor(db, wantedOf(found.flatMap((f) => f.legs)));
  return new Map(
    found.map(({ trip: t, legs, follows }) => [
      t.id,
      legs.map((l, i) =>
        i === 0 && !follows ? { ...l, miles: null, why: "no_previous_trip" as const } : routed(l, kept),
      ),
    ]),
  );
}

// Each load's own legs, by load id: its planned stops, whatever trips make of
// them.
async function legsOfLoads(db: Pick<Tx, "select">, ids: string[]): Promise<Map<string, Leg[]>> {
  if (!ids.length) return new Map();
  const rows = await db
    .select({
      id: loadStop.id,
      type: loadStop.type,
      loadId: loadStop.loadId,
      hazmat: load.hazmat,
      lat: facility.lat,
      lng: facility.lng,
      geofencePolygon: facility.geofencePolygon,
    })
    .from(loadStop)
    .innerJoin(load, eq(load.id, loadStop.loadId))
    .innerJoin(facility, eq(facility.id, loadStop.facilityId))
    .where(inArray(loadStop.loadId, ids))
    .orderBy(asc(loadStop.loadId), asc(loadStop.position));
  const stops = new Map<string, PathStop[]>();
  for (const { lat, lng, geofencePolygon, ...r } of rows) {
    const own = stops.get(r.loadId) ?? [];
    stops.set(r.loadId, own);
    own.push({ ...r, at: pointOf({ lat, lng, geofencePolygon }) });
  }
  return new Map([...stops].map(([id, own]) => [id, loadLegsOf(own)]));
}

// The legs of these loads with the miles known for each, by load id.
export async function loadRoutesOf(
  db: Pick<Tx, "select" | "execute">,
  ids: string[],
): Promise<Map<string, RoutedLeg[]>> {
  const found = await legsOfLoads(db, ids);
  const kept = await keptFor(db, wantedOf([...found.values()].flat()));
  return new Map([...found].map(([id, legs]) => [id, legs.map((l) => routed(l, kept))]));
}

// The legs of the current tenant's open trips and loads the service has yet to
// answer for, or should be asked about again. Each once, however many drive it.
// forTrip: a trip drives it, and plans wait for it, so it is asked for first.
export async function legsToAsk(
  db: Pick<Db, "select" | "execute">,
): Promise<Array<Wanted & { forTrip: boolean }>> {
  const out: ToAsk = new Map();
  await tripsToAsk(db, out);
  await loadsToAsk(db, out);
  return [...out.values()];
}

type ToAsk = Map<string, Wanted & { forTrip: boolean }>;

// Adds the legs of these not answered, or answered long ago.
async function addUnanswered(db: Pick<Db, "execute">, legs: Leg[], forTrip: boolean, out: ToAsk) {
  const wanted = wantedOf(legs);
  const kept = await keptFor(db, wanted);
  for (const [key, w] of wanted) {
    const answer = kept.get(key);
    if (!out.has(key) && (!answer || answer.stale)) out.set(key, { ...w, forTrip });
  }
}

async function loadsToAsk(db: Pick<Db, "select" | "execute">, out: ToAsk) {
  const since = new Date(Date.now() - DELIVERED_DAYS * 86_400_000);
  let after: string | undefined;
  for (;;) {
    const loads = await db
      .select({ id: load.id })
      .from(load)
      .where(
        and(
          eq(load.status, "open"),
          eq(load.kind, "freight"),
          or(
            gt(load.updatedAt, since),
            exists(
              db
                .select({ one: sql`1` })
                .from(loadStop)
                .where(and(eq(loadStop.loadId, load.id), gt(loadStop.appointmentStart, since))),
            ),
            // Delivered lately, whatever was planned.
            exists(
              db
                .select({ one: sql`1` })
                .from(loadStop)
                .innerJoin(tripStop, eq(tripStop.loadStopId, loadStop.id))
                .where(and(eq(loadStop.loadId, load.id), gt(tripStop.actualDeparture, since))),
            ),
          ),
          after ? gt(load.id, after) : undefined,
        ),
      )
      .orderBy(asc(load.id))
      .limit(PAGE);
    const delivered = await deliveredAtOf(
      db,
      loads.map((l) => l.id),
    );
    const asked = loads.filter((l) => {
      const at = delivered.get(l.id);
      return !at || at > since;
    });
    const legs = await legsOfLoads(
      db,
      asked.map((l) => l.id),
    );
    await addUnanswered(db, [...legs.values()].flat(), false, out);
    if (loads.length < PAGE) return;
    after = loads.at(-1)?.id;
  }
}

async function tripsToAsk(db: Pick<Db, "select" | "execute">, out: ToAsk) {
  let after: string | undefined;
  for (;;) {
    const trips = await db
      .select({ id: trip.id, previousTripId: trip.previousTripId })
      .from(trip)
      .where(
        and(
          isNull(trip.completedAt),
          isNull(trip.cancelledAt),
          or(
            isNull(trip.deliveredAt),
            gt(trip.deliveredAt, sql`now() - make_interval(days => ${DELIVERED_DAYS}::int)`),
          ),
          after ? gt(trip.id, after) : undefined,
        ),
      )
      .orderBy(asc(trip.id))
      .limit(PAGE);
    const legs = (await legsOfTrips(db, trips)).flatMap((f) => f.legs);
    await addUnanswered(db, legs, true, out);
    if (trips.length < PAGE) return;
    after = trips.at(-1)?.id;
  }
}

// Whether nobody has answered for this leg since it was listed: another run
// may have.
export async function stillWanted(db: Pick<Tx, "execute">, w: Wanted): Promise<boolean> {
  const answer = (await keptFor(db, new Map([["leg", w]]))).get("leg");
  return !answer || answer.stale;
}

export const legKey = (w: Wanted) => keyOf(w.from, w.to, w.hazmat);

export async function keepLeg(db: Pick<Tx, "insert">, w: Wanted, miles: number | null): Promise<void> {
  const answer = { miles: miles === null ? null : miles.toFixed(2), answeredAt: new Date() };
  await db
    .insert(routeLeg)
    .values({
      fromLat: w.from.lat,
      fromLng: w.from.lng,
      toLat: w.to.lat,
      toLng: w.to.lng,
      hazmat: w.hazmat,
      ...answer,
    })
    .onConflictDoUpdate({
      target: [
        routeLeg.tenantId,
        routeLeg.fromLat,
        routeLeg.fromLng,
        routeLeg.toLat,
        routeLeg.toLng,
        routeLeg.hazmat,
      ],
      set: answer,
    });
}
