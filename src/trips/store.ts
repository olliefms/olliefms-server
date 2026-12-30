import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { crewOf, rosterAt } from "../assets/store.js";
import { coversOn, insuranceWarnings } from "../compliance/insurance.js";
import { lapsedRecords, complianceWarnings as recordWarnings } from "../compliance/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  type AppointmentKind,
  type CancelReason,
  customer,
  driver,
  type FacilityContact,
  facility,
  invoice,
  invoiceLine,
  type LatLng,
  load,
  loadRateItem,
  loadStop,
  PAY_RATE_FIELDS,
  type PayRateField,
  type RateItemType,
  type ServiceType,
  type StopType,
  scaleTicket,
  settlement,
  settlementLine,
  type TripStatus,
  type TripStopKind,
  type terminal,
  trailer,
  trip,
  tripDriverRates,
  tripNumberCounter,
  tripPaidHours,
  tripPaySnapshot,
  tripStop,
  tripTrailer,
  truck,
} from "../db/schema/index.js";
import { holdInvoiceEvidence, papersOfTrip } from "../documents/evidence.js";
import { isTerminated } from "../drivers/store.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import type { Site } from "../facilities/hours.js";
import { centreOf } from "../facilities/polygon.js";
import { featureOn, featuresOff } from "../features/store.js";
import { fleetToday, lockFleet } from "../fleet/common.js";
import { DRIVER_KIND, TRIP_KIND } from "../fleet/kinds.js";
import { FOREIGN_KEY_VIOLATION, pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import type { TimeWindow } from "../http/listFilters.js";
import { countOf, type Listed, nothingListed, type Paging } from "../http/pagination.js";
import {
  assetUnavailable,
  complianceExpired,
  driverUnavailable,
  facilityUnavailable,
  loadCancelled,
  loadInvoiced,
  loadStopOnTrip,
  onAnotherTrip,
  Problem,
  stopOrder,
  stopUnscheduled,
  tripChain,
  tripInUse,
  tripNumberTaken,
  tripState,
} from "../http/problems.js";
import { byInstant, naturally, type Place, sortedBy, sorting } from "../http/sorting.js";
import { addDays } from "../invoices/store.js";
import { carrierOf, type LeasedTo, lastLease } from "../leases/on.js";
import { parseAppointment, wallClockIn } from "../loads/time.js";
import { overdueWarnings } from "../maintenance/due.js";
import { NO_PAY_RATES, type PayRatesPatch, payRateChanges, payRatesOf } from "../pay/rates.js";
import { type PayBase, payBases } from "../payPlans/resolve.js";
import { sentNow, termsFor } from "../perDiem/terms.js";
import { addressOf, type FacilityAddress } from "../policy/facilities.js";
import { type Fills, refill } from "../routing/legs.js";
import { routesOf, stillAsked, tripFieldsOf } from "../routing/store.js";
import {
  assertNotSettled,
  assertSharesNotSettled,
  settlementOf,
  sharesSettledOn,
} from "../settlements/lock.js";
import { loadDeliveredAt } from "./coverage.js";
import { type ArrivalGrace, graceOf } from "./lateness.js";
import { facilityWarnings, tripNotices } from "./notices.js";
import { inWindow, tripMatches } from "./search.js";

// Every write to a trip, its trailers and its stops. Each takes the fleet
// write lock first (assignments and dispatch are decided one writer at a time,
// with driver and asset writes), then locks the trip row, then any load row it
// links to, and writes its one event, which the journal writes at commit. A
// partial update changes exactly the fields it names (issue #20): a stop keeps
// its id through every edit, and editing stops never touches the trip's chain.
// Status is never written: it follows from the trip's columns, and the
// progress columns (started, delivered) follow from the stops' actual times.

// How far ahead of the server's clock an actual time may be (device clocks drift).
const FUTURE_SLACK_MS = 15 * 60_000;
const MAX_CHAIN = 1000;

export type TripRow = typeof trip.$inferSelect;
export type TripStopRow = typeof tripStop.$inferSelect;
type PayRateColumns = Pick<TripRow, PayRateField>;

export type TripStopRecord = TripStopRow & {
  // pickup or delivery for a load's stop, else the trip stop's own kind.
  type: StopType | TripStopKind;
  place: { id: string; name: string; city: string; state: string };
  // What a driver needs to find the place and get in.
  directions: {
    address: FacilityAddress;
    // Null: not known.
    at: LatLng | null;
    driverInstructions: string | null;
    contacts: FacilityContact[];
  };
  // The stop's time zone and planned times: the load stop's for a load's stop.
  zone: string;
  // What bears on when a truck is served there (src/facilities/hours.ts).
  site: Site;
  // The load stop's; null for a stop of the trip's own.
  appointmentKind: AppointmentKind | null;
  serviceType: ServiceType | null;
  plannedStart: Date | null;
  plannedEnd: Date | null;
  // How long after its appointment a truck is not late (src/trips/lateness.ts).
  grace: ArrivalGrace;
  // A load's stop whose appointment is not booked yet.
  unscheduled: boolean;
  loadStop: {
    loadId: string;
    loadNumber: string;
    loadStatus: string;
    specialInstructions: string | null;
    hazmat: boolean;
    reference: string | null;
    label: string | null;
    notes: string | null;
  } | null;
};

export type TripDriver = {
  id: string;
  name: string;
  rates: PayRateColumns;
  // Under the driver's own: their pay plan's, or their terminal's while the
  // company has no plans.
  baseRates: PayRateColumns | null;
  payPlan: { id: string; name: string } | null;
  // Rates set for this driver on this trip, over the trip's own; null: none.
  tripRates: PayRateColumns | null;
  // The rates as they resolved at dispatch; null before dispatch.
  snapshot: { rates: PayRateColumns; sources: Record<string, string | null> } | null;
  // Per diem beside a lower rate: the percent of their rates the trip pays.
  // Null: all of them.
  wagePercent: number | null;
  // Hours entered for hourly pay (ST4); null: from the trip's own times.
  paidHours: number | null;
};

// A load the trip carries, with what percent pay (ST3) is worked out from:
// its revenue by line type (the live invoice's lines once invoiced, the
// load's own before) and the live trips carrying it, with their loaded miles,
// so a load split over relay trips is shared by miles.
export type TripLoadRevenue = {
  loadId: string;
  loadNumber: string;
  source: "invoice" | "load";
  byType: Partial<Record<RateItemType, number>>;
  carriers: Array<{ tripId: string; loadedMiles: number | null }>;
};

export type TripRecord = TripRow & {
  truck: { id: string; unitNumber: string } | null;
  drivers: TripDriver[];
  trailers: Array<{ id: string; unitNumber: string }>;
  stops: TripStopRecord[];
  loads: TripLoadRevenue[];
};

// A stop of a trip being written: one of a load's planned stops, or one of
// the trip's own (kind and facility). With an id, an edit of that stop.
export type TripStopInput = {
  id?: string | undefined;
  loadStopId?: string | undefined;
  kind?: TripStopKind | undefined;
  facilityId?: string | undefined;
  timezone?: string | undefined;
  appointmentStart?: string | null | undefined;
  appointmentEnd?: string | null | undefined;
  label?: string | null | undefined;
  notes?: string | null | undefined;
};

export type TripStopEdit = Omit<TripStopInput, "id" | "loadStopId"> & {
  eta?: string | null | undefined;
  actualArrival?: string | null | undefined;
  actualDeparture?: string | null | undefined;
  skipped?: boolean | undefined;
  // false turns the geofence back on for the stop; true keeps it off.
  geofencePaused?: boolean | undefined;
};

export type DriverRatesInput = { driverId: string; payRates: PayRatesPatch };

export type TripInput = {
  tripNumber?: string | undefined;
  truckId?: string | null | undefined;
  driverId?: string | null | undefined;
  coDriverId?: string | null | undefined;
  trailerIds?: string[] | undefined;
  // true: the trailers are the truck's, now and as they change until dispatch.
  trailersFollowTruck?: boolean | undefined;
  previousTripId?: string | null | undefined;
  loadedMiles?: number | null | undefined;
  deadheadMiles?: number | null | undefined;
  notes?: string | null | undefined;
  internalNotes?: string | null | undefined;
  payRates?: PayRatesPatch | undefined;
  // Rates of one driver on this trip, over the trip's. PATCH only.
  driverRates?: DriverRatesInput[] | undefined;
  // Hours each driver is paid for under hourly pay; null clears an entry.
  // PATCH only.
  paidHours?: Array<{ driverId: string; hours: number | null }> | undefined;
  stops?: TripStopInput[] | undefined;
};
export type TripPatch = TripInput;

const badInput = (detail: string) => new Problem(400, "validation", "Bad Request", detail);

// A trip holds its truck, drivers and trailers from dispatch until delivery.
const HOLDING: readonly TripStatus[] = ["dispatched", "in_transit"];

type Owners = { driverIds: string[]; truckId: string | null };
const ownersOf = (row: Pick<TripRow, "driverId" | "coDriverId" | "truckId">): Owners => ({
  driverIds: [row.driverId, row.coDriverId].filter((d): d is string => d !== null),
  truckId: row.truckId,
});

// An event names the drivers and truck the trip has after the write, so a
// caller who reaches only their own trips sees the events of those.
// Who writes: a caller, or the system (the geofence, src/positions/geofence.ts).
type Actor = SignedIn | { kind: "system" };

const tripEvent = (
  tx: Tx,
  actor: Actor,
  type: "created" | "updated" | "deleted",
  row: Pick<TripRow, "id" | "driverId" | "coDriverId" | "truckId">,
  payload: Record<string, unknown>,
) =>
  writeEvent(tx, {
    type: `${TRIP_KIND}.${type}`,
    entityKind: TRIP_KIND,
    entityId: row.id,
    actor,
    payload: { ...payload, owners: ownersOf(row) },
  });

// The trip as it is now, read again after a write, and its update event with
// old and new values (src/events/changes.ts). was is the trip as read just
// after its row lock, before the write.
async function tripUpdated(
  tx: Tx,
  actor: Actor,
  was: TripRecord,
  changed: string[],
  extra: Record<string, unknown> = {},
): Promise<TripRecord> {
  const now = await findTrip(tx, was.id);
  if (!now) throw new Error("trip update: the trip is gone");
  tripEvent(tx, actor, "updated", now, { ...changePayload(TRIP_KIND, was, now, changed), ...extra });
  // After the event, so each notification names it as its cause.
  await tripNotices(tx, was, now, actor, new Date());
  return now;
}

// The whole trip, read under the row lock lockTrip took.
async function lockedTrip(tx: Tx, id: string): Promise<TripRecord> {
  const record = await findTrip(tx, id);
  if (!record) throw new Error("trip update: the locked trip is gone");
  return record;
}

async function guardNumber<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (err) {
    const { code, constraint } = pgErrorOf(err);
    if (code === UNIQUE_VIOLATION && constraint === "trip_number_unique") {
      throw tripNumberTaken("Another trip has this number");
    }
    throw err;
  }
}

// TR-<year>-<n>, n counting up from 1 each year where the fleet is, skipping
// any a trip already carries.
async function nextTripNumber(tx: Tx, now: Date): Promise<string> {
  const year = Number((await fleetToday(tx, now)).slice(0, 4));
  for (;;) {
    const [row] = await tx
      .insert(tripNumberCounter)
      .values({ year, last: 1 })
      .onConflictDoUpdate({
        target: [tripNumberCounter.tenantId, tripNumberCounter.year],
        set: { last: sql`${tripNumberCounter.last} + 1` },
      })
      .returning({ last: tripNumberCounter.last });
    if (!row) throw new Error("nextTripNumber: no counter row");
    const candidate = `TR-${year}-${String(row.last).padStart(4, "0")}`;
    const [taken] = await tx
      .select({ id: trip.id })
      .from(trip)
      .where(eq(sql`lower(${trip.tripNumber})`, candidate.toLowerCase()))
      .limit(1);
    if (!taken) return candidate;
  }
}

const milesColumn = (miles: number | null) => (miles === null ? null : miles.toFixed(1));
// Miles a person sends are theirs; none sent leaves the number to be filled in.
const enteredSource = (miles: number | null | undefined) => (miles == null ? null : ("entered" as const));
const sameMiles = (a: string | null, b: string | null) =>
  (a === null ? null : Number(a)) === (b === null ? null : Number(b));

function timeIn(given: string, zone: string, field: string): Date {
  const parsed = parseAppointment(given, zone);
  if (!parsed.ok) throw badInput(`${field}: ${parsed.reason}`);
  return parsed.at;
}

// ---- reads ----

const stopColumns = {
  stop: tripStop,
  loadStopType: loadStop.type,
  loadStopZone: loadStop.timezone,
  loadStopStart: loadStop.appointmentStart,
  loadStopKind: loadStop.appointmentKind,
  loadStopEnd: loadStop.appointmentEnd,
  loadStopService: loadStop.serviceType,
  loadStopReference: loadStop.reference,
  loadStopLabel: loadStop.label,
  loadStopNotes: loadStop.notes,
  loadStopGrace: loadStop.arrivalGraceMinutes,
  loadGrace: load.arrivalGraceMinutes,
  customerGrace: customer.arrivalGraceMinutes,
  loadId: load.id,
  loadNumber: load.loadNumber,
  loadStatus: load.status,
  specialInstructions: load.specialInstructions,
  hazmat: load.hazmat,
  facilityId: facility.id,
  facilityName: facility.name,
  facilityCity: facility.city,
  facilityState: facility.state,
  addressLine1: facility.addressLine1,
  addressLine2: facility.addressLine2,
  postalCode: facility.postalCode,
  country: facility.country,
  lat: facility.lat,
  lng: facility.lng,
  geofencePolygon: facility.geofencePolygon,
  driverInstructions: facility.driverInstructions,
  contacts: facility.contacts,
  facilityHours: facility.hours,
  facilityZone: facility.timezone,
  appointmentRequired: facility.appointmentRequired,
};

