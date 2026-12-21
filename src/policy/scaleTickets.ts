import type { SQL } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import { inReach, reachFilter, reachOf } from "../core/auth/reach.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import type { Tx } from "../db/client.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import { ownTickets } from "../scaleTickets/reach.js";
import {
  type Own,
  SCALE_TICKET_KIND,
  type ScaleTicketDetail,
  type ScaleTicketRecord,
} from "../scaleTickets/store.js";
import { type AxleGroup, WEIGHT_NOTICE, type WeightVerdict } from "../scaleTickets/weights.js";
import { fields, internal, present } from "./present.js";
import type { FieldSet } from "./types.js";

// Who may see and enter scale tickets (SC8, SC14).
// - scale-tickets:read reads every ticket; scale-tickets:read:self a driver's
//   own (weighed by them, entered by a tablet while they were seated, or of a
//   trip of theirs), and a truck device's truck's.
// - scale-tickets:write enters, corrects and voids any; its :self form enters
//   the caller's own, and corrects or voids what it entered for a day after.
// - The weight declared on the loads needs the loads (loads:read, or :self on
//   the caller's own trip), and the permit ids compliance:read.

export const OWN_TICKET_WINDOW_MS = 24 * 60 * 60 * 1000;

const readReach = (p: SignedIn) => reachOf(p, SCOPE.scaleTicketsRead);
const writeReach = (p: SignedIn) => reachOf(p, SCOPE.scaleTicketsWrite);

const ownersOf = (row: ScaleTicketRecord) => ({
  driverProfileIds: [row.driverId, ...(row.onBehalfOf ?? []), ...row.crew],
  truckId: row.truckId,
});

export const canReadTicket = (p: SignedIn, row: ScaleTicketRecord) => inReach(readReach(p), ownersOf(row));

export const ticketListFilter = (db: Pick<Tx, "select">, p: SignedIn) =>
  reachFilter<SQL | "none" | undefined>(readReach(p), {
    all: () => undefined,
    nothing: () => "none",
    driver: (driverId) => ownTickets(db, { driverId }) ?? "none",
    truck: (truckId) => ownTickets(db, { truckId }) ?? "none",
  });

// Whose tickets the caller enters: null for any, undefined for none at all.
export function ownTicketWriter(p: SignedIn): Own | undefined {
  return reachFilter<Own | undefined>(writeReach(p), {
    all: () => null,
    nothing: () => undefined,
    driver: (driverId) => ({ driverId }),
    truck: (truckId) => ({ truckId }),
  });
}

// Whether a caller who reaches the ticket may correct or void it.
export const mayChangeTicket = (p: SignedIn, row: ScaleTicketRecord, now = new Date()) =>
  hasScope(p.scopes, SCOPE.scaleTicketsWrite) ||
  (inReach(writeReach(p), ownersOf(row)) &&
    row.createdBy === p.principalId &&
    now.getTime() - row.createdAt.getTime() <= OWN_TICKET_WINDOW_MS);

export type ScaleTicketView = {
  id: string;
  truckId: string;
  trailerIds: string[];
  driverId: string | null;
  tripId: string | null;
  weighedAt: string;
  loaded: boolean;
  scaleKind: string;
  scaleCompany: string | null;
  scaleNumber: string | null;
  ticketNumber: string | null;
  city: string | null;
  state: string | null;
  grossLbs: number;
  axleGroups: AxleGroup[];
  weights: WeightVerdict & { notice: string };
  reweighOfId: string | null;
  reweighedById: string | null;
  expenseId: string | null;
  notes: string | null;
  documentIds: string[];
  voided: { reason: string; at: string; by: string } | null;
  createdBy: string;
  onBehalfOf: string[] | null;
  createdAt: string;
  updatedAt: string;
};
export type ScaleTicketDetailView = ScaleTicketView & {
  cargo: { weightLbs: number; emptyTicketId: string; emptyGrossLbs: number; emptyWeighedAt: string } | null;
  declaredLbs: number | null;
  overweightPermitIds: string[];
};

const NAMES = [
  "id",
  "truckId",
  "trailerIds",
  "driverId",
  "tripId",
  "weighedAt",
  "loaded",
  "scaleKind",
  "scaleCompany",
  "scaleNumber",
  "ticketNumber",
  "city",
  "state",
  "grossLbs",
  "axleGroups",
  "weights",
  "reweighOfId",
  "reweighedById",
  "expenseId",
  "notes",
  "documentIds",
  "voided",
  "createdBy",
  "onBehalfOf",
  "createdAt",
  "updatedAt",
] as const;
const SHOWN = fields<ScaleTicketView>()(...NAMES);

function viewOf(row: ScaleTicketRecord): ScaleTicketView {
  return {
    id: row.id,
    truckId: row.truckId,
    trailerIds: row.trailerIds,
    driverId: row.driverId,
    tripId: row.tripId,
    weighedAt: row.weighedAt.toISOString(),
    loaded: row.loaded,
    scaleKind: row.scaleKind,
    scaleCompany: row.scaleCompany,
    scaleNumber: row.scaleNumber,
    ticketNumber: row.ticketNumber,
    city: row.city,
    state: row.state,
    grossLbs: row.grossLbs,
    axleGroups: row.axleGroups,
    weights: { ...row.weights, notice: WEIGHT_NOTICE },
    reweighOfId: row.reweighOfId,
    reweighedById: row.reweighedById,
    expenseId: row.expenseId,
    notes: row.notes,
    documentIds: row.documentIds,
    voided:
      row.voidedAt && row.voidedBy && row.voidReason
        ? { reason: row.voidReason, at: row.voidedAt.toISOString(), by: row.voidedBy }
        : null,
    createdBy: row.createdBy,
    onBehalfOf: row.onBehalfOf,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// Called only for a ticket the caller reads, or has just written.
export const presentTicket = (_p: SignedIn, row: ScaleTicketRecord) => present(internal(viewOf(row)), SHOWN);

export function presentTicketDetail(p: SignedIn, row: ScaleTicketDetail) {
  const mask: FieldSet<ScaleTicketDetailView> = fields<ScaleTicketDetailView>()(
    ...NAMES,
    "cargo",
    ...(seesDeclared(p, row) ? (["declaredLbs"] as const) : []),
    ...(hasScope(p.scopes, SCOPE.complianceRead) ? (["overweightPermitIds"] as const) : []),
  );
  return present(
    internal<ScaleTicketDetailView>({
      ...viewOf(row),
      cargo: row.cargo && { ...row.cargo, emptyWeighedAt: row.cargo.emptyWeighedAt.toISOString() },
      declaredLbs: row.declaredLbs,
      overweightPermitIds: row.permitIds,
    }),
    mask,
  );
}

// A load's weight shows to whoever reads the load: for a :self caller, one
// carried by a live trip of theirs.
function seesDeclared(p: SignedIn, row: ScaleTicketDetail) {
  const reach = reachOf(p, SCOPE.loadsRead);
  if (reach.kind !== "own") return reach.kind === "all";
  return !row.tripCancelled && inReach(reach, { driverProfileIds: row.crew, truckId: row.tripTruckId });
}

registerEventVisibility(
  SCALE_TICKET_KIND,
  (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.scaleTicketsRead),
);
registerChangeView<ScaleTicketRecord>(SCALE_TICKET_KIND, { view: viewOf, mask: () => SHOWN });
