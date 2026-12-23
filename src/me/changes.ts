import { createHash } from "node:crypto";
import { and, asc, count, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { seatedNow } from "../assets/store.js";
import { type TabletSettings, tabletScopes } from "../core/auth/deviceScopes.js";
import { type DevicePrincipal, errorCodeOrName } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import { truckTabletSettings } from "../core/auth/tabletStore.js";
import type { Db } from "../db/client.js";
import {
  driver,
  facility,
  facilityTip,
  facilityTipVote,
  load,
  loadStop,
  trailer,
  trailerHitch,
  trip,
  tripPlan,
  tripPlanDriver,
  tripStop,
  tripTrailer,
  truck,
} from "../db/schema/index.js";
import { brandShown } from "../email/brand.js";
import type { StreamSource } from "../events/sse.js";
import type { EventBus } from "../events/stream.js";
import { fleetToday } from "../fleet/common.js";
import { checklistOf } from "../inspections/checklist.js";
import { reportsToReview } from "../inspections/store.js";
import { openDefectsOn } from "../maintenance/defects.js";
import { requireTenantId, runInTenant } from "../tenancy/context.js";
import { originsOf } from "../trips/origin.js";
import { preferencesOf, viewOfUnit } from "./routes.js";

// How a truck's tablet learns that something it shows has changed, without the
// event journal, which it may not read. Each part of what it shows has a short
// version, worked out from the records themselves; the tablet compares them
// with the ones it has and reads again what differs. So nothing is missed
// while it was out of signal and nothing has to be replayed.

export const CHANGE_PARTS = ["trip", "tips", "choices", "crew", "equipment", "brand"] as const;
export type ChangePart = (typeof CHANGE_PARTS)[number];
// Null: this tablet may not see that part.
export type Versions = Record<ChangePart, string | null>;

const versionOf = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 12);

const DONE = ["completed", "cancelled"] as const;

// The versions now, and the ids whose events mean one may have changed.
export async function versionsFor(
  db: Db,
  p: DevicePrincipal,
): Promise<{ versions: Versions; watch: ReadonlySet<string> }> {
  const settings = (await truckTabletSettings(db, p.truckId))?.settings as TabletSettings;
  const scopes = tabletScopes(settings);
  const seesTrips = scopes.includes(SCOPE.tripsReadSelf);
  const [trips, crew, preferences, equipment, brand] = await Promise.all([
    seesTrips ? tripsShown(db, p.truckId) : undefined,
    seatedNow(db, p.truckId),
    preferencesOf(db, p),
    equipmentShown(db, p.truckId, scopes.includes(SCOPE.maintenanceReadSelf), settings.inspections),
    brandShown(db),
  ]);
  const watch = new Set([
    p.truckId,
    ...crew.map((d) => d.driverProfileId),
    ...equipment.trailers.map((t) => t.id),
    ...equipment.defects.map((d) => d.id),
    ...equipment.toReview,
    ...(trips?.watch ?? []),
  ]);
  return {
    versions: {
      trip: trips ? versionOf(trips.shown) : null,
      tips: trips ? versionOf(trips.tips) : null,
      choices: versionOf(settings),
      crew: versionOf([equipment.truck?.unitNumber, crew, preferences]),
      equipment: versionOf(equipment),
      brand: versionOf(brand),
    },
    watch,
  };
}