// A site drawn but not geocoded is taken to be at its drawing's centre, as
// routing does.
const pointOf = (site: Pick<typeof facility.$inferSelect, "lat" | "lng" | "geofencePolygon">) =>
  site.lat !== null && site.lng !== null
    ? { lat: site.lat, lng: site.lng }
    : site.geofencePolygon && centreOf(site.geofencePolygon);

// The stops of these trips, by trip and position.
export async function stopsOf(db: Pick<Tx, "select">, tripIds: string[]): Promise<TripStopRecord[]> {
  if (!tripIds.length) return [];
  const rows = await db
    .select(stopColumns)
    .from(tripStop)
    .leftJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
    .leftJoin(load, eq(load.id, loadStop.loadId))
    .leftJoin(customer, eq(customer.id, load.customerId))
    .innerJoin(facility, eq(facility.id, sql`coalesce(${tripStop.facilityId}, ${loadStop.facilityId})`))
    .where(inArray(tripStop.tripId, tripIds))
    .orderBy(asc(tripStop.tripId), asc(tripStop.position));
  return rows.map((r) => ({
    ...r.stop,
    type: (r.loadStopType ?? r.stop.kind) as StopType | TripStopKind,
    place: { id: r.facilityId, name: r.facilityName, city: r.facilityCity, state: r.facilityState },
    directions: {
      address: addressOf({ ...r, city: r.facilityCity, state: r.facilityState }),
      at: pointOf(r),
      driverInstructions: r.driverInstructions,
      contacts: r.contacts,
    },
    zone: (r.stop.timezone ?? r.loadStopZone) as string,
    site: {
      hours: r.facilityHours,
      appointmentRequired: r.appointmentRequired,
      zone: r.facilityZone ?? ((r.stop.timezone ?? r.loadStopZone) as string),
    },
    appointmentKind: r.loadStopKind,
    serviceType: r.loadStopService,
    unscheduled: r.loadStopKind === "to_schedule",
    plannedStart: r.stop.loadStopId ? r.loadStopStart : r.stop.appointmentStart,
    plannedEnd: r.stop.loadStopId ? r.loadStopEnd : r.stop.appointmentEnd,
    grace: graceOf({ stop: r.loadStopGrace, load: r.loadGrace, customer: r.customerGrace }),
    loadStop:
      r.stop.loadStopId && r.loadId && r.loadNumber && r.loadStatus
        ? {
            loadId: r.loadId,
            loadNumber: r.loadNumber,
            loadStatus: r.loadStatus,
            specialInstructions: r.specialInstructions,
            hazmat: r.hazmat ?? false,
            reference: r.loadStopReference,
            label: r.loadStopLabel,
            notes: r.loadStopNotes,
          }
        : null,
  }));
}

const rateColumns = (
  t: typeof driver | typeof terminal | typeof tripPaySnapshot | typeof tripDriverRates,
) => ({
  payMethod: t.payMethod,
  loadedRatePerMile: t.loadedRatePerMile,
  deadheadRatePerMile: t.deadheadRatePerMile,
  extraStopFee: t.extraStopFee,
  detentionRatePerHour: t.detentionRatePerHour,
  freeDwellMinutes: t.freeDwellMinutes,
  lateGraceMinutes: t.lateGraceMinutes,
  tonuPay: t.tonuPay,
  revenuePercent: t.revenuePercent,
  fuelSurchargePercent: t.fuelSurchargePercent,
  accessorialPercent: t.accessorialPercent,
  hourlyRate: t.hourlyRate,
  flatPerTrip: t.flatPerTrip,
});

// What percent pay needs of each load: its revenue by line type and the live
// trips that carry it.
async function loadRevenue(db: Pick<Tx, "select">, loadIds: string[]): Promise<TripLoadRevenue[]> {
  if (!loadIds.length) return [];
  const loads = await db
    .select({ id: load.id, loadNumber: load.loadNumber, invoiceId: load.invoiceId })
    .from(load)
    .where(inArray(load.id, loadIds));
  // Billed lines are read off the live invoices that bill them (standard,
  // summary or supplemental); lines no live invoice bills off the load.
  const invoiced = await db
    .select({
      loadId: invoiceLine.loadId,
      rateItemId: invoiceLine.rateItemId,
      type: invoiceLine.type,
      amount: invoiceLine.amount,
    })
    .from(invoiceLine)
    .innerJoin(invoice, eq(invoice.id, invoiceLine.invoiceId))
    .where(and(inArray(invoiceLine.loadId, loadIds), isNull(invoice.voidedAt)));
  const billedIds = new Set(invoiced.flatMap((l) => (l.rateItemId === null ? [] : [l.rateItemId])));
  const booked = (
    await db
      .select({
        id: loadRateItem.id,
        loadId: loadRateItem.loadId,
        type: loadRateItem.type,
        amount: loadRateItem.amount,
      })
      .from(loadRateItem)
      .where(inArray(loadRateItem.loadId, loadIds))
  ).filter((r) => !billedIds.has(r.id));
  const rows = await db
    .select({ loadId: loadStop.loadId, tripId: trip.id, loadedMiles: trip.loadedMiles })
    .from(tripStop)
    .innerJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
    .innerJoin(trip, eq(trip.id, tripStop.tripId))
    .where(and(inArray(loadStop.loadId, loadIds), isNull(trip.cancelledAt), isNull(tripStop.skippedAt)));
  const carriers = rows.filter(
    (r, i) => rows.findIndex((x) => x.loadId === r.loadId && x.tripId === r.tripId) === i,
  );
  return loads.map((l) => {
    const byType: Partial<Record<RateItemType, number>> = {};
    for (const line of [...invoiced, ...booked].filter((x) => x.loadId === l.id)) {
      byType[line.type] = Math.round(((byType[line.type] ?? 0) + Number(line.amount)) * 100) / 100;
    }
    return {
      loadId: l.id,
      loadNumber: l.loadNumber,
      source: l.invoiceId === null ? "load" : "invoice",
      byType,
      carriers: carriers
        .filter((c) => c.loadId === l.id)
        .map((c) => ({
          tripId: c.tripId,
          loadedMiles: c.loadedMiles === null ? null : Number(c.loadedMiles),
        })),
    };
  });
}

const planOf = (base: PayBase | undefined) =>
  base?.plan ? { id: base.plan.id, name: base.plan.name } : null;
const planSent = (sources: Record<string, string | null>) =>
  sources.planId ? { id: sources.planId, name: sources.planName ?? "" } : null;

async function withChildren(db: Pick<Tx, "select">, rows: TripRow[]): Promise<TripRecord[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const truckIds = [...new Set(rows.map((r) => r.truckId).filter((v): v is string => v !== null))];
  const driverIds = [
    ...new Set(rows.flatMap((r) => [r.driverId, r.coDriverId]).filter((v): v is string => v !== null)),
  ];
  const trucks = truckIds.length
    ? await db
        .select({ id: truck.id, unitNumber: truck.unitNumber })
        .from(truck)
        .where(inArray(truck.id, truckIds))
    : [];
  const drivers = driverIds.length
    ? await db
        .select({
          id: driver.id,
          name: driver.name,
          rates: rateColumns(driver),
        })
        .from(driver)
        .where(inArray(driver.id, driverIds))
    : [];
  const bases = await payBases(db, driverIds);
  const trailers = await db
    .select({ tripId: tripTrailer.tripId, id: trailer.id, unitNumber: trailer.unitNumber })
    .from(tripTrailer)
    .innerJoin(trailer, eq(trailer.id, tripTrailer.trailerId))
    .where(inArray(tripTrailer.tripId, ids))
    .orderBy(asc(tripTrailer.tripId), asc(tripTrailer.position));
  const stops = await stopsOf(db, ids);
  const snapshots = await db
    .select({
      tripId: tripPaySnapshot.tripId,
      driverId: tripPaySnapshot.driverId,
      rates: rateColumns(tripPaySnapshot),
      sources: tripPaySnapshot.sources,
      wagePercent: tripPaySnapshot.wagePercent,
    })
    .from(tripPaySnapshot)
    .where(inArray(tripPaySnapshot.tripId, ids));
  const lowered = await loweredPay(db, snapshots);
  const unsent = rows.filter((r) => r.dispatchedAt === null && r.cancelledAt === null);
  const unsentPay = await sentNow(db, [
    ...new Set(unsent.flatMap((r) => [r.driverId, r.coDriverId]).filter((v): v is string => v !== null)),
  ]);
  const ownRates = await db
    .select({
      tripId: tripDriverRates.tripId,
      driverId: tripDriverRates.driverId,
      rates: rateColumns(tripDriverRates),
    })
    .from(tripDriverRates)
    .where(inArray(tripDriverRates.tripId, ids));
  const hours = await db
    .select({ tripId: tripPaidHours.tripId, driverId: tripPaidHours.driverId, hours: tripPaidHours.hours })
    .from(tripPaidHours)
    .where(inArray(tripPaidHours.tripId, ids));
  // A skipped stop carries nothing (TR4): its load is not this trip's to share.
  const carried = stops.filter((s) => s.skippedAt === null);
  const loadIds = [
    ...new Set(carried.map((s) => s.loadStop?.loadId).filter((v): v is string => v !== undefined)),
  ];
  const revenue = await loadRevenue(db, loadIds);
  const driverOf = (tripId: string, id: string | null): TripDriver[] => {
    const d = id === null ? undefined : drivers.find((x) => x.id === id);
    const snap = snapshots.find((x) => x.tripId === tripId && x.driverId === id);
    const entered = hours.find((x) => x.tripId === tripId && x.driverId === id);
    return d
      ? [
          {
            id: d.id,
            name: d.name,
            rates: d.rates,
            baseRates: bases.get(d.id)?.rates ?? null,
            payPlan: snap ? planSent(snap.sources) : planOf(bases.get(d.id)),
            tripRates: ownRates.find((x) => x.tripId === tripId && x.driverId === id)?.rates ?? null,
            snapshot: snap ? { rates: snap.rates, sources: snap.sources } : null,
            wagePercent: snap
              ? (lowered.get(`${tripId}:${id}`) ?? null)
              : unsent.some((r) => r.id === tripId)
                ? (unsentPay.get(d.id)?.wagePercent ?? null)
                : null,
            paidHours: entered ? Number(entered.hours) : null,
          },
        ]
      : [];
  };
  return rows.map((row) => {
    const t = trucks.find((x) => x.id === row.truckId);
    return {
      ...row,
      truck: t ? { id: t.id, unitNumber: t.unitNumber } : null,
      drivers: [...driverOf(row.id, row.driverId), ...driverOf(row.id, row.coDriverId)],
      trailers: trailers
        .filter((x) => x.tripId === row.id)
        .map((x) => ({ id: x.id, unitNumber: x.unitNumber })),
      stops: stops.filter((s) => s.tripId === row.id),
      loads: (() => {
        const mine = new Set(
          carried
            .filter((s) => s.tripId === row.id)
            .map((s) => s.loadStop?.loadId)
            .filter((v): v is string => v !== undefined),
        );
        return revenue.filter((r) => mine.has(r.loadId));
      })(),
    };
  });
}

// Whole trips by id, in no particular order (settlements read their pay).
export async function findTrips(db: Pick<Tx, "select">, ids: string[]): Promise<TripRecord[]> {
  if (!ids.length) return [];
  return withChildren(db, await db.select().from(trip).where(inArray(trip.id, ids)));
}

export async function findTrip(db: Pick<Tx, "select">, id: string): Promise<TripRecord | undefined> {
  const rows = await db.select().from(trip).where(eq(trip.id, id));
  return (await withChildren(db, rows))[0];
}

export type TripListQuery = Paging &
  Place & {
    statuses?: TripStatus[] | undefined;
    window?: TimeWindow | undefined;
    // Text to find; stops: also in what only the trip's stops show.
    search?: { text: string; stops: boolean } | undefined;
    driverId?: string | undefined;
    truckId?: string | undefined;
    loadId?: string | undefined;
    fleetId?: string | undefined;
    // Only the trips of this driver or truck (own reach), or none.
    owner?: { driverId: string } | { truckId: string } | "none" | undefined;
  };

const carriesLoad = (db: Pick<Tx, "select">, loadId: string | SQL) =>
  exists(
    db
      .select({ one: sql`1` })
      .from(tripStop)
      .innerJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
      .where(and(eq(tripStop.tripId, trip.id), eq(loadStop.loadId, loadId))),
  );

const ofDriver = (driverId: string) => or(eq(trip.driverId, driverId), eq(trip.coDriverId, driverId));

// Trips whose truck or a driver is in the fleet now.
const inFleet = (db: Pick<Tx, "select">, fleetId: string) => {
  const crew = db.select({ id: driver.id }).from(driver).where(eq(driver.fleetId, fleetId));
  const units = db.select({ id: truck.id }).from(truck).where(eq(truck.fleetId, fleetId));
  return or(inArray(trip.driverId, crew), inArray(trip.coDriverId, crew), inArray(trip.truckId, units));
};

