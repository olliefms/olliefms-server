import type { SignedIn } from "../core/auth/principal.js";
import { inReach, type RecordOwners, reachOf } from "../core/auth/reach.js";
import { covers, hasScope, SCOPE } from "../core/auth/scopes.js";
import {
  type FacilityHours,
  type MilesSource,
  milesSourceOf,
  PAY_RATE_FIELDS,
  type PayMethod,
  type PayRateField,
  type RateItemType,
  SERVICE_STOP_KINDS,
} from "../db/schema/index.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import type { FacilityIssue } from "../facilities/hours.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { formatInZone } from "../loads/time.js";
import { NO_PAY_RATES, type PayRates, payRatesOf } from "../pay/rates.js";
import type { ReviewedSuggestion } from "../routing/legs.js";
import type { TripOrigin } from "../trips/origin.js";
import type { PlanChange, ToConfirm } from "../trips/planChanges.js";
import type { DriverStanding } from "../trips/plans.js";
import { closedAtEta, stopIssues } from "../trips/site.js";
import { TRIP_KIND, type TripDriver, type TripRecord, type TripStopRecord } from "../trips/store.js";
import { canReadFacility, type FacilityAddress } from "./facilities.js";
import { fields, internal, present } from "./present.js";
import { scopeMask } from "./scopeMask.js";
import type { FieldSet } from "./types.js";

// Who may see trips, and what of a trip is shown. trips:read reaches every
// trip, trips:read:self the trips the caller drives (or, for a truck device,
// its truck's). Everyone reached sees the trip, its equipment and its driver
// notes; the office notes and the suggested miles, which nobody has agreed to
// yet, need trips:read itself, and the pay rates and the
// pay worked out from them need pay:read. The stops show with stops:read, or
// stops:read:self on the caller's own trip. A load's stop on a trip shows the
// load's number and special instructions, and its reference while the trip
// carries it; the load stop's own record, its notes included, needs loads:read
// (ADR 0001 section 10.2). With the stops comes what it takes to serve them: of
// each facility its address, coordinates, instructions for drivers and the
// contacts marked for them, never its notes or other contacts, which need
// facilities:read (docs/design/driver-stop-details.md).

export type TripStopView = {
  id: string;
  position: number;
  type: string;
  // What the driver sees the stop called: its label, else the load stop's, else the facility's name.
  name: string;
  label: string | null;
  facility: {
    id: string;
    name: string;
    city: string;
    state: string;
    address: FacilityAddress;
    lat: number | null;
    lng: number | null;
    driverInstructions: string | null;
    contacts: Array<{ name: string | null; role: string | null; phone: string }>;
  };
  timezone: string;
  appointmentKind: string | null;
  serviceType: string | null;
  reference: string | null;
  appointmentStart: string | null;
  appointmentEnd: string | null;
  unscheduled: boolean;
  load: { id: string; loadNumber: string; specialInstructions: string | null; hazmat: boolean } | null;
  loadStop: { id: string; reference: string | null; label: string | null; notes: string | null } | null;
  notes: string | null;
  eta: string | null;
  actualArrival: string | null;
  actualDeparture: string | null;
  skipped: boolean;
  arrivalSource: "manual" | "geofence" | null;
  departureSource: "manual" | "geofence" | null;
  geofencePaused: boolean;
  lateMinutes: number | null;
  runningLateMinutes: number | null;
  etaOpensAt: string | null;
  facilityHours: FacilityHours | null;
  appointmentRequired: boolean | null;
  facilityIssues: FacilityIssue[];
  dwellMinutes: number | null;
};

type RateSource = "trip_driver" | "trip" | typeof DRIVER_KIND | "plan" | "terminal" | null;
type Rate<V> = { value: V | null; source: RateSource };
export type PercentLoadView = {
  loadId: string;
  loadNumber: string;
  // Where the revenue comes from: the load's live invoice, or its own lines.
  source: "invoice" | "load";
  // This trip's share of the load: 1 alone, else by loaded miles.
  share: number | null;
};
// The revenue behind percent pay, this trip's share of each load's: shown
// with rates:read only, as the load's revenue lines are.
export type LoadRevenueView = PercentLoadView & {
  revenue: number;
  fuelSurcharge: number;
  accessorial: number;
};
export type DriverPayView = {
  driverId: string;
  // Paid under now, or when the trip was sent. Null: by their terminal.
  payPlan: { id: string; name: string } | null;
  method: PayMethod;
  // Per diem beside a lower rate: the percent of the rates below that the miles,
  // revenue, hours or flat amount pay. Null: all of them.
  wagePercent: number | null;
  rates: { [K in PayRateField]: Rate<PayRates[K]> };
  loaded: { miles: number | null; amount: number | null };
  deadhead: { miles: number | null; amount: number | null };
  extraStops: { count: number; amount: number | null };
  detention: { minutes: number | null; amount: number | null };
  tonu: { amount: number | null };
  percent: { loads: PercentLoadView[]; amount: number | null };
  hourly: { hours: number | null; hoursFrom: "entered" | "trip_times" | null; amount: number | null };
  flat: { amount: number | null };
  total: number | null;
};