// Times of last change stand in for most of what a trip shows, so its version
// may differ when only something the tablet is not shown has changed (a rate,
// an internal note). It then reads the trip once for nothing.
async function tripsShown(db: Db, truckId: string) {
  const stopFacility = sql`coalesce(${tripStop.facilityId}, ${loadStop.facilityId})`;
  const open = and(eq(trip.truckId, truckId), notInArray(trip.status, [...DONE]));
  const coDriver = alias(driver, "co_driver");
  const [trips, stops, trailers] = await Promise.all([
    db
      .select({
        id: trip.id,
        previousTripId: trip.previousTripId,
        at: trip.updatedAt,
        driverId: trip.driverId,
        driver: driver.name,
        coDriverId: trip.coDriverId,
        coDriver: coDriver.name,
      })
      .from(trip)
      .leftJoin(driver, eq(driver.id, trip.driverId))
      .leftJoin(coDriver, eq(coDriver.id, trip.coDriverId))
      .where(open)
      .orderBy(asc(trip.id)),
    db
      .select({
        stop: tripStop.id,
        stopAt: tripStop.updatedAt,
        load: load.id,
        loadAt: load.updatedAt,
        loadStopAt: loadStop.updatedAt,
        facility: facility.id,
        facilityAt: facility.updatedAt,
      })
      .from(tripStop)
      .innerJoin(trip, eq(trip.id, tripStop.tripId))
      .leftJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
      .leftJoin(load, eq(load.id, loadStop.loadId))
      .leftJoin(facility, eq(facility.id, stopFacility))
      .where(open)
      .orderBy(asc(tripStop.tripId), asc(tripStop.position)),
    db
      .select({ trip: tripTrailer.tripId, id: trailer.id, unitNumber: trailer.unitNumber })
      .from(tripTrailer)
      .innerJoin(trip, eq(trip.id, tripTrailer.tripId))
      .innerJoin(trailer, eq(trailer.id, tripTrailer.trailerId))
      .where(open)
      .orderBy(asc(tripTrailer.tripId), asc(tripTrailer.position)),
  ]);
  const places = [...new Set(stops.flatMap((s) => s.facility ?? []))];
  const [origins, plans, tips] = await Promise.all([
    originsOf(db, trips),
    // What was told since, and what each driver has confirmed of it.
    db
      .select({
        trip: tripPlanDriver.tripId,
        driver: tripPlanDriver.driverId,
        known: tripPlanDriver.knownVersion,
        latest: sql<number>`(select max(p.version) from ${tripPlan} p where p.trip_id = ${tripPlanDriver}.trip_id)`,
      })
      .from(tripPlanDriver)
      .innerJoin(trip, eq(trip.id, tripPlanDriver.tripId))
      .where(open)
      .orderBy(asc(tripPlanDriver.tripId), asc(tripPlanDriver.driverId)),
    places.length
      ? db
          .select({ id: facilityTip.id, at: facilityTip.updatedAt, votes: count(facilityTipVote.id) })
          .from(facilityTip)
          .leftJoin(facilityTipVote, eq(facilityTipVote.tipId, facilityTip.id))
          .where(inArray(facilityTip.facilityId, places))
          .groupBy(facilityTip.id)
          .orderBy(asc(facilityTip.id))
      : [],
  ]);
  const watch = [
    ...trips.flatMap((t) => [t.id, t.previousTripId, t.driverId, t.coDriverId]),
    ...stops.flatMap((s) => [s.load, s.facility]),
    ...trailers.map((t) => t.id),
  ].filter((id): id is string => id !== null);
  return { shown: [trips, stops, trailers, [...origins], plans], tips, watch };
}

// What GET /v1/me/equipment answers, but for the maintenance that is due: the
// fleet's day stands in for it, as it moves with the odometer on every trip.
async function equipmentShown(db: Db, truckId: string, seesDefects: boolean, inspects: boolean) {
  const [[unit], hooked] = await Promise.all([
    db.select().from(truck).where(eq(truck.id, truckId)),
    db
      .select({ trailer })
      .from(trailerHitch)
      .innerJoin(trailer, eq(trailer.id, trailerHitch.trailerId))
      .where(and(eq(trailerHitch.truckId, truckId), isNull(trailerHitch.droppedAt)))
      .orderBy(asc(trailerHitch.position)),
  ]);
  const trailers = hooked.map(({ trailer: t }) => ({ ...viewOfUnit(t), type: t.type }));
  const [defects, day] = seesDefects
    ? await Promise.all([
        openDefectsOn(
          db,
          [truckId],
          trailers.map((t) => t.id),
        ),
        fleetToday(db, new Date()),
      ])
    : [[], null];
  // The rest of GET /v1/me/inspections/form.
  const [toReview, checklist] = inspects
    ? await Promise.all([
        reportsToReview(db, { truckId, trailerIds: trailers.map((t) => t.id) }),
        checklistOf(db),
      ])
    : [[], null];
  return {
    truck: unit ? viewOfUnit(unit) : null,
    trailers,
    defects,
    day,
    toReview: toReview.map((r) => r.id),
    checklist,
  };
}