// When the truck reached a trip's first or last stop, or else is to: by its
// appointment, or its ETA where it has none. A skipped stop doesn't count.
const timeAt = (
  way: SQL,
) => sql`(select coalesce(ts.actual_arrival, ts.appointment_start, ls.appointment_start, ts.eta)
  from ${tripStop} ts left join ${loadStop} ls on ls.id = ts.load_stop_id
  where ts.trip_id = ${trip}.id and ts.skipped_at is null order by ts.position ${way} limit 1)`;

// What the list can be sorted by (src/http/sorting.ts).
const TRIP_SORTS = {
  tripNumber: [naturally(trip.tripNumber)],
  start: [byInstant(timeAt(sql`asc`))],
  end: [byInstant(timeAt(sql`desc`))],
};

export async function listTrips(db: Pick<Tx, "select">, q: TripListQuery): Promise<Listed<TripRecord>> {
  if (q.owner === "none") return nothingListed(q);
  const owner = q.owner
    ? "driverId" in q.owner
      ? ofDriver(q.owner.driverId)
      : eq(trip.truckId, q.owner.truckId)
    : undefined;
  const filters = and(
    owner,
    q.statuses ? inArray(trip.status, q.statuses) : undefined,
    q.driverId ? ofDriver(q.driverId) : undefined,
    q.truckId ? eq(trip.truckId, q.truckId) : undefined,
    q.loadId ? carriesLoad(db, q.loadId) : undefined,
    q.fleetId ? inFleet(db, q.fleetId) : undefined,
    q.window ? inWindow(q.window, new Date()) : undefined,
    q.search ? tripMatches(q.search.text, q.search.stops) : undefined,
  );
  const by = sorting(trip.id, TRIP_SORTS, q);
  const rows = await db
    .select({ row: trip, key: by.key })
    .from(trip)
    .where(and(filters, by.after))
    .orderBy(...by.by)
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return {
    rows: await withChildren(
      db,
      rows.map((r) => r.row),
    ),
    total: await countOf(db, q, trip, filters),
    ...sortedBy(q, rows),
  };
}

// ---- checks ----

export async function lockTrip(tx: Tx, id: string): Promise<TripRow | undefined> {
  await lockFleet(tx);
  const [row] = await tx.select().from(trip).where(eq(trip.id, id)).for("update");
  return row;
}

const closed = (row: TripRow, doing: string) => {
  if (row.status === "completed") throw tripState(`The trip is completed; reopen it to ${doing}`);
  if (row.status === "cancelled") throw tripState(`The trip is cancelled; reinstate it to ${doing}`);
};

async function activeTruck(tx: Tx, id: string, inService: boolean) {
  const [row] = await tx
    .select({
      archivedAt: truck.archivedAt,
      outOfServiceAt: truck.outOfServiceAt,
      unitNumber: truck.unitNumber,
    })
    .from(truck)
    .where(eq(truck.id, id));
  if (!row) throw assetUnavailable("No truck has this id");
  if (row.archivedAt) throw assetUnavailable(`Truck ${row.unitNumber} is archived`);
  if (inService && row.outOfServiceAt) throw assetUnavailable(`Truck ${row.unitNumber} is out of service`);
}

async function activeTrailers(tx: Tx, ids: string[], inService: boolean) {
  if (!ids.length) return;
  const rows = await tx
    .select({
      id: trailer.id,
      archivedAt: trailer.archivedAt,
      outOfServiceAt: trailer.outOfServiceAt,
      unitNumber: trailer.unitNumber,
    })
    .from(trailer)
    .where(inArray(trailer.id, ids));
  for (const id of ids) {
    const row = rows.find((r) => r.id === id);
    if (!row) throw assetUnavailable("No trailer has this id");
    if (row.archivedAt) throw assetUnavailable(`Trailer ${row.unitNumber} is archived`);
    if (inService && row.outOfServiceAt)
      throw assetUnavailable(`Trailer ${row.unitNumber} is out of service`);
  }
}

async function activeDrivers(tx: Tx, ids: string[]) {
  if (!ids.length) return;
  const rows = await tx
    .select({
      id: driver.id,
      archivedAt: driver.archivedAt,
      name: driver.name,
      terminatedOn: driver.terminatedOn,
    })
    .from(driver)
    .where(inArray(driver.id, ids));
  const today = rows.some((r) => r.terminatedOn !== null) ? await fleetToday(tx, new Date()) : "";
  for (const id of ids) {
    const row = rows.find((r) => r.id === id);
    if (!row) throw driverUnavailable("No driver has this id");
    if (row.archivedAt) throw driverUnavailable(`Driver ${row.name} is archived`);
    if (isTerminated(row.terminatedOn, today)) {
      throw driverUnavailable(`Driver ${row.name} was terminated on ${row.terminatedOn}`);
    }
  }
}

const trailerIdsOf = async (tx: Pick<Tx, "select">, tripId: string) =>
  (
    await tx
      .select({ id: tripTrailer.trailerId })
      .from(tripTrailer)
      .where(eq(tripTrailer.tripId, tripId))
      .orderBy(asc(tripTrailer.position))
  ).map((r) => r.id);

// No driver, truck or trailer of this trip is on another trip that holds it.
async function assertFree(tx: Tx, row: TripRow, trailerIds: string[]) {
  const { driverIds, truckId } = ownersOf(row);
  const conds = [
    truckId ? eq(trip.truckId, truckId) : undefined,
    ...driverIds.map(ofDriver),
    trailerIds.length
      ? exists(
          tx
            .select({ one: sql`1` })
            .from(tripTrailer)
            .where(and(eq(tripTrailer.tripId, trip.id), inArray(tripTrailer.trailerId, trailerIds))),
        )
      : undefined,
  ].filter((c) => c !== undefined);
  if (!conds.length) return;
  const [busy] = await tx
    .select({ tripNumber: trip.tripNumber })
    .from(trip)
    .where(and(ne(trip.id, row.id), inArray(trip.status, [...HOLDING]), or(...conds)))
    .limit(1);
  if (busy) {
    throw onAnotherTrip(
      `A driver, the truck or a trailer of this trip is on trip ${busy.tripNumber}, which is dispatched or under way`,
    );
  }
}

// What dispatching asks of a trip and its equipment, beyond being assigned.
async function assertDispatchable(tx: Tx, row: TripRow) {
  const stops = await stopsOf(tx, [row.id]);
  if (!stops.length) throw tripState("A trip is dispatched with at least one stop");
  // The driver needs somewhere to go and a time to be there: the first stop
  // not skipped must be booked. Later stops still to be scheduled are shown
  // on the trip (unscheduledStops) for the office to book on the way.
  const first = stops.find((s) => s.skippedAt === null);
  if (first?.unscheduled) {
    throw stopUnscheduled(
      `The first stop (load ${first.loadStop?.loadNumber}) has no appointment yet; book it first`,
    );
  }
  for (const s of stops) {
    if (s.loadStop?.loadStatus === "cancelled") {
      throw loadCancelled(`Load ${s.loadStop.loadNumber} is cancelled; take its stops off the trip`);
    }
  }
  const trailerIds = await trailerIdsOf(tx, row.id);
  await activeTruck(tx, row.truckId as string, true);
  await activeDrivers(tx, ownersOf(row).driverIds);
  await activeTrailers(tx, trailerIds, true);
  await assertFree(tx, row, trailerIds);
  const today = await fleetToday(tx, new Date());
  const expired = [
    ...(await complianceDates(tx, ownersOf(row).driverIds, row.truckId, trailerIds)).filter(
      (c) => c.expiresOn < today,
    ),
    // Permits, filings and policies that block (PI8).
    ...((await featureOn(tx, "compliance"))
      ? await lapsedRecords(
          tx,
          {
            tripId: row.id,
            truckId: row.truckId,
            trailerIds,
            driverIds: ownersOf(row).driverIds,
            carrierId: (await carrierOf(tx, row.truckId, today))?.carrierId ?? null,
          },
          today,
        )
      : []),
  ];
  if (expired.length) {
    throw complianceExpired(
      expired.map((c) => `${c.subject}: ${c.item} ran out on ${c.expiresOn}`).join("; "),
      expired,
    );
  }
}

export type ComplianceDate = { kind: string; id: string; subject: string; item: string; expiresOn: string };

// Every compliance date of a trip's drivers, truck and trailers that is set.
async function complianceDates(
  tx: Tx,
  driverIds: string[],
  truckId: string | null,
  trailerIds: string[],
): Promise<ComplianceDate[]> {
  const out: ComplianceDate[] = [];
  if (driverIds.length) {
    const rows = await tx
      .select({
        id: driver.id,
        name: driver.name,
        license: driver.licenseExpiresOn,
        medical: driver.medicalCardExpiresOn,
      })
      .from(driver)
      .where(inArray(driver.id, driverIds));
    for (const r of rows) {
      if (r.license)
        out.push({
          kind: DRIVER_KIND,
          id: r.id,
          subject: r.name,
          item: "driver's license",
          expiresOn: r.license,
        });
      if (r.medical)
        out.push({
          kind: DRIVER_KIND,
          id: r.id,
          subject: r.name,
          item: "medical card",
          expiresOn: r.medical,
        });
    }
  }
  const assets = [
    ...(truckId
      ? await tx
          .select({
            id: truck.id,
            unit: truck.unitNumber,
            inspection: truck.inspectionDueOn,
            registration: truck.registrationExpiresOn,
          })
          .from(truck)
          .where(eq(truck.id, truckId))
          .then((r) => r.map((x) => ({ ...x, kind: "truck" })))
      : []),
    ...(trailerIds.length
      ? await tx
          .select({
            id: trailer.id,
            unit: trailer.unitNumber,
            inspection: trailer.inspectionDueOn,
            registration: trailer.registrationExpiresOn,
          })
          .from(trailer)
          .where(inArray(trailer.id, trailerIds))
          .then((r) => r.map((x) => ({ ...x, kind: "trailer" })))
      : []),
  ];
  for (const a of assets) {
    const subject = `${a.kind === "truck" ? "Truck" : "Trailer"} ${a.unit}`;
    if (a.inspection)
      out.push({ kind: a.kind, id: a.id, subject, item: "annual inspection", expiresOn: a.inspection });
    if (a.registration)
      out.push({ kind: a.kind, id: a.id, subject, item: "registration", expiresOn: a.registration });
  }
  return out;
}

// Each state the stops are in, with the local day of the last stop there.
function stopStates(stops: TripStopRecord[]) {
  const out = new Map<string, string | null>();
  for (const s of stops) {
    const state = s.place.state.toUpperCase();
    const at = s.plannedEnd ?? s.plannedStart;
    out.set(
      state,
      at ? new Intl.DateTimeFormat("en-CA", { timeZone: s.zone }).format(at) : (out.get(state) ?? null),
    );
  }
  return [...out].map(([state, day]) => ({ state, day }));
}

// What runs out before the trip's last appointment, for dispatch to warn of.
async function complianceWarnings(tx: Tx, row: TripRecord): Promise<string[]> {
  const last = [...row.stops].reverse().find((s) => s.skippedAt === null && (s.plannedEnd ?? s.plannedStart));
  if (!last) return [];
  const due = (last.plannedEnd ?? last.plannedStart) as Date;
  const lastDay = new Intl.DateTimeFormat("en-CA", { timeZone: last.zone }).format(due);
  const dates = await complianceDates(
    tx,
    ownersOf(row).driverIds,
    row.truckId,
    row.trailers.map((t) => t.id),
  );
  const expiring = dates
    .filter((c) => c.expiresOn <= lastDay)
    .map((c) => `${c.subject}: ${c.item} runs out on ${c.expiresOn}, before the last appointment`);
  // Overdue preventive maintenance warns; only out of service blocks (MA5).
  const off = await featuresOff(tx);
  const overdue = off.has("maintenance")
    ? []
    : await overdueWarnings(
        tx,
        row.truckId,
        row.trailers.map((t) => t.id),
      );
  if (off.has("compliance")) return [...expiring, ...overdue];
  // Permits, filings and policies (PI9).
  const live = row.stops.filter((s) => s.skippedAt === null);
  const first = live.find((s) => s.plannedStart ?? s.plannedEnd);
  const firstAt = first ? ((first.plannedStart ?? first.plannedEnd) as Date) : null;
  const today = await fleetToday(tx, new Date());
  const firstDay =
    first && firstAt ? new Intl.DateTimeFormat("en-CA", { timeZone: first.zone }).format(firstAt) : null;
  const from = firstDay && firstDay > today ? firstDay : today;
  // Under whose papers it runs: the carrier it is leased to as the trip starts.
  const lease = await carrierOf(tx, row.truckId, from);
  const on = {
    tripId: row.id,
    truckId: row.truckId,
    trailerIds: row.trailers.map((t) => t.id),
    driverIds: ownersOf(row).driverIds,
    carrierId: lease?.carrierId ?? null,
  };
  const records = await recordWarnings(
    tx,
    on,
    {
      firstDay,
      lastDay,
      states: stopStates(live),
      truckLabel: row.truck ? `Truck ${row.truck.unitNumber}` : null,
    },
    today,
  );
  // Insurance: schedules, owner-operators, cargo value, hazmat, customers (PI16-PI18).
  const insurance = await insuranceWarnings(tx, on, from, lastDay > from ? lastDay : from);
  // One that ends before the trip starts is said too: who booked it may have
  // counted on the carrier's authority.
  const held = lease ?? (await carrierOf(tx, row.truckId, today));
  const leaving =
    held?.endsOn && held.endsOn < lastDay && !(await followed(tx, row.truckId, lastDay, held))
      ? [
          `Truck ${row.truck?.unitNumber ?? ""}: its lease to ${held.carrierName} ends on ${held.endsOn}, before the last appointment`,
        ]
      : [];
  // One long over, with no cover of the company's own to run under instead.
  const left = row.truckId && !held ? await lastLease(tx, row.truckId, from) : null;
  const ours = { truckId: row.truckId, trailerIds: [], driverIds: on.driverIds, carrierId: null };
  if (left && !(await coversOn(tx, "auto_liability", from, ours)).length) {
    leaving.push(
      `Truck ${row.truck?.unitNumber ?? ""}: its lease to ${left.carrierName} ended on ${left.endedOn}, and no auto liability policy of your own is in force`,
    );
  }
  return [...expiring, ...overdue, ...records, ...insurance, ...leaving];
}