// Which percent rate pays each kind of revenue line (ST3). Lumper is never
// shared: the driver's outlay for it comes back through expenses.
const PERCENT_GROUP: Record<RateItemType, "revenue" | "fuelSurcharge" | "accessorial" | null> = {
  linehaul: "revenue",
  stop_off: "revenue",
  tonu: "revenue",
  fuel_surcharge: "fuelSurcharge",
  detention: "accessorial",
  layover: "accessorial",
  accessorial: "accessorial",
  other: "accessorial",
  lumper: null,
};

// Where a chained trip starts. The trip before is given here, to open or to
// name, only to a caller who may read it (previousTripId alone opens nothing);
// where it left the truck is shown to whoever drives on from there. The
// facility's id only to a caller who has it from elsewhere: the stops of the
// trip before or of this one, or the facilities themselves.
export type TripOriginView = {
  tripId: string | null;
  tripNumber: string | null;
  facility: { id: string | null; name: string; city: string; state: string };
  timezone: string;
  departedAt: string | null;
};

// What a trip's crew was told and who has still to say they know it
// (docs/design/trip-changes.md).
export type ToConfirmView = {
  what: ToConfirm;
  since: string;
  changes: PlanChange[];
};
export type ConfirmationView = {
  driver: { id: string; name: string };
  onTrip: boolean;
  waiting: ToConfirmView | null;
  confirmed: { version: number; at: string; via: string } | null;
};
export const toConfirmView = (n: NonNullable<DriverStanding["news"]>): ToConfirmView => ({
  what: n.what,
  since: n.since.toISOString(),
  changes: n.changes,
});
// Those on the trip, and one taken off it while they have not said they know.
const confirmationsView = (standings: DriverStanding[]): ConfirmationView[] =>
  standings
    .filter((s) => s.onTrip || s.news)
    .map((s) => ({
      driver: s.driver,
      onTrip: s.onTrip,
      waiting: s.news && toConfirmView(s.news),
      confirmed: s.confirmed && { ...s.confirmed, at: s.confirmed.at.toISOString() },
    }));

