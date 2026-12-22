import { CHECK_CALL_KIND, type CheckCallRecord } from "../checkCalls/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import { inReach, reachOf } from "../core/auth/reach.js";
import { covers, SCOPE } from "../core/auth/scopes.js";
import type { CheckCallStatus, DelayReason } from "../db/schema/index.js";
import { registerEventVisibility } from "../events/policy.js";
import { type HoursView, mayReadHours, presentHours } from "./hos.js";
import { fields, internal, type Public, present } from "./present.js";
import { ownersOfTrip } from "./trips.js";

// Who may record and read check calls. check-calls:write records one on any
// dispatched or moving trip, check-calls:write:self on the caller's own (as
// its driver, or a truck device's truck). check-calls:read reads every one,
// check-calls:read:self those of the caller's own trips. Whoever reaches a
// check call sees all of it.

export const checkCallReadReach = (p: SignedIn) => reachOf(p, SCOPE.checkCallsRead);
export const checkCallWriteReach = (p: SignedIn) => reachOf(p, SCOPE.checkCallsWrite);

export const canReadCheckCall = (p: SignedIn, row: CheckCallRecord) =>
  inReach(checkCallReadReach(p), ownersOfTrip(row.owners));

export type CheckCallView = {
  id: string;
  tripId: string;
  tripStopId: string | null;
  driverId: string | null;
  recordedAt: string;
  status: CheckCallStatus;
  delayReason: DelayReason | null;
  lat: number | null;
  lng: number | null;
  location: string | null;
  notes: string | null;
  eta: string | null;
  hours: Public<HoursView> | null;
  temperature: { unit: "F" | "C"; setpoint: number | null; return: number | null } | null;
  createdBy: string;
  onBehalfOf: string[] | null;
  createdAt: string;
};

const SHOWN = fields<CheckCallView>()(
  "id",
  "tripId",
  "tripStopId",
  "driverId",
  "recordedAt",
  "status",
  "delayReason",
  "lat",
  "lng",
  "location",
  "notes",
  "eta",
  "temperature",
  "createdBy",
  "onBehalfOf",
  "createdAt",
);
// With the hours told, for whoever may read that driver's hours.
const WITH_HOURS = fields<CheckCallView>()(...SHOWN, "hours");
const NOTHING = fields<CheckCallView>()();

const num = (v: string | null) => (v === null ? null : Number(v));

function viewOf(p: SignedIn, row: CheckCallRecord, own: readonly string[], wrote: boolean): CheckCallView {
  return {
    id: row.id,
    tripId: row.tripId,
    tripStopId: row.tripStopId,
    driverId: row.driverId,
    recordedAt: row.recordedAt.toISOString(),
    status: row.status,
    delayReason: row.delayReason,
    lat: row.lat,
    lng: row.lng,
    location: row.location,
    notes: row.notes,
    eta: row.eta?.toISOString() ?? null,
    hours: row.hours && presentHours(p, row.hours, own, wrote),
    temperature: row.temperatureUnit
      ? {
          unit: row.temperatureUnit,
          setpoint: num(row.setpointTemperature),
          return: num(row.returnTemperature),
        }
      : null,
    createdBy: row.createdBy,
    onBehalfOf: row.onBehalfOf,
    createdAt: row.createdAt.toISOString(),
  };
}

// A writer is answered with what it wrote, whether or not it may read check
// calls. own: the drivers the caller speaks for (src/hos/store.ts ownDriverIds).
export const presentCheckCall = (
  p: SignedIn,
  row: CheckCallRecord,
  own: readonly string[],
  wrote = false,
) => {
  const shown =
    wrote ||
    covers(p.scopes, SCOPE.checkCallsReadSelf) ||
    inReach(checkCallReadReach(p), ownersOfTrip(row.owners));
  const hours = wrote || (row.hours ? mayReadHours(p, row.hours.driverId, own) : readsHours(p));
  return present(internal(viewOf(p, row, own, wrote)), shown ? (hours ? WITH_HOURS : SHOWN) : NOTHING);
};
const readsHours = (p: SignedIn) => covers(p.scopes, SCOPE.hosReadSelf);

// A check call's events go to whoever reaches its trip's check calls; they
// name the trip's drivers and truck.
registerEventVisibility(CHECK_CALL_KIND, (p, e) => {
  if (p.kind === "anonymous") return false;
  const reach = checkCallReadReach(p);
  if (reach.kind !== "own") return reach.kind === "all";
  const owners = (e.payload as { owners?: { driverIds?: string[]; truckId?: string | null } } | null)?.owners;
  return inReach(reach, { driverProfileIds: owners?.driverIds ?? [], truckId: owners?.truckId ?? null });
});