// Whether leases that follow on without a gap keep the truck with the same
// carrier through `day`.
async function followed(tx: Tx, truckId: string | null, day: string, lease: LeasedTo): Promise<boolean> {
  let at: LeasedTo = lease;
  while (at.endsOn && at.endsOn < day) {
    const next = await carrierOf(tx, truckId, addDays(at.endsOn, 1));
    if (next?.carrierId !== lease.carrierId) return false;
    at = next;
  }
  return true;
}

// Refuses a previous trip that is this trip, a cancelled one, or one whose
// own chain leads back to this trip.
async function assertChain(tx: Tx, tripId: string | null, previousId: string) {
  if (previousId === tripId) throw tripChain("A trip cannot follow itself");
  const [prev] = await tx.select({ cancelledAt: trip.cancelledAt }).from(trip).where(eq(trip.id, previousId));
  if (!prev) throw tripChain("No trip has this id");
  if (prev.cancelledAt) throw tripChain("The previous trip is cancelled");
  if (tripId === null) return;
  let at: string | null = previousId;
  for (let i = 0; at !== null && i < MAX_CHAIN; i++) {
    const [step]: Array<{ previousTripId: string | null }> = await tx
      .select({ previousTripId: trip.previousTripId })
      .from(trip)
      .where(eq(trip.id, at));
    at = step?.previousTripId ?? null;
    if (at === tripId) throw tripChain("The previous trip already follows this one");
  }
}

// Locks the loads named, in id order, so link checks and the invoice check
// see a settled answer. Returns their rows.
async function lockLoads(tx: Tx, loadIds: Iterable<string>) {
  const ids = [...new Set(loadIds)].sort();
  if (!ids.length) return [];
  return tx
    .select({ id: load.id, loadNumber: load.loadNumber, status: load.status })
    .from(load)
    .where(inArray(load.id, ids))
    .orderBy(asc(load.id))
    .for("update");
}

// An invoiced load stays delivered: a trip write that would undo one of its
// deliveries is refused.
async function assertInvoicedStillDelivered(tx: Tx, loadIds: Set<string>) {
  if (!loadIds.size) return;
  const rows = await tx
    .select({ id: load.id, loadNumber: load.loadNumber })
    .from(load)
    .where(and(inArray(load.id, [...loadIds]), eq(load.status, "invoiced")));
  for (const r of rows) {
    if ((await loadDeliveredAt(tx, r.id)) === null) {
      throw loadInvoiced(`Load ${r.loadNumber} is invoiced, and this would undo one of its deliveries`);
    }
  }
}

const loadsOfStops = async (tx: Pick<Tx, "select">, tripId: string) =>
  new Set(
    (
      await tx
        .select({ loadId: loadStop.loadId })
        .from(tripStop)
        .innerJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
        .where(eq(tripStop.tripId, tripId))
    ).map((r) => r.loadId),
  );

// Another trip that is not cancelled already carries one of these load stops.
async function assertStopsFree(tx: Tx, tripId: string, loadStopIds: string[]) {
  if (!loadStopIds.length) return;
  const [taken] = await tx
    .select({ tripNumber: trip.tripNumber })
    .from(tripStop)
    .innerJoin(trip, eq(trip.id, tripStop.tripId))
    .where(
      and(
        inArray(tripStop.loadStopId, loadStopIds),
        ne(trip.id, tripId),
        isNull(trip.cancelledAt),
        isNull(tripStop.skippedAt),
      ),
    )
    .limit(1);
  if (taken) throw loadStopOnTrip(`Trip ${taken.tripNumber} already carries this load stop`);
}

// ---- stops ----

type FacilityInfo = { timezone: string | null; archived: boolean };

async function facilityOf(tx: Tx, id: string): Promise<FacilityInfo> {
  const [row] = await tx
    .select({ timezone: facility.timezone, archivedAt: facility.archivedAt })
    .from(facility)
    .where(eq(facility.id, id))
    .for("share");
  if (!row) throw facilityUnavailable("No facility has this id");
  return { timezone: row.timezone, archived: row.archivedAt !== null };
}

type OwnValues = {
  loadStopId: string | null;
  kind: TripStopKind | null;
  facilityId: string | null;
  timezone: string | null;
  appointmentStart: Date | null;
  appointmentEnd: Date | null;
  label: string | null;
  notes: string | null;
};
const OWN_FIELDS = [
  "loadStopId",
  "kind",
  "facilityId",
  "timezone",
  "appointmentStart",
  "appointmentEnd",
  "label",
  "notes",
] as const;

const sameValue = (a: unknown, b: unknown) =>
  a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b;

// A stop's planned values after an edit (before is null for a new stop).
async function stopValues(
  tx: Tx,
  before: TripStopRow | null,
  entry: TripStopInput,
  index: number,
): Promise<OwnValues> {
  const at = `stops[${index}]`;
  const loadStopId = entry.loadStopId !== undefined ? entry.loadStopId : (before?.loadStopId ?? null);
  const label = entry.label !== undefined ? entry.label : (before?.label ?? null);
  const notes = entry.notes !== undefined ? entry.notes : (before?.notes ?? null);
  if (loadStopId !== null) {
    if (
      entry.kind !== undefined ||
      entry.facilityId !== undefined ||
      entry.timezone !== undefined ||
      entry.appointmentStart !== undefined ||
      entry.appointmentEnd !== undefined
    ) {
      throw badInput(
        `${at}: a load's stop takes its facility and appointment from the load; change them there`,
      );
    }
    return {
      loadStopId,
      kind: null,
      facilityId: null,
      timezone: null,
      appointmentStart: null,
      appointmentEnd: null,
      label,
      notes,
    };
  }
  const own = before?.loadStopId ? null : before;
  const kind = entry.kind ?? own?.kind ?? null;
  const facilityId = entry.facilityId ?? own?.facilityId ?? null;
  if (!kind || !facilityId) {
    throw badInput(`${at}: a stop names a load stop (loadStopId), or has its own kind and facilityId`);
  }
  const place = await facilityOf(tx, facilityId);
  const newPlace = facilityId !== own?.facilityId;
  if (newPlace && place.archived)
    throw facilityUnavailable(`${at}: the facility is archived; restore it first`);
  // A facility new to the stop brings its own zone; with none yet, the zone
  // must be given (as for load stops), never the old place's kept.
  const timezone = entry.timezone ?? (newPlace ? place.timezone : own?.timezone) ?? null;
  if (!timezone) {
    throw facilityUnavailable(`${at}: the facility has no time zone yet; give the stop's timezone`);
  }
  // A time not given keeps its local clock time when the zone changes.
  const keep = (when: Date | null | undefined, field: string) =>
    !when
      ? null
      : own?.timezone && own.timezone !== timezone
        ? timeIn(wallClockIn(when, own.timezone), timezone, `${field} (kept)`)
        : when;
  const time = (given: string | null | undefined, kept: Date | null | undefined, field: string) =>
    given === undefined
      ? keep(kept, `${at}.${field}`)
      : given === null
        ? null
        : timeIn(given, timezone, `${at}.${field}`);
  const appointmentStart = time(entry.appointmentStart, own?.appointmentStart, "appointmentStart");
  const appointmentEnd = time(entry.appointmentEnd, own?.appointmentEnd, "appointmentEnd");
  if (appointmentEnd !== null && (appointmentStart === null || appointmentEnd < appointmentStart)) {
    throw badInput(`${at}.appointmentEnd: needs an appointmentStart at or before it`);
  }
  return { loadStopId: null, kind, facilityId, timezone, appointmentStart, appointmentEnd, label, notes };
}

// The index of the last stop the truck reached, or -1. It and every stop
// before it are the trip's history: they keep their places.
const lastReached = (stops: Array<Pick<TripStopRow, "actualArrival">>) =>
  stops.reduce((last, s, i) => (s.actualArrival ? i : last), -1);

// Make the trip's stops exactly the list given, in its order. An entry with
// an id edits that stop (only the fields it names); one without is a new
// stop; a stop left out is removed. Stops already reached stay first, in
// their order, at the same facility or load stop. Returns whether anything
// changed and the loads linked before or after.
async function writeStops(
  tx: Tx,
  row: TripRow,
  list: TripStopInput[],
): Promise<{ changed: boolean; loads: Set<string> }> {
  const before = await tx
    .select()
    .from(tripStop)
    .where(eq(tripStop.tripId, row.id))
    .orderBy(asc(tripStop.position));
  const byId = new Map(before.map((s) => [s.id, s]));
  const history = lastReached(before) + 1;
  for (let i = 0; i < history; i++) {
    if (list[i]?.id !== before[i]?.id) {
      throw stopOrder(
        `stops[${i}]: the stops up to the last one reached stay first, in their order; list them as they are`,
      );
    }
  }
  const seen = new Set<string>();
  const planned: Array<{ id: string | null; values: OwnValues }> = [];
  for (const [index, entry] of list.entries()) {
    const id = entry.id ?? null;
    if (id !== null) {
      if (!byId.has(id)) throw badInput(`stops[${index}].id: this trip has no stop with this id`);
      if (seen.has(id)) throw badInput(`stops[${index}].id: the stop is listed twice`);
      seen.add(id);
    }
    const prior = id === null ? null : (byId.get(id) ?? null);
    const values = await stopValues(tx, prior, entry, index);
    if (index < history && prior) {
      if (values.loadStopId !== prior.loadStopId || values.facilityId !== prior.facilityId) {
        throw stopOrder(`stops[${index}]: the truck has been there; its place cannot change`);
      }
    }
    planned.push({ id, values });
  }
  const linked = planned.map((p) => p.values.loadStopId).filter((v): v is string => v !== null);
  if (new Set(linked).size !== linked.length) throw badInput("stops: a load stop is listed twice");
  // Load stops newly on this trip: their loads are locked and checked.
  const fresh = planned.filter(
    (p) =>
      p.values.loadStopId !== null && (p.id === null || byId.get(p.id)?.loadStopId !== p.values.loadStopId),
  );
  const loads = await loadsOfStops(tx, row.id);
  const ids = fresh.map((p) => p.values.loadStopId as string);
  const found = ids.length
    ? await tx
        .select({ id: loadStop.id, loadId: loadStop.loadId })
        .from(loadStop)
        .where(inArray(loadStop.id, ids))
    : [];
  // A stop removed or pointed elsewhere takes its papers along, and papers on
  // the whole trip count for no load once it carries two.
  const gone = before.filter((s) => !seen.has(s.id)).map((s) => s.id);
  const repointed = planned.some((p) => p.id && byId.get(p.id)?.loadStopId !== p.values.loadStopId);
  const evidenceHeld =
    gone.length || repointed || fresh.length
      ? await holdInvoiceEvidence(tx, await papersOfTrip(tx, row.id), {
          loadIds: [...found.map((f) => f.loadId), ...loads],
          requiredOnly: !gone.length && !repointed,
        })
      : undefined;
  if (fresh.length) {
    for (const id of ids) {
      if (!found.some((f) => f.id === id)) throw badInput(`stops: no load stop has the id ${id}`);
    }
    const loadRows = await lockLoads(tx, [...found.map((f) => f.loadId), ...loads]);
    for (const f of found) {
      const l = loadRows.find((r) => r.id === f.loadId);
      if (l?.status === "cancelled") throw loadCancelled(`Load ${l.loadNumber} is cancelled`);
      if (l?.status === "invoiced") throw loadInvoiced(`Load ${l.loadNumber} is invoiced`);
      loads.add(f.loadId);
    }
    if (row.cancelledAt === null) await assertStopsFree(tx, row.id, ids);
  } else {
    await lockLoads(tx, loads);
  }
  let changed = false;
  if (gone.length) {
    await tx.delete(tripStop).where(inArray(tripStop.id, gone));
    changed = true;
  }
  const kept = planned.filter((p) => p.id !== null);
  const moves = planned.some((p, i) => p.id !== null && byId.get(p.id)?.position !== i + 1);
  if (moves && kept.length) {
    await tx
      .update(tripStop)
      .set({ position: sql`${tripStop.position} + 10000` })
      .where(
        inArray(
          tripStop.id,
          kept.map((p) => p.id as string),
        ),
      );
  }
  for (const [i, p] of planned.entries()) {
    const position = i + 1;
    if (p.id === null) {
      await tx.insert(tripStop).values({ tripId: row.id, position, ...p.values });
      changed = true;
      continue;
    }
    const prior = byId.get(p.id) as TripStopRow;
    const diff: Record<string, unknown> = {};
    for (const field of OWN_FIELDS) {
      if (!sameValue(prior[field], p.values[field])) diff[field] = p.values[field];
    }
    if (moves) diff.position = position;
    if (Object.keys(diff).length) {
      await tx.update(tripStop).set(diff).where(eq(tripStop.id, p.id));
      if (Object.keys(diff).some((k) => k !== "position") || prior.position !== position) changed = true;
    }
  }
  await evidenceHeld?.();
  return { changed, loads };
}

