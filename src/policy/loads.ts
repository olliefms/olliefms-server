import type { SignedIn } from "../core/auth/principal.js";
import { inReach, reachOf } from "../core/auth/reach.js";
import { covers, hasScope, SCOPE } from "../core/auth/scopes.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import { LOAD_KIND, type LoadRecord } from "../loads/store.js";
import { formatInZone } from "../loads/time.js";
import { fields, internal, present } from "./present.js";
import { scopeMask } from "./scopeMask.js";

// Who may see and change loads, and what of a load is shown. loads:read sees
// the load with its customer's id and name and its planned stops; the revenue
// lines and their total need rates:read as well, and setting them needs
// rates:write. loads:read:self is reserved: until trips (R22) there is no load
// a driver or truck is on, so it reaches none.

export type StopView = {
  id: string;
  position: number;
  type: string;
  serviceType: string | null;
  facility: { id: string; name: string; city: string; state: string };
  timezone: string;
  appointmentStart: string;
  appointmentEnd: string | null;
  reference: string | null;
  notes: string | null;
};

export type RateItemView = { id: string; type: string; description: string | null; amount: number };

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
  specialInstructions: string | null;
  notes: string | null;
  tags: string[];
  stops: StopView[];
  rateItems: RateItemView[];
  rateTotal: number;
  bookedRateItems: RateItemView[];
  cancellation: { reason: string; note: string | null; cancelledAt: string; cancelledBy: string } | null;
  invoice: {
    invoiceNumber: string | null;
    invoicedOn: string;
    invoicedAt: string;
    invoicedBy: string;
  } | null;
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
  "specialInstructions",
  "notes",
  "tags",
  "stops",
  "cancellation",
  "invoice",
  "createdBy",
  "createdAt",
  "updatedAt",
);
const RATES = fields<LoadView>()("rateItems", "rateTotal", "bookedRateItems");
const NOTHING = fields<LoadView>()();

export const loadFieldMask = (p: SignedIn) =>
  covers(p.scopes, SCOPE.loadsRead) || covers(p.scopes, SCOPE.loadsWrite)
    ? scopeMask(p.scopes, BASE, [{ scope: SCOPE.ratesRead, fields: RATES }])
    : NOTHING;

export const loadReach = (p: SignedIn) => reachOf(p, SCOPE.loadsRead);
// No load belongs to anyone until trips do, so own reach matches none.
export const canReadLoad = (p: SignedIn) => inReach(loadReach(p), { driverProfileIds: [], truckId: null });

function viewOf(row: LoadRecord): LoadView {
  const lineView = (r: LoadRecord["rateItems"][number]) => ({
    id: r.id,
    type: r.type,
    description: r.description,
    amount: Number(r.amount),
  });
  const rateItems = row.rateItems.map(lineView);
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
    specialInstructions: row.specialInstructions,
    notes: row.notes,
    tags: row.tags,
    stops: row.stops.map((s) => ({
      id: s.id,
      position: s.position,
      type: s.type,
      serviceType: s.serviceType,
      facility: { id: s.facilityId, name: s.facilityName, city: s.facilityCity, state: s.facilityState },
      timezone: s.timezone,
      appointmentStart: formatInZone(s.appointmentStart, s.timezone),
      appointmentEnd: s.appointmentEnd ? formatInZone(s.appointmentEnd, s.timezone) : null,
      reference: s.reference,
      notes: s.notes,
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
    invoice:
      row.invoicedAt && row.invoicedOn && row.invoicedBy
        ? {
            invoiceNumber: row.invoiceNumber,
            invoicedOn: row.invoicedOn,
            invoicedAt: row.invoicedAt.toISOString(),
            invoicedBy: row.invoicedBy,
          }
        : null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const presentLoad = (p: SignedIn, row: LoadRecord) => present(internal(viewOf(row)), loadFieldMask(p));

// A load's events go to whoever may read loads. Their payloads carry old and
// new values (src/events/changes.ts) masked like the load, so revenue lines
// still need rates:read.
registerEventVisibility(LOAD_KIND, (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.loadsRead));
registerChangeView<LoadRecord>(LOAD_KIND, {
  view: viewOf,
  mask: (p) => loadFieldMask(p as SignedIn),
  names: { customerId: ["customer"] },
});
