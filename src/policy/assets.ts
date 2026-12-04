import type { TrailerWithTruck, TruckWithCrew } from "../assets/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import { inReach, reachOf } from "../core/auth/reach.js";
import { covers, hasScope, SCOPE } from "../core/auth/scopes.js";
import type { TrailerOwnership, TrailerType } from "../db/schema/index.js";
import { registerEventVisibility } from "../events/policy.js";
import { fields, internal, present } from "./present.js";

// Who may see and change trucks and trailers, and what of one is shown. Every
// field is shown to a caller who may read assets; assets:write answers with
// the asset it changed, so it sees the same fields.

type AssetCommon = {
  id: string;
  unitNumber: string;
  terminalId: string | null;
  year: number | null;
  make: string | null;
  vin: string | null;
  plate: string | null;
  plateState: string | null;
  notes: string | null;
  outOfService: boolean;
  outOfServiceAt: string | null;
  outOfServiceReason: string | null;
  archived: boolean;
  archivedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

export type TruckView = AssetCommon & { model: string | null; driverIds: string[]; trailerIds: string[] };
export type TrailerView = AssetCommon & {
  type: TrailerType;
  lengthFeet: number | null;
  ownership: TrailerOwnership;
  ownerName: string | null;
  truckId: string | null;
};

const COMMON = [
  "id",
  "unitNumber",
  "terminalId",
  "year",
  "make",
  "vin",
  "plate",
  "plateState",
  "notes",
  "outOfService",
  "outOfServiceAt",
  "outOfServiceReason",
  "archived",
  "archivedAt",
  "createdBy",
  "createdAt",
  "updatedAt",
] as const;

const TRUCK_SHOWN = fields<TruckView>()(...COMMON, "model", "driverIds", "trailerIds");
const TRAILER_SHOWN = fields<TrailerView>()(
  ...COMMON,
  "type",
  "lengthFeet",
  "ownership",
  "ownerName",
  "truckId",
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
    year: row.year,
    make: row.make,
    vin: row.vin,
    plate: row.plate,
    plateState: row.plateState,
    notes: row.notes,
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

export const presentTruck = (p: SignedIn, row: TruckWithCrew) =>
  present(
    internal<TruckView>({
      ...commonOf(row),
      model: row.model,
      driverIds: row.driverIds,
      trailerIds: row.trailerIds,
    }),
    mayRead(p) ? TRUCK_SHOWN : fields<TruckView>()(),
  );

export const presentTrailer = (p: SignedIn, row: TrailerWithTruck) =>
  present(
    internal<TrailerView>({
      ...commonOf(row),
      type: row.type as TrailerType,
      lengthFeet: row.lengthFeet,
      ownership: row.ownership as TrailerOwnership,
      ownerName: row.ownerName,
      truckId: row.truckId,
    }),
    mayRead(p) ? TRAILER_SHOWN : fields<TrailerView>()(),
  );

// Truck and trailer events go to whoever may read assets.
const readsAssets = (p: Parameters<Parameters<typeof registerEventVisibility>[1]>[0]) =>
  p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.assetsRead);
registerEventVisibility("truck", readsAssets);
registerEventVisibility("trailer", readsAssets);