// Set started and delivered from the stops' actual times. The freight is
// aboard when the first pickup not skipped departs (on a trip with no pickup,
// the first stop not skipped); the trip is delivered when every stop is
// departed or skipped, at least one departed, and the last not skipped is not
// a waypoint (a hold is not a delivery). Returns whether the trip has just
// become delivered.
async function settleProgress(tx: Tx, row: TripRow): Promise<{ row: TripRow; delivered: boolean }> {
  if (row.dispatchedAt === null || row.completedAt !== null || row.cancelledAt !== null) {
    return { row, delivered: false };
  }
  const stops = await stopsOf(tx, [row.id]);
  const live = stops.filter((s) => s.skippedAt === null);
  const pickup = live.find((s) => s.type === "pickup") ?? live[0];
  const startedAt = pickup?.actualDeparture ?? null;
  const last = live.at(-1);
  const done =
    startedAt !== null &&
    live.every((s) => s.actualDeparture !== null) &&
    last !== undefined &&
    last.type !== "waypoint";
  const deliveredAt = done
    ? new Date(Math.max(...live.map((s) => (s.actualDeparture as Date).getTime())))
    : null;
  if (sameValue(startedAt, row.startedAt) && sameValue(deliveredAt, row.deliveredAt)) {
    return { row, delivered: false };
  }
  const [next] = await tx.update(trip).set({ startedAt, deliveredAt }).where(eq(trip.id, row.id)).returning();
  return { row: next as TripRow, delivered: row.deliveredAt === null && deliveredAt !== null };
}

// After a trip delivers, the one assigned trip that follows it in the chain
// (same truck or driver) is dispatched, if nothing stands in the way. With
// none, or more than one, nothing is dispatched: a wrong trip on the driver's
// screen is worse than none.
async function dispatchNext(tx: Tx, actor: Actor, done: TripRow, now: Date) {
  const next = await tx
    .select()
    .from(trip)
    .where(
      and(
        eq(trip.previousTripId, done.id),
        eq(trip.status, "assigned"),
        or(
          done.truckId ? eq(trip.truckId, done.truckId) : undefined,
          done.driverId ? ofDriver(done.driverId) : undefined,
          done.coDriverId ? ofDriver(done.coDriverId) : undefined,
        ),
      ),
    )
    .for("update");
  if (next.length !== 1) return;
  const candidate = next[0] as TripRow;
  await tx.execute(sql`savepoint trip_dispatch_next`);
  try {
    await assertDispatchable(tx, candidate);
  } catch (err) {
    await tx.execute(sql`rollback to savepoint trip_dispatch_next`);
    if (err instanceof Problem) return;
    throw err;
  }
  await tx.execute(sql`release savepoint trip_dispatch_next`);
  const was = await lockedTrip(tx, candidate.id);
  await tx
    .update(trip)
    // A delivery the geofence saw dispatches the next trip in the name of
    // whoever dispatched the one delivered.
    .set({ dispatchedAt: now, dispatchedBy: actor.kind === "system" ? done.dispatchedBy : actor.principalId })
    .where(eq(trip.id, candidate.id));
  await snapshotPay(tx, candidate);
  await tripUpdated(tx, actor, was, ["status", "dispatch"], { afterTrip: done.id });
}

// ---- assignment ----

type Assignment = {
  truckId: string | null;
  driverId: string | null;
  coDriverId: string | null;
  trailerIds: string[];
  follows: boolean;
};

const sameList = (a: readonly string[], b: readonly string[]) => a.join() === b.join();

// The trailers after the input, and whether they are only the truck's
// (docs/design/trip-trailers.md). A list given with a new truck that is just
// what it pulls is the truck's too: apps fill it in for the office.
function trailersOf(
  before: Assignment,
  input: TripInput,
  truckId: string | null,
  pulled: string[],
  underWay: boolean,
): { trailerIds: string[]; follows: boolean } {
  const given = input.trailerIds;
  const kept = given ?? before.trailerIds;
  if (input.trailersFollowTruck === true) {
    if (truckId === null) throw badInput("trailersFollowTruck: needs a truck");
    if (given && !sameList(given, pulled)) {
      throw badInput("trailersFollowTruck: leave trailerIds out; the trailers are the truck's");
    }
    return { trailerIds: pulled, follows: true };
  }
  const may = input.trailersFollowTruck !== false && truckId !== null;
  if (truckId === before.truckId) {
    const same = given === undefined || sameList(given, before.trailerIds);
    return { trailerIds: kept, follows: may && same && before.follows };
  }
  if (given) return { trailerIds: given, follows: may && sameList(given, pulled) };
  // Trailers that were only the old truck's stay with it. Under way they are
  // kept: the new truck takes over what the old one was pulling.
  const leave =
    !before.trailerIds.length || (before.follows && !underWay && input.trailersFollowTruck !== false);
  if (leave) return { trailerIds: pulled, follows: may };
  return { trailerIds: kept, follows: false };
}

// The truck, drivers and trailers after the input, with checks on anything
// newly named. A truck newly named brings its seated drivers when the input
// names none and the trip has none, and its trailers (trailersOf).
async function assignmentOf(
  tx: Tx,
  before: Assignment,
  input: TripInput,
  underWay = false,
): Promise<Assignment> {
  const truckId = input.truckId !== undefined ? input.truckId : before.truckId;
  let driverId = input.driverId !== undefined ? input.driverId : before.driverId;
  let coDriverId = input.coDriverId !== undefined ? input.coDriverId : before.coDriverId;
  const crew = truckId === null ? undefined : (await crewOf(tx, [truckId])).get(truckId);
  if (truckId !== null && truckId !== before.truckId) {
    await activeTruck(tx, truckId, false);
    if (input.driverId === undefined && input.coDriverId === undefined && driverId === null && crew) {
      driverId = crew.driverIds[0] ?? null;
      coDriverId = crew.driverIds[1] ?? null;
    }
  }
  const { trailerIds, follows } = trailersOf(before, input, truckId, crew?.trailerIds ?? [], underWay);
  if (driverId === null && coDriverId !== null) {
    throw badInput("coDriverId: a trip with a second driver names its first (driverId)");
  }
  if (driverId !== null && driverId === coDriverId) throw badInput("coDriverId: must not be the driverId");
  if (new Set(trailerIds).size !== trailerIds.length) throw badInput("trailerIds: a trailer is listed twice");
  if (trailerIds.length > 3) throw badInput("trailerIds: at most three trailers");
  await activeDrivers(
    tx,
    [driverId, coDriverId].filter(
      (d): d is string => d !== null && d !== before.driverId && d !== before.coDriverId,
    ),
  );
  await activeTrailers(
    tx,
    trailerIds.filter((t) => !before.trailerIds.includes(t)),
    false,
  );
  return { truckId, driverId, coDriverId, trailerIds, follows };
}

async function writeTrailers(tx: Tx, tripId: string, before: string[], after: string[]) {
  if (before.join() === after.join()) return false;
  await tx.delete(tripTrailer).where(eq(tripTrailer.tripId, tripId));
  if (after.length) {
    await tx
      .insert(tripTrailer)
      .values(after.map((trailerId, position) => ({ tripId, trailerId, position })));
  }
  return true;
}

// ---- trips ----

// What a pay correction may change on a closed trip.
const PAY_CHANGES = ["loadedMiles", "deadheadMiles", "payRates", "driverRates", "paidHours"];

const PLAIN = ["notes", "internalNotes"] as const;

export async function createTrip(
  tx: Tx,
  actor: SignedIn,
  input: TripInput,
  now = new Date(),
): Promise<TripRecord> {
  await lockFleet(tx);
  const a = await assignmentOf(
    tx,
    { truckId: null, driverId: null, coDriverId: null, trailerIds: [], follows: false },
    input,
  );
  if (input.previousTripId) await assertChain(tx, null, input.previousTripId);
  const rates = payRateChanges(null, input.payRates);
  const tripNumber = input.tripNumber ?? (await nextTripNumber(tx, now));
  const [row] = await guardNumber(
    tx
      .insert(trip)
      .values({
        tripNumber,
        truckId: a.truckId,
        driverId: a.driverId,
        coDriverId: a.coDriverId,
        trailersFollowTruck: a.follows,
        previousTripId: input.previousTripId ?? null,
        loadedMiles: milesColumn(input.loadedMiles ?? null),
        deadheadMiles: milesColumn(input.deadheadMiles ?? null),
        loadedMilesSource: enteredSource(input.loadedMiles),
        deadheadMilesSource: enteredSource(input.deadheadMiles),
        notes: input.notes ?? null,
        internalNotes: input.internalNotes ?? null,
        ...rates.set,
        createdBy: actor.principalId,
      })
      .returning(),
  );
  if (!row) throw new Error("createTrip: insert returned no row");
  await writeTrailers(tx, row.id, [], a.trailerIds);
  if (input.stops?.length) await writeStops(tx, row, input.stops);
  tripEvent(tx, actor, "created", row, { tripNumber: row.tripNumber });
  return (await findTrip(tx, row.id)) as TripRecord;
}

// The trip after the patch, or undefined when there is none. Only the fields
// given change; a patch that changes nothing writes nothing. onTruck: trailers
// the truck was already pulling, which need not be in service to be named.
export async function updateTrip(
  tx: Tx,
  actor: SignedIn,
  id: string,
  patch: TripPatch,
  now = new Date(),
  onTruck: readonly string[] = [],
): Promise<TripRecord | undefined> {
  const before = await lockTrip(tx, id);
  if (!before) return undefined;
  const was = await lockedTrip(tx, id);
  const next: Partial<TripRow> = {};
  const changed: string[] = [];
  for (const key of PLAIN) {
    const value = patch[key];
    if (value !== undefined && value !== before[key]) {
      next[key] = value;
      changed.push(key);
    }
  }
  if (patch.tripNumber !== undefined && patch.tripNumber !== before.tripNumber) {
    next.tripNumber = patch.tripNumber;
    changed.push("tripNumber");
  }
  for (const key of ["loadedMiles", "deadheadMiles"] as const) {
    const value = patch[key];
    if (value !== undefined && !sameMiles(milesColumn(value), before[key])) {
      next[key] = milesColumn(value);
      next[`${key}Source`] = enteredSource(value);
      changed.push(key);
    }
  }
  const rates = payRateChanges(before, patch.payRates);
  if (rates.changed.length) {
    Object.assign(next, rates.set);
    changed.push("payRates");
  }
  if (patch.previousTripId !== undefined && patch.previousTripId !== before.previousTripId) {
    if (patch.previousTripId !== null) await assertChain(tx, id, patch.previousTripId);
    next.previousTripId = patch.previousTripId;
    changed.push("previousTripId");
  }
  const assigning =
    patch.truckId !== undefined ||
    patch.driverId !== undefined ||
    patch.coDriverId !== undefined ||
    patch.trailerIds !== undefined ||
    patch.trailersFollowTruck !== undefined;
  const trailersBefore = await trailerIdsOf(tx, id);
  let trailersAfter = trailersBefore;
  if (assigning) {
    const a = await assignmentOf(
      tx,
      {
        truckId: before.truckId,
        driverId: before.driverId,
        coDriverId: before.coDriverId,
        trailerIds: trailersBefore,
        follows: before.trailersFollowTruck,
      },
      patch,
      before.dispatchedAt !== null,
    );
    const moved =
      a.truckId !== before.truckId ||
      a.driverId !== before.driverId ||
      a.coDriverId !== before.coDriverId ||
      a.follows !== before.trailersFollowTruck ||
      !sameList(a.trailerIds, trailersBefore);
    if (moved) {
      closed(before, "change its truck, drivers or trailers");
      if (before.dispatchedAt !== null && (a.truckId === null || a.driverId === null)) {
        throw tripState("A dispatched trip keeps a truck and a driver; undispatch it first");
      }
      for (const key of ["truckId", "driverId", "coDriverId"] as const) {
        if (a[key] !== before[key]) {
          next[key] = a[key];
          changed.push(key);
        }
      }
      if (a.follows !== before.trailersFollowTruck) {
        next.trailersFollowTruck = a.follows;
        changed.push("trailersFollowTruck");
      }
      trailersAfter = a.trailerIds;
      if (!sameList(trailersAfter, trailersBefore)) changed.push("trailerIds");
    }
  }
  let loads = new Set<string>();
  if (patch.stops !== undefined) {
    const stopsChanged = await (async () => {
      const r = await writeStops(tx, before, patch.stops as TripStopInput[]);
      loads = r.loads;
      return r.changed;
    })();
    if (stopsChanged) {
      closed(before, "change its stops");
      changed.push("stops");
    }
  }
  // The crew after this write; a driver cleared from the trip is null here.
  const crew = [
    "driverId" in next ? next.driverId : before.driverId,
    "coDriverId" in next ? next.coDriverId : before.coDriverId,
  ];
  // Hours and rates of a driver taken off the trip go with them, so they don't
  // come back if the driver is put back on later.
  if (changed.includes("driverId") || changed.includes("coDriverId")) {
    const stay = crew.filter((d): d is string => d !== null && d !== undefined);
    const gone = await tx
      .delete(tripPaidHours)
      .where(
        and(eq(tripPaidHours.tripId, id), stay.length ? notInArray(tripPaidHours.driverId, stay) : undefined),
      )
      .returning({ driverId: tripPaidHours.driverId });
    if (gone.length && !changed.includes("paidHours")) changed.push("paidHours");
    const dropped = await tx
      .delete(tripDriverRates)
      .where(
        and(
          eq(tripDriverRates.tripId, id),
          stay.length ? notInArray(tripDriverRates.driverId, stay) : undefined,
        ),
      )
      .returning({ driverId: tripDriverRates.driverId });
    if (dropped.length) changed.push("driverRates");
  }
  if (patch.driverRates !== undefined) {
    if ((await writeDriverRates(tx, id, crew, patch.driverRates)) && !changed.includes("driverRates"))
      changed.push("driverRates");
  }
  if (patch.paidHours !== undefined) {
    if ((await writePaidHours(tx, id, crew, patch.paidHours)) && !changed.includes("paidHours"))
      changed.push("paidHours");
  }
  if (!changed.length) return was;
  const changesHere = changed.filter((c) => !["notes", "internalNotes", "tripNumber"].includes(c));
  if (changesHere.length) {
    closed(
      before,
      changesHere.every((c) => PAY_CHANGES.includes(c))
        ? "change it, or correct its pay with PATCH /v1/trips/{id}/pay"
        : "change it",
    );
  }
  const [updated] = Object.keys(next).length
    ? await guardNumber(tx.update(trip).set(next).where(eq(trip.id, id)).returning())
    : await tx.update(trip).set({ updatedAt: new Date() }).where(eq(trip.id, id)).returning();
  const row = updated as TripRow;
  await writeTrailers(tx, id, trailersBefore, trailersAfter);
  if (row.dispatchedAt !== null && changed.some((c) => c === "driverId" || c === "coDriverId")) {
    await snapshotPay(tx, row);
  }
  const progress = await settleProgress(tx, row);
  if (progress.row.status !== row.status) changed.push("status");
  // Under way before or after its progress is settled: a stop added to a
  // delivered trip puts it back in transit.
  const underWay = [row.status, progress.row.status].some((x) => x === "dispatched" || x === "in_transit");
  if (underWay && changed.some((c) => ["truckId", "driverId", "coDriverId", "trailerIds"].includes(c))) {
    // Only what is new on the trip must be in service: a trailer that broke
    // down on the way must not hold up changing the rest. A new truck hooks
    // every trailer anew.
    const newTruck = changed.includes("truckId");
    if (newTruck) await activeTruck(tx, row.truckId as string, true);
    const had = newTruck ? [] : [...trailersBefore, ...onTruck];
    await activeTrailers(
      tx,
      trailersAfter.filter((t) => !had.includes(t)),
      true,
    );
    await assertFree(tx, row, trailersAfter);
  }
  await assertInvoicedStillDelivered(tx, loads);
  const record = await tripUpdated(tx, actor, was, changed);
  if (progress.delivered) await dispatchNext(tx, actor, progress.row, now);
  return record;
}