export type TripView = {
  id: string;
  tripNumber: string;
  status: string;
  truck: { id: string; unitNumber: string } | null;
  drivers: Array<{ id: string; name: string }>;
  trailers: Array<{ id: string; unitNumber: string }>;
  trailersFollowTruck: boolean;
  previousTripId: string | null;
  origin: TripOriginView | null;
  loadedMiles: number | null;
  deadheadMiles: number | null;
  loadedMilesSource: MilesSource | null;
  deadheadMilesSource: MilesSource | null;
  suggestedMiles: ReviewedSuggestion | null;
  notes: string | null;
  internalNotes: string | null;
  payRates: PayRates;
  driverRates: Array<{ driverId: string; payRates: PayRates }>;
  pay: DriverPayView[];
  loadRevenue: LoadRevenueView[];
  stops: TripStopView[];
  unscheduledStops: number;
  dispatch: { dispatchedAt: string; dispatchedBy: string } | null;
  startedAt: string | null;
  deliveredAt: string | null;
  completion: { completedAt: string; completedBy: string } | null;
  cancellation: { reason: string; note: string | null; cancelledAt: string; cancelledBy: string } | null;
  planVersion: number | null;
  confirmations: ConfirmationView[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

const BASE = fields<TripView>()(
  "id",
  "tripNumber",
  "status",
  "truck",
  "drivers",
  "trailers",
  "trailersFollowTruck",
  "previousTripId",
  "loadedMiles",
  "deadheadMiles",
  "loadedMilesSource",
  "deadheadMilesSource",
  "notes",
  "dispatch",
  "startedAt",
  "deliveredAt",
  "unscheduledStops",
  "completion",
  "cancellation",
  "planVersion",
  "createdBy",
  "createdAt",
  "updatedAt",
);
const OFFICE = fields<TripView>()("internalNotes", "suggestedMiles", "confirmations");
const PAY = fields<TripView>()("payRates", "driverRates", "pay");
const REVENUE = fields<TripView>()("loadRevenue");

export const ownersOfTrip = (row: Pick<TripRecord, "driverId" | "coDriverId" | "truckId">): RecordOwners => ({
  driverProfileIds: [row.driverId, row.coDriverId],
  truckId: row.truckId,
});

export const tripReach = (p: SignedIn) => reachOf(p, SCOPE.tripsRead);
export const canReadTrip = (p: SignedIn, row: Pick<TripRecord, "driverId" | "coDriverId" | "truckId">) =>
  inReach(tripReach(p), ownersOfTrip(row));

// Whether the trip shows the caller its stops: when their stop reach takes it in.
const showsStops = (p: SignedIn, row: Pick<TripRecord, "driverId" | "coDriverId" | "truckId">) =>
  hasScope(p.scopes, SCOPE.stopsWrite) || inReach(reachOf(p, SCOPE.stopsRead), ownersOfTrip(row));

// The fields shown of this trip.
export function tripFieldMask(p: SignedIn, row: TripRecord, stopsOnly = false): FieldSet<TripView> {
  const stopsShown = showsStops(p, row);
  if (stopsOnly) return new Set(stopsShown ? (["stops"] as const) : []);
  const reached = covers(p.scopes, SCOPE.tripsReadSelf) || covers(p.scopes, SCOPE.tripsWrite);
  if (!reached) return new Set();
  const mask = new Set<keyof TripView & string>(
    scopeMask(p.scopes, BASE, [
      { scope: SCOPE.tripsRead, fields: OFFICE },
      { scope: SCOPE.payRead, fields: PAY },
      { scope: SCOPE.ratesRead, fields: REVENUE },
    ]),
  );
  if (stopsShown) mask.add("stops").add("origin");
  // What changed names the stops.
  else mask.delete("confirmations");
  return mask;
}

// Whether every trip the caller may list shows it its stops: what a list may
// be filtered by.
export function showsListedStops(p: SignedIn): boolean {
  if (hasScope(p.scopes, SCOPE.stopsWrite)) return true;
  const stops = reachOf(p, SCOPE.stopsRead).kind;
  return stops === "all" || (stops === "own" && tripReach(p).kind === "own");
}

const minutesBetween = (from: Date | null, to: Date | null) =>
  from && to ? Math.round((to.getTime() - from.getTime()) / 60_000) : null;

// Money rounded to the cent; null when a rate it needs is not set.
const money = (quantity: number | null, rate: number | null) =>
  quantity === null
    ? null
    : quantity === 0
      ? 0
      : rate === null
        ? null
        : Math.round(quantity * rate * 100) / 100;

// Each driver is paid at their own rates, each rate resolved as the one set
// for them on this trip, else the trip's, else the driver's, else their pay plan's
// (their terminal's, while the company has no plans). Extra stops are service
// stops (pickups, deliveries, relays, empty moves) beyond the first two;
// detention is the time at each stop beyond the free dwell time.
export function payOf(row: TripRecord, d: TripDriver): DriverPayView {
  const ownRates = payRatesOf(d.tripRates ?? NO_PAY_RATES);
  const tripRates = payRatesOf(row);
  const driverRates = payRatesOf(d.rates);
  const baseRates = d.baseRates ? payRatesOf(d.baseRates) : null;
  // Once dispatched, the driver's and their plan's rates are the ones copied
  // onto the trip then; only rates set on the trip itself override them.
  const snapshot = d.snapshot ? payRatesOf(d.snapshot.rates) : null;
  const rates = {} as Record<PayRateField, Rate<number | PayMethod>>;
  for (const field of PAY_RATE_FIELDS) {
    rates[field] =
      ownRates[field] !== null
        ? { value: ownRates[field], source: "trip_driver" }
        : tripRates[field] !== null
          ? { value: tripRates[field], source: "trip" }
          : snapshot && d.snapshot
            ? {
                value: snapshot[field],
                source: snapshot[field] === null ? null : ((d.snapshot.sources[field] ?? null) as RateSource),
              }
            : driverRates[field] !== null
              ? { value: driverRates[field], source: DRIVER_KIND }
              : baseRates && baseRates[field] !== null
                ? { value: baseRates[field], source: d.payPlan ? "plan" : "terminal" }
                : { value: null, source: null };
  }
  const r = rates as DriverPayView["rates"];
  const method: PayMethod = r.payMethod.value ?? "per_mile";
  const byMile = method === "per_mile";
  // Extra stops, detention and TONU pay go with per-mile and flat pay; percent
  // pay shares accessorial revenue instead, and hourly pay pays all the time
  // (TONU still pays under it).
  const extras = method === "per_mile" || method === "flat";
  const cancelled = row.cancelledAt !== null;
  const isTonu = cancelled && row.cancelReason === "tonu";
  const live = row.stops.filter((s) => s.skippedAt === null);
  const serviceStops = live.filter((s) => SERVICE_STOP_KINDS.includes(s.type));
  // A cancelled trip served no stops beyond the ones it waited at.
  const extra = cancelled ? 0 : Math.max(0, serviceStops.length - 2);
  const free = r.freeDwellMinutes.value;
  // Detention is paid at service stops only (not fuel, maintenance and the
  // like), and its clock starts at the appointment for a truck that came early.
  // A truck later than its appointment (the window's end) by more than the
  // late grace earns none at that stop; with no grace set, a late stop's
  // detention can't be told, so the total waits for the rate.
  const grace = r.lateGraceMinutes.value;
  let unknown = false;
  const dwells = serviceStops
    .map((s) => {
      const late = minutesBetween(s.plannedEnd ?? s.plannedStart, s.actualArrival);
      if (late !== null && late > 0 && s.actualDeparture) {
        if (grace === null) unknown = true;
        else if (late > grace) return 0;
      }
      const from =
        s.actualArrival && s.plannedStart && s.plannedStart > s.actualArrival
          ? s.plannedStart
          : s.actualArrival;
      return minutesBetween(from, s.actualDeparture);
    })
    .filter((m): m is number => m !== null)
    .map((m) => Math.max(0, m));
  const detentionMinutes =
    extras && (unknown || (free === null && dwells.length))
      ? null
      : dwells.reduce((sum, m) => sum + Math.max(0, m - (free ?? 0)), 0);
  const { wagePercent } = d;
  const part = <T extends { amount: number | null }>(x: T): T =>
    wagePercent === null || x.amount === null
      ? x
      : { ...x, amount: Math.round(x.amount * wagePercent) / 100 };
  const loadedMiles = row.loadedMiles === null ? null : Number(row.loadedMiles);
  const deadheadMiles = row.deadheadMiles === null ? null : Number(row.deadheadMiles);
  const detentionRate = r.detentionRatePerHour.value;
  // Loaded miles are paid only on a trip that ran: a cancelled one moved no freight.
  const loaded = part({
    miles: loadedMiles,
    amount: cancelled || !byMile ? 0 : money(loadedMiles, r.loadedRatePerMile.value),
  });
  const deadhead = part({
    miles: deadheadMiles,
    amount: byMile ? money(deadheadMiles, r.deadheadRatePerMile.value) : 0,
  });
  const extraStops = { count: extra, amount: extras ? money(extra, r.extraStopFee.value) : 0 };
  const detention = {
    minutes: detentionMinutes,
    amount: extras ? money(detentionMinutes === null ? null : detentionMinutes / 60, detentionRate) : 0,
  };
  const tonu = { amount: isTonu && method !== "percent" ? r.tonuPay.value : 0 };
  const percent = part(
    method === "percent"
      ? percentPay(row, r)
      : { loads: [] as PercentLoadView[], amount: 0 as number | null },
  );
  const hourly = part(hourlyPay(row, d, r, method === "hourly", cancelled));
  const flat = part({ amount: method === "flat" && !cancelled ? r.flatPerTrip.value : 0 });
  const parts = [
    loaded.amount,
    deadhead.amount,
    extraStops.amount,
    detention.amount,
    tonu.amount,
    percent.amount,
    hourly.amount,
    flat.amount,
  ];
  const total = parts.some((a) => a === null)
    ? null
    : Math.round(parts.reduce((sum: number, a) => sum + (a as number), 0) * 100) / 100;
  return {
    driverId: d.id,
    payPlan: d.payPlan,
    method,
    wagePercent,
    rates: r,
    loaded,
    deadhead,
    extraStops,
    detention,
    tonu,
    percent,
    hourly,
    flat,
    total,
  };
}

// Each load's revenue by group and this trip's share of it (ST3). A live
// trip shares its loads by loaded miles among the live trips carrying them,
// never their TONU lines; a trip cancelled as a TONU takes its loads' TONU
// lines wholly; any other cancelled trip shares nothing.
function loadShares(row: TripRecord) {
  const cancelled = row.cancelledAt !== null;
  const isTonu = row.cancelReason === "tonu";
  const miles = row.loadedMiles === null ? null : Number(row.loadedMiles);
  return (row.loads ?? []).map((l) => {
    let share: number | null;
    if (cancelled) share = isTonu ? 1 : 0;
    else {
      const others = l.carriers.filter((c) => c.tripId !== row.id);
      if (!others.length) share = 1;
      else {
        const all = [miles, ...others.map((c) => c.loadedMiles)];
        const sum = all.reduce<number | null>((a, m) => (a === null || m === null ? null : a + m), 0);
        share = sum === null || sum === 0 || miles === null ? null : miles / sum;
      }
    }
    const sums = { revenue: 0, fuelSurcharge: 0, accessorial: 0 };
    for (const [type, value] of Object.entries(l.byType) as Array<[RateItemType, number]>) {
      if (cancelled ? type !== "tonu" : type === "tonu") continue;
      const group = PERCENT_GROUP[type];
      if (group) sums[group] += value;
    }
    return { load: l, share, sums };
  });
}

const cents = (n: number) => Math.round(n * 100) / 100;

export function loadRevenueOf(row: TripRecord): LoadRevenueView[] {
  return loadShares(row).map(({ load: l, share, sums }) => ({
    loadId: l.loadId,
    loadNumber: l.loadNumber,
    source: l.source,
    share: share === null ? null : Math.round(share * 10_000) / 10_000,
    revenue: cents(share === null ? sums.revenue : sums.revenue * share),
    fuelSurcharge: cents(share === null ? sums.fuelSurcharge : sums.fuelSurcharge * share),
    accessorial: cents(share === null ? sums.accessorial : sums.accessorial * share),
  }));
}

// Percent pay (ST3): each load's revenue by group times this trip's share of
// the load, at the group's percentage.
function percentPay(row: TripRecord, r: DriverPayView["rates"]): DriverPayView["percent"] {
  const pct = {
    revenue: r.revenuePercent.value,
    fuelSurcharge: r.fuelSurchargePercent.value,
    accessorial: r.accessorialPercent.value,
  };
  let amount: number | null = 0;
  const loads = loadShares(row).map(({ load: l, share, sums }) => {
    for (const group of ["revenue", "fuelSurcharge", "accessorial"] as const) {
      if (amount === null || sums[group] === 0 || share === 0) continue;
      const rate = pct[group];
      amount = share === null || rate === null ? null : amount + (sums[group] * share * rate) / 100;
    }
    return {
      loadId: l.loadId,
      loadNumber: l.loadNumber,
      source: l.source,
      share: share === null ? null : Math.round(share * 10_000) / 10_000,
    };
  });
  return { loads, amount: amount === null ? null : Math.round(amount * 100) / 100 };
}

// Hourly pay (ST4): the hours entered for the driver, else the trip's own
// times from the first arrival to the last departure.
function hourlyPay(
  row: TripRecord,
  d: TripDriver,
  r: DriverPayView["rates"],
  applies: boolean,
  cancelled: boolean,
): DriverPayView["hourly"] {
  let hours: number | null = d.paidHours;
  let hoursFrom: DriverPayView["hourly"]["hoursFrom"] = hours === null ? null : "entered";
  if (hours === null) {
    const live = row.stops.filter((s) => s.skippedAt === null);
    const first = live.find((s) => s.actualArrival)?.actualArrival ?? null;
    const last = [...live].reverse().find((s) => s.actualDeparture)?.actualDeparture ?? null;
    const minutes = minutesBetween(first, last);
    if (minutes !== null && minutes >= 0) {
      hours = Math.round((minutes / 60) * 100) / 100;
      hoursFrom = "trip_times";
    }
  }
  // A cancelled trip with no hours worked pays none (a TONU still pays tonuPay).
  if (cancelled && hours === null) return { hours, hoursFrom, amount: 0 };
  return { hours, hoursFrom, amount: applies ? money(hours, r.hourlyRate.value) : 0 };
}

// carried: the trip still has the load's stop to serve, or served it. The
// reference releases the freight, so without loads:read it goes with the stop
// when that is skipped or the trip cancelled, and another may carry it.
function stopView(s: TripStopRecord, office: boolean, carried: boolean): TripStopView {
  const at = (d: Date | null) => (d ? formatInZone(d, s.zone) : null);
  // Late: minutes after the window's end (or the set time) the truck arrived.
  const due = s.plannedEnd ?? s.plannedStart;
  const late = minutesBetween(due, s.actualArrival);
  // Running late: not there yet, and the ETA is past the window's end (or the
  // set time). Worked out on every read; nothing stores it.
  const etaLate = s.actualArrival || s.skippedAt ? null : minutesBetween(due, s.eta);
  const runningLate = etaLate !== null && etaLate > 0 ? etaLate : null;
  const opens = closedAtEta(s);
  return {
    id: s.id,
    position: s.position,
    type: s.type,
    name: s.label ?? s.loadStop?.label ?? s.place.name,
    label: s.label,
    facility: {
      ...s.place,
      address: s.directions.address,
      lat: s.directions.at?.lat ?? null,
      lng: s.directions.at?.lng ?? null,
      driverInstructions: s.directions.driverInstructions,
      contacts: s.directions.contacts.flatMap((c) =>
        c.forDrivers && c.phone ? [{ name: c.name ?? null, role: c.role ?? null, phone: c.phone }] : [],
      ),
    },
    timezone: s.zone,
    appointmentKind: s.appointmentKind,
    serviceType: s.serviceType,
    reference: office || carried ? (s.loadStop?.reference ?? null) : null,
    appointmentStart: at(s.plannedStart),
    unscheduled: s.unscheduled,
    appointmentEnd: at(s.plannedEnd),
    load: s.loadStop
      ? {
          id: s.loadStop.loadId,
          loadNumber: s.loadStop.loadNumber,
          specialInstructions: s.loadStop.specialInstructions,
          hazmat: s.loadStop.hazmat,
        }
      : null,
    loadStop:
      s.loadStop && s.loadStopId && office
        ? {
            id: s.loadStopId,
            reference: s.loadStop.reference,
            label: s.loadStop.label,
            notes: s.loadStop.notes,
          }
        : null,
    notes: s.notes,
    eta: at(s.eta),
    actualArrival: at(s.actualArrival),
    actualDeparture: at(s.actualDeparture),
    skipped: s.skippedAt !== null,
    arrivalSource: s.arrivalSource,
    departureSource: s.departureSource,
    geofencePaused: s.geofencePaused,
    lateMinutes: late === null ? null : Math.max(0, late),
    runningLateMinutes: runningLate,
    etaOpensAt: opens === null ? null : at(new Date(opens)),
    facilityHours: s.site.hours,
    appointmentRequired: s.site.appointmentRequired,
    facilityIssues: stopIssues(s),
    dwellMinutes: minutesBetween(s.actualArrival, s.actualDeparture),
  };
}

const originView = (p: SignedIn, row: TripRecord, o: TripOrigin): TripOriginView => {
  const known = canReadTrip(p, o.owners);
  const placeKnown =
    (known && showsStops(p, o.owners)) ||
    canReadFacility(p) ||
    row.stops.some((s) => s.place.id === o.place.id);
  return {
    tripId: known ? o.tripId : null,
    tripNumber: known ? o.tripNumber : null,
    facility: { ...o.place, id: placeKnown ? o.place.id : null },
    timezone: o.zone,
    departedAt: o.departedAt ? formatInZone(o.departedAt, o.zone) : null,
  };
};

function viewOf(
  row: TripRecord,
  office: boolean,
  suggested: ReviewedSuggestion | null = null,
  origin: TripOriginView | null = null,
  standings: DriverStanding[] = [],
): TripView {
  return {
    id: row.id,
    tripNumber: row.tripNumber,
    status: row.status,
    truck: row.truck,
    drivers: row.drivers.map((d) => ({ id: d.id, name: d.name })),
    trailers: row.trailers,
    trailersFollowTruck: row.trailersFollowTruck,
    previousTripId: row.previousTripId,
    origin,
    loadedMiles: row.loadedMiles === null ? null : Number(row.loadedMiles),
    deadheadMiles: row.deadheadMiles === null ? null : Number(row.deadheadMiles),
    loadedMilesSource: milesSourceOf(row.loadedMiles, row.loadedMilesSource),
    deadheadMilesSource: milesSourceOf(row.deadheadMiles, row.deadheadMilesSource),
    suggestedMiles: suggested,
    notes: row.notes,
    internalNotes: row.internalNotes,
    payRates: payRatesOf(row),
    driverRates: row.drivers.map((d) => ({
      driverId: d.id,
      payRates: payRatesOf(d.tripRates ?? NO_PAY_RATES),
    })),
    pay: row.drivers.map((d) => payOf(row, d)),
    loadRevenue: loadRevenueOf(row),
    stops: row.stops.map((s) => stopView(s, office, row.cancelledAt === null && s.skippedAt === null)),
    unscheduledStops: row.stops.filter((s) => s.unscheduled && s.skippedAt === null).length,
    dispatch:
      row.dispatchedAt && row.dispatchedBy
        ? { dispatchedAt: row.dispatchedAt.toISOString(), dispatchedBy: row.dispatchedBy }
        : null,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    deliveredAt: row.deliveredAt ? row.deliveredAt.toISOString() : null,
    completion:
      row.completedAt && row.completedBy
        ? { completedAt: row.completedAt.toISOString(), completedBy: row.completedBy }
        : null,
    cancellation:
      row.cancelledAt && row.cancelReason && row.cancelledBy
        ? {
            reason: row.cancelReason,
            note: row.cancelNote,
            cancelledAt: row.cancelledAt.toISOString(),
            cancelledBy: row.cancelledBy,
          }
        : null,
    planVersion: standings[0]?.version ?? null,
    confirmations: confirmationsView(standings),
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// stopsOnly: just the stops, for GET /v1/trips/{id}/stops.
// suggested: the miles worked out by the routing service (src/routing/).
// standings: how its drivers stand with its changes (src/trips/plans.ts).
// origin: where the trip before ended (originsOf, src/trips/origin.ts); every
// answer that is a whole trip gives it.
export const presentTrip = (
  p: SignedIn,
  row: TripRecord,
  opts: {
    stopsOnly?: boolean;
    suggested?: ReviewedSuggestion | null;
    origin?: TripOrigin | undefined;
    standings?: DriverStanding[] | undefined;
  } = {},
) =>
  present(
    internal(
      viewOf(
        row,
        hasScope(p.scopes, SCOPE.loadsRead),
        opts.suggested,
        opts.origin && originView(p, row, opts.origin),
        opts.standings,
      ),
    ),
    tripFieldMask(p, row, opts.stopsOnly),
  );

// A trip's events go to whoever reaches the trip: they name its drivers and
// truck after the write (payload.owners). Old and new values
// (src/events/changes.ts) are masked like the trip for that reader, judged on
// those owners. Stops are viewed without what is their facility's or load
// stop's, which shows on those records' own events.
registerEventVisibility(TRIP_KIND, (p, e) => {
  if (p.kind === "anonymous") return false;
  const reach = tripReach(p);
  if (reach.kind !== "own") return reach.kind === "all";
  const owners = (e.payload as { owners?: { driverIds?: string[]; truckId?: string | null } } | null)?.owners;
  return inReach(reach, { driverProfileIds: owners?.driverIds ?? [], truckId: owners?.truckId ?? null });
});
const ownersInPayload = (payload: Record<string, unknown>) => {
  const owners = (payload as { owners?: { driverIds?: string[]; truckId?: string | null } }).owners;
  const [driverId = null, coDriverId = null] = owners?.driverIds ?? [];
  return { driverId, coDriverId, truckId: owners?.truckId ?? null } as TripRecord;
};
registerChangeView<TripRecord>(TRIP_KIND, {
  // What is the facility's or the load stop's is not the trip's to change: it
  // shows in their own events, and a facility's hours can be long.
  view: (row) => {
    const view = viewOf(row, false);
    return {
      ...view,
      stops: view.stops.map(
        ({ facilityHours: _, reference: _r, serviceType: _s, appointmentKind: _k, facility: f, ...s }) => ({
          ...s,
          facility: { id: f.id, name: f.name, city: f.city, state: f.state },
        }),
      ),
    };
  },
  mask: (p, payload) => tripFieldMask(p as SignedIn, ownersInPayload(payload)),
  names: {
    truckId: ["truck"],
    driverId: ["drivers"],
    coDriverId: ["drivers"],
    trailerIds: ["trailers"],
    paidHours: ["pay"],
  },
});
