import type { SignedIn } from "../core/auth/principal.js";
import type { RecordOwners } from "../core/auth/reach.js";
import { inReach, reachOf } from "../core/auth/reach.js";
import { covers, hasScope, SCOPE } from "../core/auth/scopes.js";
import { type MilesSource, milesSourceOf } from "../db/schema/index.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import { type FacilityIssue, facilityIssues } from "../facilities/hours.js";
import { LOAD_KIND, type LoadRecord } from "../loads/store.js";
import { formatInZone } from "../loads/time.js";
import type { ReviewedLoadSuggestion } from "../routing/legs.js";
import { type ArrivalGrace, graceOf } from "../trips/lateness.js";
import { fields, internal, present } from "./present.js";
import { scopeMask } from "./scopeMask.js";

// Who may see and change loads, and what of a load is shown. loads:read sees
// the load with its customer's id and name and its planned stops; the revenue
// lines and their total need rates:read as well, and setting them needs
// rates:write. loads:read:self reaches the loads with a stop on one of the
// caller's trips (not cancelled), and shows only what the driver needs: the
// load number and the special instructions (ADR 0001 section 10.2).

export type StopView = {
  id: string;
  position: number;
  type: string;
  serviceType: string | null;
  facility: { id: string; name: string; city: string; state: string };
  timezone: string;
  appointmentKind: string;
  appointmentStart: string | null;
  appointmentEnd: string | null;
  reference: string | null;
  label: string | null;
  notes: string | null;
  arrivalGraceMinutes: number | null;
  arrivalGrace: ArrivalGrace;
  facilityIssues: FacilityIssue[];
  trip: {
    id: string;
    tripNumber: string;
    actualArrival: string | null;
    actualDeparture: string | null;
  } | null;
};

export type RateItemView = {
  id: string;
  type: string;
  description: string | null;
  amount: number;
  billedOn?: { invoiceId: string; invoiceNumber: string } | null;
};