type Row = { id: number; versions: Versions };

// Between looks when no event says to look sooner. Settings and the brand write
// no events, so this is how late their changes can be.
const LOOK_MS = 20_000;
// Give or take a quarter, so tablets that connected together (after a restart)
// do not go on looking together.
const jittered = (ms: number) => ms * (0.75 + Math.random() / 2);
// Several events of one change make one look.
const SETTLE_MS = 300;
// The bus tells every stream at once that it lost events: look within this.
const GAP_MS = 5000;

// The stream: the versions when it opens, then again each time one differs. A
// reconnect sends them again whatever Last-Event-ID it gives, so its ids say
// nothing but order.
export function changesSource(
  deps: { db: Db; eventBus: EventBus; sseHeartbeatMs?: number | undefined },
  p: DevicePrincipal,
): StreamSource<Row> {
  let sent: string | undefined;
  let watch: ReadonlySet<string> = new Set([p.truckId]);
  let lastId = 0;
  const look = async (): Promise<Row | undefined> => {
    const now = await versionsFor(deps.db, p);
    watch = now.watch;
    const text = JSON.stringify(now.versions);
    if (text === sent) return undefined;
    sent = text;
    lastId = Math.max(lastId + 1, Date.now());
    return { id: lastId, versions: now.versions };
  };
  return {
    name: "changes",
    // A tablet that lost its signal leaves a stream nothing has ended yet.
    single: true,
    bus: {
      subscribe(fn) {
        let stopped = false;
        let looking = false;
        let again = false;
        let soon: ReturnType<typeof setTimeout> | undefined;
        // An event arrives in the bus's own context, so each look is made as the
        // tenant that opened the stream.
        const tenantId = requireTenantId();
        const check = () => runInTenant(tenantId, lookOnce);
        const lookOnce = async () => {
          // Not before the opening versions are out.
          if (stopped || sent === undefined) return;
          if (looking) {
            again = true;
            return;
          }
          looking = true;
          try {
            const row = await look();
            if (row && !stopped) fn(row);
          } catch (err) {
            // The heartbeat ends the stream if the database stays away.
            if (!stopped) console.error(`changes stream look failed: ${errorCodeOrName(err)}`);
          } finally {
            looking = false;
          }
          if (again) {
            again = false;
            wake();
          }
        };
        const wake = (ms = SETTLE_MS) => {
          if (stopped || soon) return;
          soon = setTimeout(() => {
            soon = undefined;
            void check();
          }, ms);
          soon.unref?.();
        };
        let timer: ReturnType<typeof setTimeout>;
        const lookAgain = () => {
          timer = setTimeout(
            () => {
              void check();
              lookAgain();
            },
            jittered(deps.sseHeartbeatMs ?? LOOK_MS),
          );
          timer.unref?.();
        };
        lookAgain();
        // Nothing has to be replayed, so a gap costs a look and not the stream.
        const onGap = () => wake(Math.random() * GAP_MS);
        const unsubscribe = deps.eventBus.subscribe((e) => {
          const about = e.payload as { owners?: { truckId?: unknown }; facilityId?: unknown } | null;
          // A new tip names its facility.
          const place = typeof about?.facilityId === "string" && watch.has(about.facilityId);
          if (watch.has(e.entityId) || place || about?.owners?.truckId === p.truckId) wake();
        }, onGap);
        return () => {
          stopped = true;
          clearTimeout(timer);
          if (soon) clearTimeout(soon);
          unsubscribe();
        };
      },
    },
    head: async () => 0,
    page: async () => {
      sent = undefined;
      const row = await look();
      return row ? [row] : [];
    },
    visible: () => true,
    frame: (r) => `id: ${r.id}\nevent: versions\ndata: ${JSON.stringify(r.versions)}\n\n`,
  };
}
