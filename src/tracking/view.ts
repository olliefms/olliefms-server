import { and, desc, eq, gte, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { loadStop, position, trip, tripStop } from "../db/schema/index.js";
import { type Brand, logoPath } from "../email/brand.js";
import { placeNear } from "../geocoding/places.js";
import { timeZoneAt } from "../geocoding/timezone.js";
import { findLoad, type LoadRecord } from "../loads/store.js";
import { formatInZone } from "../loads/time.js";

// What a tracking link shows (decisions B9 to B11; the tracking.v1 shape):
// the carrier, the load's number and the customer's reference, a status in
// words, the stops and, only while the load is under way, where the truck is.
// Built from an allow-list: never a driver, truck, rate, document, note or
// check call. src/tracking/page.ts renders the same value as HTML.

export const TRACKING_VERSION = "tracking.v1";

// How old a position may be and still be shown.
export const POSITION_MAX_AGE_MS = 2 * 3600_000;
// A coarse position is rounded to this many degrees (about 1 km).
export const COARSE_DEGREES = 0.01;

export const TRACKING_STATUSES = ["booked", "dispatched", "in_transit", "delivered", "cancelled"] as const;
export type TrackingStatus = (typeof TRACKING_STATUSES)[number];

export type TrackingStop = {
  position: number;
  type: "pickup" | "delivery";
  name: string;
  city: string;
  state: string;
  timezone: string;
  appointment: { kind: string; start: string | null; end: string | null };
  eta: string | null;
  arrivedAt: string | null;
  departedAt: string | null;
};

export type TrackingPosition = {
  lat: number;
  lng: number;
  precise: boolean;
  // The town the point shown is near, "Jackson, TN" (bundled data). Worked out
  // from the lat and lng above, so it says no more than they do.
  near: string | null;
  recordedAt: string;
  // The IANA zone the point lies in (bundled data), for showing its time.
  timezone: string | null;
};

export type TrackingView = {
  version: typeof TRACKING_VERSION;
  state: "active";
  carrier: { name: string; logoUrl: string | null };
  load: { number: string; customerRef: string | null };
  status: TrackingStatus;
  stops: TrackingStop[];
  position: TrackingPosition | null;
  generatedAt: string;
};

// What a paused link shows: who the carrier is and nothing about the load.
export type PausedView = {
  version: typeof TRACKING_VERSION;
  state: "paused";
  carrier: { name: string; logoUrl: string | null };
  generatedAt: string;
};

export const carrierOf = (brand: Brand) => ({
  name: brand.name,
  logoUrl: brand.logo ? logoPath(brand.logo) : null,
});

const round = (v: number) => Math.round(v / COARSE_DEGREES) * COARSE_DEGREES;
const fixed = (v: number) => Number(v.toFixed(2));

// The live trips that carry a stop of the load, newest dispatch first.
async function liveTrips(db: Pick<Db, "select">, loadId: string) {
  return db
    .select({
      id: trip.id,
      truckId: trip.truckId,
      driverId: trip.driverId,
      dispatchedAt: trip.dispatchedAt,
    })
    .from(trip)
    .innerJoin(tripStop, eq(tripStop.tripId, trip.id))
    .innerJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
    .where(and(eq(loadStop.loadId, loadId), isNull(trip.cancelledAt), isNull(tripStop.skippedAt)))
    .groupBy(trip.id)
    .orderBy(sql`${trip.dispatchedAt} desc nulls last`);
}

// The ETA on each of the load's stops, from the live trip stop that works it.
async function etasOf(db: Pick<Db, "select">, loadId: string): Promise<Map<string, Date>> {
  const rows = await db
    .select({ loadStopId: tripStop.loadStopId, eta: tripStop.eta })
    .from(tripStop)
    .innerJoin(trip, eq(trip.id, tripStop.tripId))
    .innerJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
    .where(
      and(
        eq(loadStop.loadId, loadId),
        isNull(trip.cancelledAt),
        isNull(tripStop.skippedAt),
        isNotNull(tripStop.eta),
      ),
    );
  const out = new Map<string, Date>();
  for (const r of rows) if (r.loadStopId && r.eta) out.set(r.loadStopId, r.eta);
  return out;
}

// The trip working the load now: the newest dispatched one with a stop of
// the load not yet departed. Null before dispatch and after delivery.
async function tripUnderWay(db: Pick<Db, "select">, loadId: string) {
  for (const t of await liveTrips(db, loadId)) {
    if (!t.dispatchedAt) continue;
    const [open] = await db
      .select({ one: sql`1` })
      .from(tripStop)
      .innerJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
      .where(
        and(
          eq(tripStop.tripId, t.id),
          eq(loadStop.loadId, loadId),
          isNull(tripStop.skippedAt),
          isNull(tripStop.actualDeparture),
        ),
      )
      .limit(1);
    if (open) return t;
  }
  return null;
}

// Where the truck working the load is (B11): only from the trip's dispatch
// until the final delivery is departed, only a point under two hours old and
// taken since dispatch, exact only when the load's precise switch is on.
export async function positionFor(
  db: Pick<Db, "select">,
  record: LoadRecord,
  precise: boolean,
  now = new Date(),
): Promise<TrackingPosition | null> {
  if (record.cancelledAt || record.deliveredAt) return null;
  const t = await tripUnderWay(db, record.id);
  if (!t?.dispatchedAt || (!t.truckId && !t.driverId)) return null;
  const since = new Date(Math.max(t.dispatchedAt.getTime(), now.getTime() - POSITION_MAX_AGE_MS));
  const [p] = await db
    .select({ lat: position.lat, lng: position.lng, recordedAt: position.recordedAt })
    .from(position)
    .where(
      and(
        t.truckId ? eq(position.truckId, t.truckId) : eq(position.driverId, t.driverId as string),
        gte(position.recordedAt, since),
        sql`${position.recordedAt} <= ${now.toISOString()}::timestamptz + interval '5 minutes'`,
      ),
    )
    .orderBy(desc(position.recordedAt))
    .limit(1);
  if (!p) return null;
  const lat = precise ? p.lat : fixed(round(p.lat));
  const lng = precise ? p.lng : fixed(round(p.lng));
  return {
    lat,
    lng,
    precise,
    // Never from p: a name off the exact point could tell which side of a
    // town's edge a rounded one was on.
    near: placeNear(lat, lng),
    recordedAt: p.recordedAt.toISOString(),
    timezone: timeZoneAt(lat, lng),
  };
}

async function statusOf(db: Pick<Db, "select">, record: LoadRecord): Promise<TrackingStatus> {
  if (record.cancelledAt) return "cancelled";
  if (record.deliveredAt) return "delivered";
  if (record.stops.some((s) => s.trip?.actualDeparture)) return "in_transit";
  const trips = await liveTrips(db, record.id);
  return trips.some((t) => t.dispatchedAt) ? "dispatched" : "booked";
}

export async function trackingView(
  db: Pick<Db, "select">,
  loadId: string,
  brand: Brand,
  precise: boolean,
  now = new Date(),
): Promise<TrackingView | undefined> {
  const record = await findLoad(db, loadId);
  if (!record) return undefined;
  const etas = await etasOf(db, loadId);
  const at = (d: Date | null | undefined, zone: string) => (d ? formatInZone(d, zone) : null);
  return {
    version: TRACKING_VERSION,
    state: "active",
    carrier: carrierOf(brand),
    load: { number: record.loadNumber, customerRef: record.customerRef },
    status: await statusOf(db, record),
    stops: record.stops.map((s) => ({
      position: s.position,
      type: s.type,
      name: s.label ?? s.facilityName,
      city: s.facilityCity,
      state: s.facilityState,
      timezone: s.timezone,
      appointment: {
        kind: s.appointmentKind,
        start: at(s.appointmentStart, s.timezone),
        end: at(s.appointmentEnd, s.timezone),
      },
      // Once arrived, the ETA is history.
      eta: s.trip?.actualArrival ? null : at(etas.get(s.id), s.timezone),
      arrivedAt: at(s.trip?.actualArrival, s.timezone),
      departedAt: at(s.trip?.actualDeparture, s.timezone),
    })),
    position: await positionFor(db, record, precise, now),
    generatedAt: now.toISOString(),
  };
}

export const pausedView = (brand: Brand, now = new Date()): PausedView => ({
  version: TRACKING_VERSION,
  state: "paused",
  carrier: carrierOf(brand),
  generatedAt: now.toISOString(),
});