export type LoadView = {
  id: string;
  loadNumber: string;
  status: string;
  kind: string;
  customer: { id: string; name: string };
  customerRef: string | null;
  commodity: string | null;
  weightLbs: number | null;
  pieceCount: number | null;
  equipmentType: string | null;
  miles: number | null;
  milesSource: MilesSource | null;
  suggestedMiles: ReviewedLoadSuggestion | null;
  cargoValue: number | null;
  hazmat: boolean;
  specialInstructions: string | null;
  notes: string | null;
  arrivalGraceMinutes: number | null;
  tags: string[];
  deliveredAt: string | null;
  stops: StopView[];
  rateItems: RateItemView[];
  rateTotal: number;
  bookedRateItems: RateItemView[];
  cancellation: { reason: string; note: string | null; cancelledAt: string; cancelledBy: string } | null;
  invoice: { id: string; invoiceNumber: string; invoicedOn: string; dueOn: string; status: string } | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

const BASE = fields<LoadView>()(
  "id",
  "loadNumber",
  "status",
  "kind",
  "customer",
  "customerRef",
  "commodity",
  "weightLbs",
  "pieceCount",
  "equipmentType",
  "miles",
  "milesSource",
  "suggestedMiles",
  "cargoValue",
  "hazmat",
  "specialInstructions",
  "notes",
  "arrivalGraceMinutes",
  "tags",
  "deliveredAt",
  "stops",
  "cancellation",
  "invoice",
  "createdBy",
  "createdAt",
  "updatedAt",
);
const RATES = fields<LoadView>()("rateItems", "rateTotal", "bookedRateItems");
const DRIVER_FACING = fields<LoadView>()("id", "loadNumber", "hazmat", "specialInstructions");
const NOTHING = fields<LoadView>()();

// Whether the caller is shown the load itself, not just what a driver needs.
export const showsWholeLoad = (p: SignedIn) =>
  hasScope(p.scopes, SCOPE.loadsRead) || hasScope(p.scopes, SCOPE.loadsWrite);

export const loadFieldMask = (p: SignedIn) =>
  showsWholeLoad(p)
    ? scopeMask(p.scopes, BASE, [{ scope: SCOPE.ratesRead, fields: RATES }])
    : covers(p.scopes, SCOPE.loadsReadSelf)
      ? DRIVER_FACING
      : NOTHING;

export const loadReach = (p: SignedIn) => reachOf(p, SCOPE.loadsRead);
// owners: the drivers and truck of each trip, not cancelled, with a stop on the load.
export const canReadLoad = (p: SignedIn, owners: readonly RecordOwners[]) => {
  const reach = loadReach(p);
  return reach.kind === "all" || owners.some((o) => inReach(reach, o));
};

function viewOf(row: LoadRecord, suggested: ReviewedLoadSuggestion | null = null): LoadView {
  const lineView = (r: LoadRecord["bookedRateItems"][number]) => ({
    id: r.id,
    type: r.type,
    description: r.description,
    amount: Number(r.amount),
  });
  const billedView = (r: LoadRecord["rateItems"][number]) => ({ ...lineView(r), billedOn: r.billedOn });
  const rateItems = row.rateItems.map(billedView);
  const totalCents = row.rateItems.reduce((sum, r) => sum + Math.round(Number(r.amount) * 100), 0);
  return {
    id: row.id,
    loadNumber: row.loadNumber,
    status: row.status,
    kind: row.kind,
    customer: { id: row.customerId, name: row.customerName },
    customerRef: row.customerRef,
    commodity: row.commodity,
    weightLbs: row.weightLbs,
    pieceCount: row.pieceCount,
    equipmentType: row.equipmentType,
    miles: row.miles === null ? null : Number(row.miles),
    milesSource: milesSourceOf(row.miles, row.milesSource),
    suggestedMiles: suggested,
    cargoValue: row.cargoValue === null ? null : Number(row.cargoValue),
    hazmat: row.hazmat,
    specialInstructions: row.specialInstructions,
    notes: row.notes,
    arrivalGraceMinutes: row.arrivalGraceMinutes,
    tags: row.tags,
    deliveredAt: row.deliveredAt ? row.deliveredAt.toISOString() : null,
    stops: row.stops.map((s) => ({
      id: s.id,
      position: s.position,
      type: s.type,
      serviceType: s.serviceType,
      facility: { id: s.facilityId, name: s.facilityName, city: s.facilityCity, state: s.facilityState },
      timezone: s.timezone,
      appointmentKind: s.appointmentKind,
      appointmentStart: s.appointmentStart ? formatInZone(s.appointmentStart, s.timezone) : null,
      appointmentEnd: s.appointmentEnd ? formatInZone(s.appointmentEnd, s.timezone) : null,
      reference: s.reference,
      label: s.label,
      notes: s.notes,
      arrivalGraceMinutes: s.arrivalGraceMinutes,
      arrivalGrace: graceOf({
        stop: s.arrivalGraceMinutes,
        load: row.arrivalGraceMinutes,
        customer: row.customerGrace,
      }),
      facilityIssues:
        row.status === "cancelled" || s.trip?.actualArrival
          ? []
          : facilityIssues(s.site, {
              service: s.type,
              kind: s.appointmentKind,
              start: s.appointmentStart,
              end: s.appointmentEnd,
            }),
      trip: s.trip
        ? {
            id: s.trip.tripId,
            tripNumber: s.trip.tripNumber,
            actualArrival: s.trip.actualArrival ? formatInZone(s.trip.actualArrival, s.timezone) : null,
            actualDeparture: s.trip.actualDeparture ? formatInZone(s.trip.actualDeparture, s.timezone) : null,
          }
        : null,
    })),
    rateItems,
    rateTotal: totalCents / 100,
    bookedRateItems: row.bookedRateItems.map(lineView),
    cancellation:
      row.cancelledAt && row.cancelReason && row.cancelledBy
        ? {
            reason: row.cancelReason,
            note: row.cancelNote,
            cancelledAt: row.cancelledAt.toISOString(),
            cancelledBy: row.cancelledBy,
          }
        : null,
    invoice: row.invoice,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// suggested: the miles worked out by the routing service (src/routing/).
export const presentLoad = (p: SignedIn, row: LoadRecord, suggested: ReviewedLoadSuggestion | null = null) =>
  present(internal(viewOf(row, suggested)), loadFieldMask(p));

// A load's events go to whoever may read every load. Their payloads carry
// old and new values (src/events/changes.ts) masked like the load, so revenue
// lines still need rates:read.
registerEventVisibility(LOAD_KIND, (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.loadsRead));
registerChangeView<LoadRecord>(LOAD_KIND, {
  view: (row) => viewOf(row),
  mask: (p) => loadFieldMask(p as SignedIn),
  names: { customerId: ["customer"] },
});
