import type { SignedIn } from "../core/auth/principal.js";
import { inReach, reachOf } from "../core/auth/reach.js";
import { covers, hasScope, SCOPE } from "../core/auth/scopes.js";
import type { fleet } from "../db/schema/index.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import type { FleetWithSize } from "../fleets/store.js";
import { fields, internal, present } from "./present.js";
import { scopeMask } from "./scopeMask.js";

// Who may see and change fleets: whoever may see and change terminals. Both
// say how the company is organized. Which pay plan a fleet has needs pay:read.

type FleetRow = typeof fleet.$inferSelect;

export type FleetView = {
  id: string;
  name: string;
  notes: string | null;
  payPlanId: string | null;
  drivers: number;
  trucks: number;
  trailers: number;
  archived: boolean;
  archivedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

const BASE = fields<FleetView>()(
  "id",
  "name",
  "notes",
  "drivers",
  "trucks",
  "trailers",
  "archived",
  "archivedAt",
  "createdBy",
  "createdAt",
  "updatedAt",
);
const PAY = fields<FleetView>()("payPlanId");
const NOTHING = fields<FleetView>()();

const fleetFieldMask = (p: SignedIn) =>
  covers(p.scopes, SCOPE.terminalsRead) || covers(p.scopes, SCOPE.terminalsWrite)
    ? scopeMask(p.scopes, BASE, [{ scope: SCOPE.payRead, fields: PAY }])
    : NOTHING;

// Fleets have no :self form: a caller reaches all of them or none.
export const canReadFleet = (p: SignedIn) =>
  inReach(reachOf(p, SCOPE.terminalsRead), { driverProfileIds: [], truckId: null });

const viewOf = (row: FleetRow & Partial<FleetWithSize>): FleetView => ({
  id: row.id,
  name: row.name,
  notes: row.notes,
  payPlanId: row.payPlanId,
  drivers: row.drivers ?? 0,
  trucks: row.trucks ?? 0,
  trailers: row.trailers ?? 0,
  archived: row.archivedAt !== null,
  archivedAt: row.archivedAt?.toISOString() ?? null,
  createdBy: row.createdBy,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

export const presentFleet = (p: SignedIn, row: FleetWithSize) =>
  present(internal(viewOf(row)), fleetFieldMask(p));

registerEventVisibility("fleet", (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.terminalsRead));
registerChangeView<FleetRow>("fleet", { view: viewOf, mask: (p) => fleetFieldMask(p as SignedIn) });