// A driver changed what the truck pulls (before, after): its trip under way
// takes the same trailers. One whose trailers the office picked also keeps
// those not hooked yet, so dropping the wrong trailer first does not lose the
// planned one. A trailer hooked that was not planned takes the place of one
// still waited for.
export async function truckPullsOnTrip(
  tx: Tx,
  actor: SignedIn,
  truckId: string,
  before: readonly string[],
  after: readonly string[],
  now: Date,
): Promise<void> {
  const [live] = await tx
    .select({ id: trip.id, follows: trip.trailersFollowTruck })
    .from(trip)
    .where(and(eq(trip.truckId, truckId), inArray(trip.status, [...HOLDING])))
    .orderBy(asc(trip.id))
    .limit(1);
  if (!live) return;
  if (live.follows) {
    await updateTrip(tx, actor, live.id, { trailersFollowTruck: true }, now, before);
    return;
  }
  const planned = await trailerIdsOf(tx, live.id);
  const waiting = planned.filter((id) => !before.includes(id) && !after.includes(id));
  const unplanned = after.filter((id) => !before.includes(id) && !planned.includes(id));
  const still = waiting.slice(unplanned.length);
  const next = [...after, ...still].slice(0, 3);
  // Partly hooked, the plan stands in its own order.
  if (still.length && next.length === planned.length && next.every((id) => planned.includes(id))) return;
  await updateTrip(tx, actor, live.id, { trailerIds: next }, now, before);
}

// What a truck pulls changed: the trips not dispatched yet that only follow it
// take its trailers now, and so do those of a truck one was taken from.
export async function followTrucks(
  tx: Tx,
  actor: SignedIn,
  truckId: string,
  trailerIds: readonly string[],
  now = new Date(),
): Promise<void> {
  const trips = await tx
    .select({ id: trip.id })
    .from(trip)
    .where(
      and(
        trip.trailersFollowTruck,
        inArray(trip.status, ["planned", "assigned"]),
        or(
          eq(trip.truckId, truckId),
          trailerIds.length
            ? exists(
                tx
                  .select({ one: sql`1` })
                  .from(tripTrailer)
                  .where(
                    and(eq(tripTrailer.tripId, trip.id), inArray(tripTrailer.trailerId, [...trailerIds])),
                  ),
              )
            : undefined,
        ),
      ),
    )
    .orderBy(asc(trip.id));
  for (const { id } of trips) await updateTrip(tx, actor, id, { trailersFollowTruck: true }, now);
}

// Sets or clears the hours entered for hourly pay; true when any changed.
// Only the trip's own drivers (after this write) may have hours.
async function writePaidHours(
  tx: Tx,
  tripId: string,
  crew: Array<string | null | undefined>,
  entries: Array<{ driverId: string; hours: number | null }>,
): Promise<boolean> {
  const seen = new Set<string>();
  let changed = false;
  for (const e of entries) {
    if (seen.has(e.driverId)) throw badInput(`paidHours names driver ${e.driverId} twice`);
    seen.add(e.driverId);
    const [current] = await tx
      .select({ hours: tripPaidHours.hours })
      .from(tripPaidHours)
      .where(and(eq(tripPaidHours.tripId, tripId), eq(tripPaidHours.driverId, e.driverId)));
    if (e.hours === null) {
      if (!current) continue;
      await tx
        .delete(tripPaidHours)
        .where(and(eq(tripPaidHours.tripId, tripId), eq(tripPaidHours.driverId, e.driverId)));
      changed = true;
      continue;
    }
    if (!crew.includes(e.driverId)) throw badInput(`paidHours: driver ${e.driverId} is not on the trip`);
    const hours = e.hours.toFixed(2);
    if (current && Number(current.hours) === Number(hours)) continue;
    await tx
      .insert(tripPaidHours)
      .values({ tripId, driverId: e.driverId, hours })
      .onConflictDoUpdate({ target: [tripPaidHours.tripId, tripPaidHours.driverId], set: { hours } });
    changed = true;
  }
  return changed;
}

// Sets one driver's own rates on the trip, over the trip's; true when any
// changed. Only the trip's own drivers (after this write) may have rates.
async function writeDriverRates(
  tx: Tx,
  tripId: string,
  crew: Array<string | null | undefined>,
  entries: DriverRatesInput[],
): Promise<boolean> {
  const seen = new Set<string>();
  let changed = false;
  for (const e of entries) {
    if (seen.has(e.driverId)) throw badInput(`driverRates names driver ${e.driverId} twice`);
    seen.add(e.driverId);
    if (!crew.includes(e.driverId)) throw badInput(`driverRates: driver ${e.driverId} is not on the trip`);
    const at = and(eq(tripDriverRates.tripId, tripId), eq(tripDriverRates.driverId, e.driverId));
    const [current] = await tx.select(rateColumns(tripDriverRates)).from(tripDriverRates).where(at);
    const before = current ?? NO_PAY_RATES;
    const rates = payRateChanges(before, e.payRates);
    if (!rates.changed.length) continue;
    changed = true;
    if (Object.values({ ...before, ...rates.set }).every((v) => v === null)) {
      await tx.delete(tripDriverRates).where(at);
      continue;
    }
    const set = rates.set as Partial<PayRateColumns>;
    await tx
      .insert(tripDriverRates)
      .values({ tripId, driverId: e.driverId, ...set })
      .onConflictDoUpdate({ target: [tripDriverRates.tripId, tripDriverRates.driverId], set });
  }
  return changed;
}

// Brings the miles nobody entered on an open trip in step with its truck route
// as it is now (src/routing/legs.ts, refill). A trip completed before a number
// was known gets it once, unless a statement was approved without. Undefined
// when nothing changes: a trip closed or long delivered keeps what it has.
export async function fillTripMiles(tx: Tx, id: string, fills: Fills): Promise<TripRecord | undefined> {
  const before = await lockTrip(tx, id);
  if (!before || !stillAsked(before)) return undefined;
  const fields = tripFieldsOf(before, (await routesOf(tx, [before])).get(id) ?? []);
  const next: Partial<TripRow> = {};
  const changed: string[] = [];
  let was: TripRecord | undefined;
  for (const key of ["loadedMiles", "deadheadMiles"] as const) {
    const to = refill(fields[key], fills);
    if (!to) continue;
    if (before.completedAt && (await settlementOf(tx, eq(settlementLine.tripId, id)))) return undefined;
    was ??= await lockedTrip(tx, id);
    // A relay's loaded miles that an approved statement shared a load by stay.
    if (key === "loadedMiles" && (await sharesSettledOn(tx, sharing(was)))) continue;
    next[key] = milesColumn(to.miles);
    next[`${key}Source`] = to.miles === null ? null : "calculated";
    changed.push(key);
  }
  if (!was || !changed.length) return undefined;
  await tx.update(trip).set(next).where(eq(trip.id, id));
  return tripUpdated(tx, { kind: "system" }, was, changed, { source: "route" });
}

// The other trips that share a load with this one.
const sharing = (row: TripRecord) => [
  ...new Set(row.loads.flatMap((l) => l.carriers.map((c) => c.tripId)).filter((other) => other !== row.id)),
];

export type TripPayFields = {
  loadedMiles?: number | null | undefined;
  deadheadMiles?: number | null | undefined;
  payRates?: PayRatesPatch | undefined;
  driverRates?: DriverRatesInput[] | undefined;
  paidHours?: Array<{ driverId: string; hours: number | null }> | undefined;
};
export type TripPayCorrection = TripPayFields & { was: TripPayFields };

// Each value a set of pay fields names, by a flat name such as
// payRates.hourlyRate or paidHours.<driver id>.
function payValues(f: TripPayFields): Map<string, unknown> {
  const out = new Map<string, unknown>();
  const put = (name: string, value: unknown) => {
    // Compared as stored: at most four decimal places.
    if (value !== undefined)
      out.set(name, typeof value === "number" ? Math.round(value * 10_000) / 10_000 : value);
  };
  const rates = (name: string, r: PayRatesPatch | undefined) => {
    for (const field of PAY_RATE_FIELDS) put(`${name}.${field}`, r?.[field]);
  };
  put("loadedMiles", f.loadedMiles);
  put("deadheadMiles", f.deadheadMiles);
  rates("payRates", f.payRates);
  for (const d of f.driverRates ?? []) rates(`driverRates.${d.driverId}`, d.payRates);
  for (const h of f.paidHours ?? []) put(`paidHours.${h.driverId}`, h.hours);
  return out;
}

