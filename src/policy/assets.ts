import type { DroppedFacility, TrailerWithTruck, TruckWithCrew } from "../assets/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import { inReach, reachOf } from "../core/auth/reach.js";
import { covers, hasScope, SCOPE } from "../core/auth/scopes.js";
import type { IftaCoverage, TrailerOwnership, TrailerType, TruckOwnership } from "../db/schema/index.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import type { LeasedTo } from "../leases/on.js";
import { fields, internal, present } from "./present.js";
import { scopeMask } from "./scopeMask.js";

// Who may see and change trucks and trailers, and what of one is shown. Every
// field is shown to a caller who may read assets; assets:write answers with
// the asset it changed, so it sees the same fields.

type AssetCommon = {
  id: string;
  unitNumber: string;
  terminalId: string | null;
  fleetId: string | null;
  year: number | null;
  make: string | null;
  vin: string | null;
  plate: string | null;
  plateState: string | null;
  notes: string | null;
  inspectionDueOn: string | null;
  registrationExpiresOn: string | null;
  outOfService: boolean;
  outOfServiceAt: string | null;
  outOfServiceReason: string | null;
  archived: boolean;
  archivedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

export type TruckView = AssetCommon & {
  model: string | null;
  ownership: TruckOwnership;
  ownerName: string | null;
  iftaCoverage: IftaCoverage;
  axles: number | null;
  registeredWeightLbs: number | null;
  sleeperBerth: boolean | null;
  leasedTo: LeasedTo | null;
  driverIds: string[];
  trailerIds: string[];
};
export type TrailerView = AssetCommon & {
  type: TrailerType;
  lengthFeet: number | null;
  ownership: TrailerOwnership;
  ownerName: string | null;
  addedBy: string | null;
  needsReview: boolean;
  truckId: string | null;
  droppedAt: string | null;
  droppedFacilityId: string | null;
  droppedFacility: DroppedFacility | null;
};

const COMMON = [
  "id",
  "unitNumber",
  "terminalId",
  "fleetId",
  "year",
  "make",
  "vin",
  "plate",
  "plateState",
  "notes",
  "inspectionDueOn",
  "registrationExpiresOn",
  "outOfService",
  "outOfServiceAt",
  "outOfServiceReason",
  "archived",
  "archivedAt",
  "createdBy",
  "createdAt",
  "updatedAt",
] as const;

const TRUCK_SHOWN = fields<TruckView>()(
  ...COMMON,
  "model",
  "ownership",
  "ownerName",
  "iftaCoverage",
  "axles",
  "registeredWeightLbs",
  "sleeperBerth",
  "leasedTo",
  "driverIds",
  "trailerIds",
);
const TRAILER_SHOWN = fields<TrailerView>()(
  ...COMMON,
  "type",
  "lengthFeet",
  "ownership",
  "ownerName",
  "addedBy",
  "needsReview",
  "truckId",
  "droppedAt",
  "droppedFacilityId",
);

const mayRead = (p: SignedIn) => covers(p.scopes, SCOPE.assetsRead) || covers(p.scopes, SCOPE.assetsWrite);

// assets:read has no :self form: a caller reaches every asset or none. A truck
// device sees its own truck through GET /v1/me.
export const assetReach = (p: SignedIn) => reachOf(p, SCOPE.assetsRead);
export const canReadAsset = (p: SignedIn) => inReach(assetReach(p), { driverProfileIds: [], truckId: null });

function commonOf(row: TruckWithCrew | TrailerWithTruck): AssetCommon {
  return {
    id: row.id,
    unitNumber: row.unitNumber,
    terminalId: row.terminalId,
    fleetId: row.fleetId,
    year: row.year,
    make: row.make,
    vin: row.vin,
    plate: row.plate,
    plateState: row.plateState,
    notes: row.notes,
    inspectionDueOn: row.inspectionDueOn,
    registrationExpiresOn: row.registrationExpiresOn,
    outOfService: row.outOfServiceAt !== null,
    outOfServiceAt: row.outOfServiceAt?.toISOString() ?? null,
    outOfServiceReason: row.outOfServiceReason,
    archived: row.archivedAt !== null,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const truckViewOf = (row: TruckWithCrew): TruckView => ({
  ...commonOf(row),
  model: row.model,
  ownership: row.ownership as TruckOwnership,
  ownerName: row.ownerName,
  iftaCoverage: row.iftaCoverage as IftaCoverage,
  axles: row.axles,
  registeredWeightLbs: row.registeredWeightLbs,
  sleeperBerth: row.sleeperBerth,
  leasedTo: row.leasedTo ?? null,
  driverIds: row.driverIds,
  trailerIds: row.trailerIds,
});

const trailerViewOf = (row: TrailerWithTruck): TrailerView => ({
  ...commonOf(row),
  type: row.type as TrailerType,
  lengthFeet: row.lengthFeet,
  ownership: row.ownership as TrailerOwnership,
  ownerName: row.ownerName,
  addedBy: row.addedBy,
  needsReview: row.needsReview,
  truckId: row.truckId,
  droppedAt: row.droppedAt?.toISOString() ?? null,
  droppedFacilityId: row.droppedFacilityId,
  droppedFacility: row.droppedFacility,
});

const truckMask = (p: SignedIn) => (mayRead(p) ? TRUCK_SHOWN : fields<TruckView>()());
const trailerMask = (p: SignedIn) =>
  mayRead(p)
    ? scopeMask(p.scopes, TRAILER_SHOWN, [
        { scope: SCOPE.facilitiesRead, fields: fields<TrailerView>()("droppedFacility") },
      ])
    : fields<TrailerView>()();

export const presentTruck = (p: SignedIn, row: TruckWithCrew) =>
  present(internal(truckViewOf(row)), truckMask(p));

export const presentTrailer = (p: SignedIn, row: TrailerWithTruck) =>
  present(internal(trailerViewOf(row)), trailerMask(p));

// Truck and trailer events go to whoever may read assets, with old and new
// values (src/events/changes.ts).
const readsAssets = (p: Parameters<Parameters<typeof registerEventVisibility>[1]>[0]) =>
  p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.assetsRead);
registerEventVisibility("truck", readsAssets);
registerEventVisibility("trailer", readsAssets);
registerChangeView<TruckWithCrew>("truck", { view: truckViewOf, mask: (p) => truckMask(p as SignedIn) });
registerChangeView<TrailerWithTruck>("trailer", {
  view: trailerViewOf,
  mask: (p) => trailerMask(p as SignedIn),
});
