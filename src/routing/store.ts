import { and, asc, eq, exists, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type { RecordOwners } from "../core/auth/reach.js";
import type { Db, Tx } from "../db/client.js";
import { facility, load, loadStop, routeLeg, trip, tripStop } from "../db/schema/index.js";
import type { MilesSource } from "../db/schema/miles.js";
import { centreOf } from "../facilities/polygon.js";
import { deliveredAtOf } from "../trips/coverage.js";
import {
  isRough,
  type Leg,
  legsOf,
  loadLegsOf,
  loadSuggestionOf,
  type MilesField,
  type PathStop,
  type Point,
  type RoutedLeg,
  roundPoint,
  suggestionOf,
} from "./legs.js";
import { decodeLine, encodeLine } from "./line.js";
import type { Pace } from "./pace.js";
import type { RoadRoute, RouteProvider } from "./router.js";

// The legs of trips and loads and the distances kept for them. What their
// miles would be is worked out here each time it is asked for. src/trips/store.ts
// and src/loads/store.ts write it on the records nobody entered miles on
// (fillTripMiles, fillLoadMiles).

type MilesColumns = Pick<
  typeof trip.$inferSelect,
  | "loadedMiles"
  | "loadedMilesSource"
  | "deadheadMiles"
  | "deadheadMilesSource"
  | "completedAt"
  | "cancelledAt"
>;
type TripRef = { id: string; previousTripId: string | null };

// How long an answer is used before the service is asked again (roads and map
// data change), and how long "no route" is, which better data may change.
const FRESH_DAYS = 180;
const NO_ROUTE_DAYS = 7;
// How long after delivery an uncompleted trip, or a load not invoiced, still
// has distances asked for.
const DELIVERED_DAYS = 30;
const PAGE = 500;

// Whether this trip's miles are still followed (as openTrips selects). One
// completed before a number was known is, until it has it: its pay waits for that.
export const stillAsked = (row: MilesColumns & { deliveredAt: Date | null }, now = Date.now()) =>
  (row.completedAt === null ||
    (row.loadedMiles === null && row.loadedMilesSource === null) ||
    (row.deadheadMiles === null && row.deadheadMilesSource === null)) &&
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

// A trip's two numbers beside what its route gives for them.
export const tripFieldsOf = (
  row: MilesColumns,
  legs: readonly RoutedLeg[],
): { loadedMiles: MilesField; deadheadMiles: MilesField } => {
  const s = suggestionOf(legs);
  const shared = { rough: isRough(legs), closed: row.completedAt !== null || row.cancelledAt !== null };
  return {
    loadedMiles: {
      miles: row.loadedMiles,
      source: row.loadedMilesSource,
      known: s?.loaded ?? null,
      ...shared,
    },
    deadheadMiles: {
      miles: row.deadheadMiles,
      source: row.deadheadMilesSource,
      known: s?.deadhead ?? null,
      ...shared,
    },
  };
};

// A load's number beside what the route over its planned stops gives for it.
export const loadFieldOf = (
  row: { miles: string | null; milesSource: MilesSource | null },
  legs: readonly RoutedLeg[],
  delivers: boolean,
): MilesField => ({
  miles: row.miles,
  source: row.milesSource,
  known: loadSuggestionOf(legs, delivers)?.miles ?? null,
  rough: isRough(legs),
  closed: false,
});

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

// Whose trip it is, and its truck.
export async function ownersOfTripId(db: Pick<Tx, "select">, id: string): Promise<RecordOwners | null> {
  const [row] = await db
    .select({ driverId: trip.driverId, coDriverId: trip.coDriverId, truckId: trip.truckId })
    .from(trip)
    .where(eq(trip.id, id));
  return row ? { driverProfileIds: [row.driverId, row.coDriverId], truckId: row.truckId } : null;
}

export type Wanted = { from: Point; to: Point; hazmat: boolean };
type Kept = {
  miles: number | null;
  line: string | null;
  pace: Pace | null;
  provider: RouteProvider | null;
  stale: boolean;
};

// The answers kept for these legs, by keyOf; with their lines, which are long,
// only when asked. asking: the service that would be asked now, whose own
// answers alone are not stale, once asked for their time too. The built-in map is no better than any service, so
// it leaves their answers until they grow old.
async function keptFor(
  db: Pick<Tx, "execute">,
  wanted: Map<string, Wanted>,
  opts: { lines?: boolean; asking?: RouteProvider } = {},
): Promise<Map<string, Kept>> {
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
    select w.key, r.miles::float8 as miles, r.provider,
      ${opts.lines ? sql`r.line` : sql`null`} as line, ${opts.lines ? sql`r.pace` : sql`null`} as pace,
      (${
        opts.asking === "highways"
          ? sql`r.provider is null`
          : sql`r.provider is distinct from ${opts.asking ?? null}::text`
      }) or (r.pace is null and r.miles is not null and r.provider = ${opts.asking ?? null}::text)
        or r.answered_at < now() - make_interval(days =>
        case when r.miles is null then ${NO_ROUTE_DAYS}::int else ${FRESH_DAYS}::int end) as stale
    from jsonb_to_recordset(${list}::jsonb) as w(key text, a float8, b float8, c float8, d float8, h boolean)
    join ${routeLeg} r on r.from_lat = w.a and r.from_lng = w.b and r.to_lat = w.c and r.to_lng = w.d
      and r.hazmat = w.h`);
  return new Map((result.rows as Array<{ key: string } & Kept>).map((r) => [r.key, r]));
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
  if (same(l.from, l.to)) return { ...l, miles: 0, why: null, line: [l.from, l.to] };
  const answer = kept.get(keyOf(l.from, l.to, l.hazmat));
  if (!answer) return { ...l, miles: null, why: "waiting" };
  return {
    ...l,
    miles: answer.miles,
    why: answer.miles === null ? "no_route" : null,
    line: answer.line === null ? null : decodeLine(answer.line),
    pace: answer.pace,
    provider: answer.provider,
  };
}

// The legs of these trips with the miles known for each, by trip id, and with
// lines the way there.
export async function routesOf(
  db: Pick<Tx, "select" | "execute">,
  trips: TripRef[],
  opts: { lines?: boolean } = {},
): Promise<Map<string, RoutedLeg[]>> {
  const found = await legsOfTrips(db, trips);
  const kept = await keptFor(db, wantedOf(found.flatMap((f) => f.legs)), opts);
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
  opts: { lines?: boolean } = {},
): Promise<Map<string, RoutedLeg[]>> {
  const found = await legsOfLoads(db, ids);
  const kept = await keptFor(db, wantedOf([...found.values()].flat()), opts);
  return new Map([...found].map(([id, legs]) => [id, legs.map((l) => routed(l, kept))]));
}

// The legs of the current tenant's open trips and loads the service has yet to
// answer for, or should be asked about again. Each once, however many drive it.
// fresh: nothing is known of it yet, so it is asked for first. forTrip: a trip
// drives it, and plans wait for it, so it comes before the rest.
export async function legsToAsk(
  db: Pick<Db, "select" | "execute">,
  provider: RouteProvider,
): Promise<Asked[]> {
  const out: ToAsk = new Map();
  await tripsToAsk(db, provider, out);
  await loadsToAsk(db, provider, out);
  return [...out.values()];
}

type Asked = Wanted & { fresh: boolean; forTrip: boolean };
type ToAsk = Map<string, Asked>;

// Adds the legs of these not answered, or answered long ago or by another
// service.
async function addUnanswered(
  db: Pick<Db, "execute">,
  provider: RouteProvider,
  legs: Leg[],
  forTrip: boolean,
  out: ToAsk,
) {
  const wanted = wantedOf(legs);
  const kept = await keptFor(db, wanted, { asking: provider });
  for (const [key, w] of wanted) {
    const answer = kept.get(key);
    if (!out.has(key) && (!answer || answer.stale)) out.set(key, { ...w, fresh: !answer, forTrip });
  }
}

async function loadsToAsk(db: Pick<Db, "select" | "execute">, provider: RouteProvider, out: ToAsk) {
  for await (const ids of openLoads(db)) {
    await addUnanswered(db, provider, [...(await legsOfLoads(db, ids)).values()].flat(), false, out);
  }
}

async function tripsToAsk(db: Pick<Db, "select" | "execute">, provider: RouteProvider, out: ToAsk) {
  for await (const trips of openTrips(db)) {
    const legs = (await legsOfTrips(db, trips)).flatMap((f) => f.legs);
    await addUnanswered(db, provider, legs, true, out);
  }
}

// The loads whose miles are still followed (loadStillAsked), a page at a time.
export async function* openLoads(db: Pick<Db, "select">): AsyncGenerator<string[]> {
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
    yield loads.flatMap((l) => {
      const at = delivered.get(l.id);
      return !at || at > since ? [l.id] : [];
    });
    if (loads.length < PAGE) return;
    after = loads.at(-1)?.id;
  }
}

export type OpenTrip = TripRef & MilesColumns;

// The trips whose miles are still followed (stillAsked), a page at a time.
export async function* openTrips(db: Pick<Db, "select">): AsyncGenerator<OpenTrip[]> {
  let after: string | undefined;
  for (;;) {
    const trips = await db
      .select({
        id: trip.id,
        previousTripId: trip.previousTripId,
        loadedMiles: trip.loadedMiles,
        loadedMilesSource: trip.loadedMilesSource,
        deadheadMiles: trip.deadheadMiles,
        deadheadMilesSource: trip.deadheadMilesSource,
        completedAt: trip.completedAt,
        cancelledAt: trip.cancelledAt,
      })
      .from(trip)
      .where(
        and(
          or(
            isNull(trip.completedAt),
            and(isNull(trip.loadedMiles), isNull(trip.loadedMilesSource)),
            and(isNull(trip.deadheadMiles), isNull(trip.deadheadMilesSource)),
          ),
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
    yield trips;
    if (trips.length < PAGE) return;
    after = trips.at(-1)?.id;
  }
}

// Whether nobody has answered for this leg since it was listed: another run
// may have.
export async function stillWanted(
  db: Pick<Tx, "execute">,
  w: Wanted,
  provider: RouteProvider,
): Promise<boolean> {
  const answer = (await keptFor(db, new Map([["leg", w]]), { asking: provider })).get("leg");
  return !answer || answer.stale;
}

export const legKey = (w: Wanted) => keyOf(w.from, w.to, w.hazmat);

export async function keepLeg(
  db: Pick<Tx, "insert">,
  w: Wanted,
  route: RoadRoute | null,
  provider: RouteProvider,
): Promise<void> {
  const answer = {
    miles: route ? route.miles.toFixed(2) : null,
    line: route ? encodeLine(route.line) : null,
    pace: route ? route.pace : null,
    provider,
    answeredAt: new Date(),
  };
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