// Corrects what a closed trip pays (docs/design/pay-corrections.md): its
// miles, rates and hours, and nothing else, so it stays completed or
// cancelled as it was. Each value comes with the one the caller read; one
// changed since refuses the whole correction, unless it is already what was
// asked for (the same correction sent twice). What an approved statement
// counts doesn't change: miles and the trip's rates are every driver's, a
// driver's own rates and hours only theirs.
export async function correctTripPay(
  tx: Tx,
  actor: SignedIn,
  id: string,
  fix: TripPayCorrection,
  may: (row: TripRow) => boolean = () => true,
): Promise<TripRecord | undefined> {
  // Read without a lock first, as updateTripStop does.
  const [seen] = await tx.select().from(trip).where(eq(trip.id, id));
  if (!seen || !may(seen)) return undefined;
  const before = await lockTrip(tx, id);
  if (!before || !may(before)) return undefined;
  if (before.completedAt === null && before.cancelledAt === null) {
    throw tripState(`The trip is ${before.status}; change its pay with the trip itself until it is closed`);
  }
  const was = await lockedTrip(tx, id);
  const crew = was.drivers.map((d) => d.id);
  for (const list of ["driverRates", "paidHours"] as const) {
    for (const from of [fix, fix.was]) {
      const ids = (from[list] ?? []).map((e) => e.driverId);
      if (new Set(ids).size !== ids.length) throw badInput(`${list} names a driver twice`);
    }
    for (const e of fix[list] ?? []) {
      if (!crew.includes(e.driverId)) throw badInput(`${list}: driver ${e.driverId} is not on the trip`);
    }
  }
  const wanted = payValues(fix);
  if (!wanted.size) throw badInput("Name at least one value to correct");
  const read = payValues(fix.was);
  const unread = [...wanted.keys()].filter((name) => !read.has(name));
  if (unread.length) throw badInput(`was: give the value read for ${unread.join(", ")}`);
  const current = payValues({
    loadedMiles: before.loadedMiles === null ? null : Number(before.loadedMiles),
    deadheadMiles: before.deadheadMiles === null ? null : Number(before.deadheadMiles),
    payRates: payRatesOf(before),
    driverRates: was.drivers.map((d) => ({
      driverId: d.id,
      payRates: payRatesOf(d.tripRates ?? NO_PAY_RATES),
    })),
    paidHours: was.drivers.map((d) => ({ driverId: d.id, hours: d.paidHours })),
  });
  const moving = [...wanted.keys()].filter((name) => wanted.get(name) !== current.get(name));
  const stale = moving.filter((name) => read.get(name) !== current.get(name));
  if (stale.length) {
    throw new Problem(
      409,
      "trip-pay-changed",
      "Conflict",
      `Changed since it was read: ${stale.join(", ")}. Read the trip again`,
      { fields: stale },
    );
  }
  if (!moving.length) return was;
  // driverRates.<id>.<rate> and paidHours.<id> are one driver's; the rest is everyone's.
  const whose = moving.map((name) =>
    /^(driverRates|paidHours)\./.test(name) ? name.split(".")[1] : undefined,
  );
  const shared = whose.includes(undefined);
  for (const driverId of shared ? [undefined] : new Set(whose)) {
    await assertNotSettled(
      tx,
      driverId === undefined ? { tripId: id } : { tripId: id, driverId },
      "This trip's pay can't change",
    );
  }
  // A cancelled trip takes no share of its loads by miles.
  if (moving.includes("loadedMiles") && before.cancelledAt === null) {
    await assertSharesNotSettled(tx, sharing(was), "This trip's loaded miles can't change");
  }
  const next: Partial<TripRow> = {};
  const changed: string[] = [];
  for (const key of ["loadedMiles", "deadheadMiles"] as const) {
    if (!moving.includes(key)) continue;
    next[key] = milesColumn(fix[key] ?? null);
    // Emptied by hand on a closed trip: not filled in again.
    next[`${key}Source`] = "entered";
    changed.push(key);
  }
  const rates = payRateChanges(before, fix.payRates);
  if (rates.changed.length) {
    Object.assign(next, rates.set);
    changed.push("payRates");
  }
  if (await writeDriverRates(tx, id, crew, fix.driverRates ?? [])) changed.push("driverRates");
  if (await writePaidHours(tx, id, crew, fix.paidHours ?? [])) changed.push("paidHours");
  await tx
    .update(trip)
    .set({ ...next, updatedAt: new Date() })
    .where(eq(trip.id, id));
  return tripUpdated(tx, actor, was, changed);
}

const STRUCTURAL = [
  "kind",
  "facilityId",
  "timezone",
  "appointmentStart",
  "appointmentEnd",
  "label",
  "notes",
] as const;

// One stop changed in place: its plan (as listing every stop with this one
// edited), its ETA, its actual times, or whether it is skipped. Undefined
// when the trip or the stop does not exist.
export async function updateTripStop(
  tx: Tx,
  actor: SignedIn,
  tripId: string,
  stopId: string,
  edit: TripStopEdit,
  now = new Date(),
  // Whether the caller may write this trip's stops, judged on the locked row
  // so a reassignment can't slip in between the check and the write.
  may: (row: TripRow) => boolean = () => true,
): Promise<TripRecord | undefined> {
  // Read without a lock first: a trip the caller may not reach, or that isn't
  // there, never makes the fleet's other writers wait.
  const [seen] = await tx.select().from(trip).where(eq(trip.id, tripId));
  if (!seen || !may(seen)) return undefined;
  const before = await lockTrip(tx, tripId);
  if (!before || !may(before)) return undefined;
  const was = await lockedTrip(tx, tripId);
  const ids = (
    await tx
      .select({ id: tripStop.id })
      .from(tripStop)
      .where(eq(tripStop.tripId, tripId))
      .orderBy(asc(tripStop.position))
  ).map((s) => s.id);
  const index = ids.indexOf(stopId);
  if (index < 0) return undefined;
  const changed: string[] = [];
  let loads = new Set<string>();
  const structural: TripStopInput = { id: stopId };
  for (const key of STRUCTURAL) if (edit[key] !== undefined) Object.assign(structural, { [key]: edit[key] });
  if (Object.keys(structural).length > 1) {
    const r = await writeStops(
      tx,
      before,
      ids.map((id) => (id === stopId ? structural : { id })),
    );
    loads = r.loads;
    if (r.changed) {
      closed(before, "change its stops");
      changed.push("stops");
    }
  } else {
    loads = await loadsOfStops(tx, tripId);
    await lockLoads(tx, loads);
  }
  const timed =
    edit.eta !== undefined ||
    edit.actualArrival !== undefined ||
    edit.actualDeparture !== undefined ||
    edit.skipped !== undefined ||
    edit.geofencePaused !== undefined;
  if (timed && (await writeActuals(tx, before, index, edit, now))) {
    if (!changed.includes("stops")) changed.push("stops");
  }
  if (!changed.length) return was;
  const [row] = (await tx
    .update(trip)
    .set({ updatedAt: new Date() })
    .where(eq(trip.id, tripId))
    .returning()) as TripRow[];
  const progress = await settleProgress(tx, row as TripRow);
  if (progress.row.status !== before.status) changed.push("status");
  await assertInvoicedStillDelivered(tx, loads);
  // A truck device acts for the drivers seated in it when it writes (ADR 0001).
  const attribution =
    actor.kind === "device"
      ? await rosterAt(tx, actor.truckId, now).then((ids) =>
          ids.length ? { onBehalfOf: ids } : { onBehalfOf: ids, unattributed: true },
        )
      : {};
  const record = await tripUpdated(tx, actor, was, changed, { stopId, ...attribution });
  if (progress.delivered) await dispatchNext(tx, actor, progress.row, now);
  return record;
}

// ETA, actual arrival and departure, and skipping, on the stop at index.
// Stops are worked in order: arriving waits for every earlier stop to be
// departed or skipped, and a stop with a later stop reached keeps its times.
async function writeActuals(
  tx: Tx,
  row: TripRow,
  index: number,
  edit: TripStopEdit,
  now: Date,
): Promise<boolean> {
  closed(row, "change its stops");
  const stops = await stopsOf(tx, [row.id]);
  const stop = stops[index] as TripStopRecord;
  const working = row.dispatchedAt !== null;
  const future = (at: Date, field: string) => {
    if (at.getTime() > now.getTime() + FUTURE_SLACK_MS) throw badInput(`${field}: must not be in the future`);
    return at;
  };
  const value = (given: string | null | undefined, kept: Date | null, field: string) =>
    given === undefined ? kept : given === null ? null : timeIn(given, stop.zone, field);
  const eta = value(edit.eta, stop.eta, "eta");
  let arrival = value(edit.actualArrival, stop.actualArrival, "actualArrival");
  let departure = value(edit.actualDeparture, stop.actualDeparture, "actualDeparture");
  if (arrival && edit.actualArrival) arrival = future(arrival, "actualArrival");
  if (departure && edit.actualDeparture) departure = future(departure, "actualDeparture");
  const skippedAt =
    edit.skipped === undefined ? stop.skippedAt : edit.skipped ? (stop.skippedAt ?? now) : null;
  const timesChange =
    !sameValue(arrival, stop.actualArrival) ||
    !sameValue(departure, stop.actualDeparture) ||
    !sameValue(skippedAt, stop.skippedAt);
  if (timesChange && !working) throw tripState("Actual times are recorded on a dispatched trip");
  if (timesChange && stops.slice(index + 1).some((s) => s.actualArrival !== null)) {
    throw stopOrder("A later stop has been reached; clear its times first");
  }
  if (arrival && !stop.actualArrival) {
    const waiting = stops.slice(0, index).find((s) => s.actualDeparture === null && s.skippedAt === null);
    if (waiting) {
      throw stopOrder(`Stop ${waiting.position} is not departed or skipped yet; stops are worked in order`);
    }
  }
  if (departure && !arrival) throw badInput("actualDeparture: needs an actualArrival");
  if (departure && arrival && departure < arrival)
    throw badInput("actualDeparture: must not be before actualArrival");
  if (skippedAt && arrival) throw stopOrder("A stop the truck reached is not skipped; clear its times first");
  const diff: Partial<TripStopRow> = {};
  if (!sameValue(eta, stop.eta)) diff.eta = eta;
  // A time a person writes is theirs (manual); one they clear keeps the
  // geofence off this stop until someone turns it back on.
  if (!sameValue(arrival, stop.actualArrival)) {
    diff.actualArrival = arrival;
    diff.arrivalSource = arrival ? "manual" : null;
    if (!arrival) diff.geofencePaused = true;
  }
  if (!sameValue(departure, stop.actualDeparture)) {
    diff.actualDeparture = departure;
    diff.departureSource = departure ? "manual" : null;
    if (!departure) diff.geofencePaused = true;
  }
  if (!sameValue(skippedAt, stop.skippedAt)) diff.skippedAt = skippedAt;
  if (edit.geofencePaused !== undefined && edit.geofencePaused !== stop.geofencePaused) {
    diff.geofencePaused = edit.geofencePaused;
  }
  if (!Object.keys(diff).length) return false;
  await tx.update(tripStop).set(diff).where(eq(tripStop.id, stop.id));
  // A skipped load stop is free for another trip; unskipping takes it back.
  if (stop.loadStopId && diff.skippedAt === null && row.cancelledAt === null) {
    await assertStopsFree(tx, row.id, [stop.loadStopId]);
  }
  return true;
}

// Arrival and departure the facility geofence saw (src/positions/geofence.ts),
// written as the system. Only the trip's current stop takes them (the first
// stop neither departed nor skipped), only into times nobody has set, and
// only while nobody paused the geofence on the stop; anything else is left as
// it is, so a person's entry always wins and a repeated job writes nothing new.
// `crew` is the truck and drivers whose points gave the times; when the trip
// no longer has exactly that crew under its lock, nothing is written and the
// answer is "crew-changed", so the caller judges again. True when something
// was written.
export async function applyGeofenceTimes(
  tx: Tx,
  tripId: string,
  stopId: string,
  times: { arrival?: Date | undefined; departure?: Date | undefined },
  crew: { truckId: string | null; driverId: string | null; coDriverId: string | null },
  now = new Date(),
): Promise<boolean | "crew-changed"> {
  const before = await lockTrip(tx, tripId);
  if (!before || (before.status !== "dispatched" && before.status !== "in_transit")) return false;
  if (
    before.truckId !== crew.truckId ||
    before.driverId !== crew.driverId ||
    before.coDriverId !== crew.coDriverId
  ) {
    return "crew-changed";
  }
  const loads = await loadsOfStops(tx, tripId);
  await lockLoads(tx, loads);
  const was = await lockedTrip(tx, tripId);
  const current = was.stops.find((st) => st.actualDeparture === null && st.skippedAt === null);
  if (!current || current.id !== stopId || current.geofencePaused) return false;
  const diff: Partial<TripStopRow> = {};
  const notAhead = (at: Date) => at.getTime() <= now.getTime() + FUTURE_SLACK_MS;
  let arrival = current.actualArrival;
  if (!arrival && times.arrival && notAhead(times.arrival)) {
    arrival = times.arrival;
    diff.actualArrival = arrival;
    diff.arrivalSource = "geofence";
  }
  if (arrival && times.departure && notAhead(times.departure) && times.departure >= arrival) {
    diff.actualDeparture = times.departure;
    diff.departureSource = "geofence";
  }
  if (!Object.keys(diff).length) return false;
  await tx.update(tripStop).set(diff).where(eq(tripStop.id, stopId));
  const [row] = (await tx
    .update(trip)
    .set({ updatedAt: new Date() })
    .where(eq(trip.id, tripId))
    .returning()) as TripRow[];
  const progress = await settleProgress(tx, row as TripRow);
  const changed = ["stops"];
  if (progress.row.status !== before.status) changed.push("status");
  await tripUpdated(tx, { kind: "system" }, was, changed, { stopId, source: "geofence" });
  if (progress.delivered) await dispatchNext(tx, { kind: "system" }, progress.row, now);
  return true;
}

// What an approved trip line paid of the rates; null: all of them.
export const percentPaid = (detail: Record<string, unknown> | null): number | null =>
  typeof detail?.wagePercent === "number" ? detail.wagePercent : null;

