import type { SignedIn } from "../core/auth/principal.js";
import { inReach, reachOf } from "../core/auth/reach.js";
import { covers, hasScope, SCOPE } from "../core/auth/scopes.js";
import type { TipAnswer, TipSource, TipTopic, TipVerdict } from "../db/schema/index.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import type { TipDoubt, TipStatus } from "../facilityTips/standing.js";
import { FACILITY_TIP_KIND, mayStillChange, personOf, type TipRecord } from "../facilityTips/store.js";
import type { TripRecord } from "../trips/store.js";
import { fields, internal, present } from "./present.js";
import { ownersOfTrip } from "./trips.js";
import type { FieldSet } from "./types.js";

// Who may see and leave tips about facilities.
// - Whoever reads a trip's stops reads the tips of the places it goes to
//   (stops:read, or stops:read:self on an own trip), but not who left them.
// - Whoever drives the trip leaves tips and votes on them under
//   stops:write:self; anyone else needs facilities:write, and is the office.
// - facilities:read reads every tip, hidden ones too, and who left it;
//   facilities:write corrects, checks, hides and restores any. The one who
//   left a tip rewords or withdraws it for a day.

// The caller as the trip's own driver, or its truck's tablet.
export const isCrew = (p: SignedIn, row: Pick<TripRecord, "driverId" | "coDriverId" | "truckId">) =>
  p.kind === "device"
    ? p.truckId === row.truckId
    : p.driverProfileId !== undefined && [row.driverId, row.coDriverId].includes(p.driverProfileId);

// Whether the caller may write to the trip's stops at all.
export const reachesStops = (p: SignedIn, row: TripRecord) =>
  inReach(reachOf(p, SCOPE.stopsWrite), ownersOfTrip(row));
export const isTipOffice = (p: SignedIn) => hasScope(p.scopes, SCOPE.facilitiesWrite);

export type TipView = {
  id: string;
  facilityId: string;
  topic: TipTopic;
  answer: TipAnswer | null;
  text: string | null;
  place: { lat: number; lng: number } | null;
  photoIds: string[];
  source: TipSource;
  mine: boolean;
  canChange: boolean;
  myVote: TipVerdict | null;
  status: TipStatus;
  doubts: TipDoubt[];
  confirmations: number;
  reports: number;
  lastConfirmedAt: string;
  checkedAt: string | null;
  createdAt: string;
  // The office's.
  facilityName: string;
  needsReview: boolean;
  tripId: string | null;
  driverId: string | null;
  createdBy: string;
  onBehalfOf: string[] | null;
  checkedBy: string | null;
  hidden: { reason: string; at: string; by: string } | null;
  votes: Array<{
    verdict: TipVerdict;
    note: string | null;
    at: string;
    counts: boolean;
    driverId: string | null;
    createdBy: string;
    onBehalfOf: string[] | null;
    tripId: string | null;
  }>;
  updatedAt: string;
};

const DRIVERS = fields<TipView>()(
  "id",
  "facilityId",
  "topic",
  "answer",
  "text",
  "place",
  "photoIds",
  "source",
  "mine",
  "canChange",
  "myVote",
  "status",
  "doubts",
  "confirmations",
  "reports",
  "lastConfirmedAt",
  "checkedAt",
  "createdAt",
);
const OFFICE: FieldSet<TipView> = new Set([
  ...DRIVERS,
  ...fields<TipView>()(
    "facilityName",
    "needsReview",
    "tripId",
    "driverId",
    "createdBy",
    "onBehalfOf",
    "checkedBy",
    "hidden",
    "votes",
    "updatedAt",
  ),
]);

// person: who the reader is (tellerOf); null for nobody in particular.
function viewOf(row: TipRecord, person: string | null): TipView {
  const last = new Map(row.votes.filter((v) => v.at >= row.basisAt).map((v) => [personOf(v), v]));
  return {
    id: row.id,
    facilityId: row.facilityId,
    topic: row.topic,
    answer: row.answer,
    text: row.text,
    place: row.lat !== null && row.lng !== null ? { lat: row.lat, lng: row.lng } : null,
    photoIds: row.photoIds,
    source: row.source,
    mine: person !== null && personOf(row) === person,
    canChange: person !== null && mayStillChange(row, person),
    myVote: (person !== null && last.get(person)?.verdict) || null,
    status: row.standing.status,
    doubts: row.standing.doubts,
    confirmations: row.standing.confirmations,
    reports: row.standing.reports,
    lastConfirmedAt: row.standing.lastConfirmedAt.toISOString(),
    checkedAt: row.checkedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    facilityName: row.facilityName,
    needsReview: row.needsReview,
    tripId: row.tripId,
    driverId: row.driverId,
    createdBy: row.createdBy,
    onBehalfOf: row.onBehalfOf,
    checkedBy: row.checkedBy,
    hidden:
      row.hiddenAt && row.hiddenBy && row.hiddenReason
        ? { reason: row.hiddenReason, at: row.hiddenAt.toISOString(), by: row.hiddenBy }
        : null,
    votes: row.votes.map((v) => ({
      verdict: v.verdict,
      note: v.note,
      at: v.at.toISOString(),
      counts: last.get(personOf(v)) === v,
      driverId: v.driverId,
      createdBy: v.createdBy,
      onBehalfOf: v.onBehalfOf,
      tripId: v.tripId,
    })),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// Called only for a tip the caller reaches: on a trip whose stops it reads,
// one it left, or with facilities:read.
export function presentTip(p: SignedIn, row: TipRecord, person: string) {
  const office = covers(p.scopes, SCOPE.facilitiesRead) || isTipOffice(p);
  const view = viewOf(row, person);
  if (office) view.canChange = isTipOffice(p) || view.canChange;
  return present(internal(view), office ? OFFICE : DRIVERS);
}

registerEventVisibility(
  FACILITY_TIP_KIND,
  (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.facilitiesRead),
);
registerChangeView<TipRecord>(FACILITY_TIP_KIND, { view: (row) => viewOf(row, null), mask: () => OFFICE });