// The percent paid of a trip sent at a lower rate beside per diem. A driver no
// longer paid per diem gets the full rates for what is on no approved
// statement: the rate was lowered for the per diem.
async function loweredPay(
  db: Pick<Tx, "select">,
  snapshots: Array<{ tripId: string; driverId: string; wagePercent: string | null }>,
) {
  const out = new Map<string, number>();
  const sent = snapshots.filter((s) => s.wagePercent !== null);
  if (!sent.length) return out;
  const crew = await termsFor(db, [...new Set(sent.map((s) => s.driverId))]);
  const lines = await db
    .select({
      tripId: settlementLine.tripId,
      driverId: settlementLine.driverId,
      detail: settlementLine.detail,
    })
    .from(settlementLine)
    .innerJoin(settlement, eq(settlement.id, settlementLine.settlementId))
    .where(
      and(
        inArray(
          settlementLine.tripId,
          sent.map((s) => s.tripId),
        ),
        isNotNull(settlement.approvedAt),
      ),
    );
  const paid = new Map(lines.map((l) => [`${l.tripId}:${l.driverId}`, percentPaid(l.detail)]));
  for (const s of sent) {
    const key = `${s.tripId}:${s.driverId}`;
    const settled = paid.get(key);
    const percent =
      settled !== undefined ? settled : crew.get(s.driverId)?.paid ? Number(s.wagePercent) : null;
    if (percent !== null) out.set(key, percent);
  }
  return out;
}

// Copy each driver's resolved rates (driver, else pay plan) onto a dispatched
// trip, for drivers who have none yet, and drop those of drivers no longer on
// it. A driver keeps the rates of the moment they were first sent.
async function snapshotPay(tx: Tx, row: TripRow) {
  const ids = [row.driverId, row.coDriverId].filter((v): v is string => v !== null);
  await tx
    .delete(tripPaySnapshot)
    .where(
      and(
        eq(tripPaySnapshot.tripId, row.id),
        ids.length ? notInArray(tripPaySnapshot.driverId, ids) : undefined,
      ),
    );
  if (!ids.length) return;
  const found = await tx
    .select({
      id: driver.id,
      rates: rateColumns(driver),
    })
    .from(driver)
    .where(inArray(driver.id, ids));
  const bases = await payBases(tx, ids);
  const perDiem = await sentNow(tx, ids);
  for (const d of found) {
    const base = bases.get(d.id);
    const values: Record<string, unknown> = {};
    const sources: Record<string, string | null> = {};
    for (const field of PAY_RATE_FIELDS) {
      const own = d.rates[field];
      const fallback = base?.rates?.[field] ?? null;
      values[field] = own ?? fallback;
      sources[field] =
        own !== null ? DRIVER_KIND : fallback !== null ? (base?.plan ? "plan" : "terminal") : null;
    }
    // The plan they were sent under, whatever it is called later.
    if (base?.plan) Object.assign(sources, { planId: base.plan.id, planName: base.plan.name });
    await tx
      .insert(tripPaySnapshot)
      .values({
        tripId: row.id,
        driverId: d.id,
        ...(values as Partial<PayRateColumns>),
        sources,
        perDiemFunding: perDiem.get(d.id)?.funding ?? "none",
        wagePercent: perDiem.get(d.id)?.wagePercent?.toFixed(4) ?? null,
      })
      .onConflictDoNothing();
  }
}

export async function dispatchTrip(tx: Tx, actor: SignedIn, id: string, now = new Date()) {
  const before = await lockTrip(tx, id);
  if (!before) return undefined;
  if (HOLDING.includes(before.status)) return findTrip(tx, id);
  if (before.status === "planned") throw tripState("Assign a truck and a driver before dispatching");
  if (before.status !== "assigned") throw tripState(`A ${before.status} trip is not dispatched`);
  await assertDispatchable(tx, before);
  const was = await lockedTrip(tx, id);
  const [row] = (await tx
    .update(trip)
    .set({ dispatchedAt: now, dispatchedBy: actor.principalId })
    .where(eq(trip.id, id))
    .returning()) as TripRow[];
  await snapshotPay(tx, row as TripRow);
  const after = await tripUpdated(tx, actor, was, ["status", "dispatch"]);
  const warnings = [...(await complianceWarnings(tx, after)), ...facilityWarnings(after)];
  return warnings.length ? { ...after, warnings } : after;
}

// Back to assigned, while nothing has happened on it yet.
export async function undispatchTrip(tx: Tx, actor: SignedIn, id: string) {
  const before = await lockTrip(tx, id);
  if (!before) return undefined;
  if (before.status === "planned" || before.status === "assigned") return findTrip(tx, id);
  if (before.status !== "dispatched") throw tripState(`A ${before.status} trip cannot be undispatched`);
  const [reached] = await tx
    .select({ id: tripStop.id })
    .from(tripStop)
    .where(and(eq(tripStop.tripId, id), or(isNotNull(tripStop.actualArrival), isNotNull(tripStop.skippedAt))))
    .limit(1);
  if (reached) throw tripState("A stop has been reached or skipped; clear its times first");
  const was = await lockedTrip(tx, id);
  await tx.update(trip).set({ dispatchedAt: null, dispatchedBy: null }).where(eq(trip.id, id));
  await tx.delete(tripPaySnapshot).where(eq(tripPaySnapshot.tripId, id));
  const row = await tripUpdated(tx, actor, was, ["status", "dispatch"]);
  // Back before dispatch, it catches up with what its truck pulls by now.
  return row.trailersFollowTruck ? updateTrip(tx, actor, id, { trailersFollowTruck: true }) : row;
}

export type TripCancellation = {
  reason: CancelReason;
  note?: string | null | undefined;
  releasedAt?: string | undefined;
};

// Cancel a trip that has no freight aboard, or change why it was cancelled.
// tonu needs a dispatched trip; the stop the truck is waiting at, if any, is
// departed at releasedAt (now when not given) so the wait is on record. The
// load is not touched: cancelling it is the office's own step.
export async function cancelTrip(tx: Tx, actor: SignedIn, id: string, c: TripCancellation, now = new Date()) {
  const before = await lockTrip(tx, id);
  if (!before) return undefined;
  const note = c.note ?? null;
  if (c.reason === "other" && note === null)
    throw badInput("note: a cancellation for reason other needs a note");
  if (before.startedAt !== null) {
    throw tripState("The freight is aboard; change the trip's stops to deliver it somewhere instead");
  }
  if (c.reason === "tonu" && before.dispatchedAt === null) {
    throw tripState("A TONU is a truck dispatched and released unused; cancel with another reason");
  }
  const fresh = before.cancelledAt === null;
  // A cancellation already settled (its TONU paid) stays as it was.
  if (!fresh) await assertNotSettled(tx, { tripId: id }, "This trip's cancellation can't change");
  // A stop already departed (a relayed load dropped before the first pickup,
  // say) may be what an invoiced load's delivery rests on: a trip that has
  // left a stop is diverted by changing its stops, never cancelled.
  if (fresh) {
    const [left] = await tx
      .select({ id: tripStop.id })
      .from(tripStop)
      .where(and(eq(tripStop.tripId, id), isNotNull(tripStop.actualDeparture)))
      .limit(1);
    if (left) throw tripState("The trip has left a stop; change its stops instead of cancelling it");
  }
  if (!fresh && before.cancelReason === c.reason && before.cancelNote === note) return findTrip(tx, id);
  if (c.releasedAt !== undefined && (c.reason !== "tonu" || !fresh)) {
    throw badInput("releasedAt: given only when cancelling a trip as a TONU");
  }
  const changed = fresh ? ["status", "cancellation"] : ["cancellation"];
  const was = await lockedTrip(tx, id);
  if (fresh && c.reason === "tonu") {
    const stops = await stopsOf(tx, [id]);
    const waiting = stops.find((s) => s.actualArrival !== null && s.actualDeparture === null);
    if (waiting) {
      const released = c.releasedAt ? timeIn(c.releasedAt, waiting.zone, "releasedAt") : now;
      if (released < (waiting.actualArrival as Date)) {
        throw badInput("releasedAt: must not be before the arrival at the stop");
      }
      await tx
        .update(tripStop)
        .set({ actualDeparture: released, departureSource: "manual" })
        .where(eq(tripStop.id, waiting.id));
      changed.push("stops");
    } else if (c.releasedAt !== undefined) {
      throw badInput("releasedAt: the truck is not waiting at a stop");
    }
  }
  // Nobody drove the route calculated for it: only miles a person enters are paid.
  const uncounted: Partial<TripRow> = {};
  for (const key of ["loadedMiles", "deadheadMiles"] as const) {
    if (!fresh || before[`${key}Source`] !== "calculated") continue;
    // Loaded miles are not paid on a cancelled trip, and these are what an
    // approved statement shared a load by: reinstated, the trip still has them.
    if (key === "loadedMiles" && (await sharesSettledOn(tx, sharing(was)))) continue;
    uncounted[key] = null;
    uncounted[`${key}Source`] = null;
    changed.push(key);
  }
  await tx
    .update(trip)
    .set({
      ...uncounted,
      cancelReason: c.reason,
      cancelNote: note,
      ...(fresh ? { cancelledAt: now, cancelledBy: actor.principalId } : {}),
    })
    .where(eq(trip.id, id));
  return tripUpdated(tx, actor, was, changed);
}

// Undo a cancellation. A trip that was dispatched is dispatched again, so its
// equipment must be free and in service, and its load stops not carried by
// another trip meanwhile.
export async function reinstateTrip(tx: Tx, actor: SignedIn, id: string) {
  const before = await lockTrip(tx, id);
  if (!before) return undefined;
  if (before.cancelledAt === null) return findTrip(tx, id);
  await assertNotSettled(tx, { tripId: id }, "This trip can't be reinstated");
  const loads = await loadsOfStops(tx, id);
  const loadRows = await lockLoads(tx, loads);
  for (const l of loadRows)
    if (l.status === "cancelled") throw loadCancelled(`Load ${l.loadNumber} is cancelled`);
  const linked = (
    await tx
      .select({ id: tripStop.loadStopId })
      .from(tripStop)
      .where(and(eq(tripStop.tripId, id), isNotNull(tripStop.loadStopId), isNull(tripStop.skippedAt)))
  ).map((r) => r.id as string);
  await assertStopsFree(tx, id, linked);
  const was = await lockedTrip(tx, id);
  const changed = ["status", "cancellation"];
  // Trailers that were only the truck's are what it pulls by now.
  if (before.trailersFollowTruck && before.truckId !== null) {
    const pulled = (await crewOf(tx, [before.truckId])).get(before.truckId)?.trailerIds ?? [];
    if (await writeTrailers(tx, id, await trailerIdsOf(tx, id), pulled)) changed.push("trailerIds");
  }
  if (before.dispatchedAt !== null) await assertDispatchable(tx, before);
  // No stop had been departed when the trip was cancelled (cancelTrip), so a
  // departure now is the one a TONU wrote at the stop the truck waited at: the
  // truck is back there, waiting, with nothing aboard.
  const tonuStops = await tx
    .update(tripStop)
    .set({ actualDeparture: null, departureSource: null })
    .where(and(eq(tripStop.tripId, id), isNotNull(tripStop.actualDeparture)))
    .returning({ id: tripStop.id });
  const [row] = (await tx
    .update(trip)
    .set({ cancelledAt: null, cancelledBy: null, cancelReason: null, cancelNote: null })
    .where(eq(trip.id, id))
    .returning()) as TripRow[];
  await settleProgress(tx, row as TripRow);
  if (tonuStops.length) changed.push("stops");
  return tripUpdated(tx, actor, was, changed);
}

// Close a delivered trip; its stops and assignment are then fixed.
export async function completeTrip(tx: Tx, actor: SignedIn, id: string, now = new Date()) {
  const before = await lockTrip(tx, id);
  if (!before) return undefined;
  if (before.status === "completed") return findTrip(tx, id);
  if (before.status !== "delivered") throw tripState("A trip is completed once delivered");
  const was = await lockedTrip(tx, id);
  await tx.update(trip).set({ completedAt: now, completedBy: actor.principalId }).where(eq(trip.id, id));
  return tripUpdated(tx, actor, was, ["status", "completion"]);
}

export async function reopenTrip(tx: Tx, actor: SignedIn, id: string) {
  const before = await lockTrip(tx, id);
  if (!before) return undefined;
  if (before.completedAt === null) return findTrip(tx, id);
  await assertNotSettled(tx, { tripId: id }, "This trip can't be reopened");
  const was = await lockedTrip(tx, id);
  await tx.update(trip).set({ completedAt: null, completedBy: null }).where(eq(trip.id, id));
  return tripUpdated(tx, actor, was, ["status", "completion"]);
}

// A trip that was never dispatched has no history and may be deleted; one that
// another trip follows is kept. False when there is no such trip.
export async function deleteTrip(tx: Tx, actor: SignedIn, id: string): Promise<boolean> {
  // Its scale tickets lose their trip: locked before it, as a ticket's own
  // writes lock the ticket and then the trip.
  await lockFleet(tx);
  await tx
    .select({ id: scaleTicket.id })
    .from(scaleTicket)
    .where(eq(scaleTicket.tripId, id))
    .orderBy(asc(scaleTicket.id))
    .for("update");
  const before = await lockTrip(tx, id);
  if (!before) return false;
  if (before.dispatchedAt !== null)
    throw tripInUse("The trip was dispatched, so it has history; cancel it instead");
  // Its papers' links go with it, so none may back a live invoice.
  const evidenceHeld = await holdInvoiceEvidence(tx, await papersOfTrip(tx, id));
  try {
    await tx.delete(trip).where(eq(trip.id, id));
  } catch (err) {
    if (pgErrorOf(err).code === FOREIGN_KEY_VIOLATION) {
      throw tripInUse("Another trip follows this one; change that trip's previousTripId first");
    }
    throw err;
  }
  await evidenceHeld();
  tripEvent(tx, actor, "deleted", before, { tripNumber: before.tripNumber });
  return true;
}
