import { type TabletFeature, TRUCK_DEVICE_SCOPES } from "../core/auth/deviceScopes.js";
import type { DeviceHealth, DeviceWithStatus } from "../core/auth/devices.js";
import { toWire } from "../core/auth/prefix.js";
import type { SignedIn } from "../core/auth/principal.js";
import { covers, hasScope, SCOPE } from "../core/auth/scopes.js";
import { forbidden, insufficientScope, tabletFeatureOff } from "../http/problems.js";
import { fields, internal, present } from "./present.js";

// Who may manage truck devices, what a device is enrolled with, and what of
// one is shown. Neither the secret nor any hash is ever a field here.

export type DeviceStatus = "active" | "disabled" | "revoked";

export type DeviceView = {
  id: string;
  truckId: string;
  name: string;
  status: DeviceStatus;
  scopes: string[];
  ownSettings: boolean;
  enrolledBy: string;
  createdAt: string;
  secretRotatedAt: string | null;
  lastUnlockAt: string | null;
  revokedAt: string | null;
  lastSeenAt: string | null;
  health: (Omit<DeviceHealth, "reportedAt"> & { reportedAt: string }) | null;
};

const SHOWN = fields<DeviceView>()(
  "id",
  "truckId",
  "name",
  "status",
  "scopes",
  "ownSettings",
  "enrolledBy",
  "createdAt",
  "secretRotatedAt",
  "lastUnlockAt",
  "revokedAt",
  "lastSeenAt",
  "health",
);
const NOTHING = fields<DeviceView>()();

// devices:write answers with the device it changed, so it sees the same fields.
export const deviceFieldMask = (p: SignedIn) =>
  hasScope(p.scopes, SCOPE.devicesRead) || hasScope(p.scopes, SCOPE.devicesWrite) ? SHOWN : NOTHING;

export const deviceStatus = (row: DeviceWithStatus): DeviceStatus =>
  row.revokedAt !== null ? "revoked" : row.principalStatus;

function viewOf(row: DeviceWithStatus, prefix: string): DeviceView {
  return {
    id: row.id,
    truckId: row.truckId,
    name: row.name,
    status: deviceStatus(row),
    scopes: row.scopes.map((s) => toWire(s, prefix)),
    ownSettings: Object.keys(row.ownSettings).length > 0,
    enrolledBy: row.enrolledBy,
    createdAt: row.createdAt.toISOString(),
    secretRotatedAt: row.secretRotatedAt?.toISOString() ?? null,
    lastUnlockAt: row.lastUnlockAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
    health: row.health && { ...row.health, reportedAt: row.health.reportedAt.toISOString() },
  };
}

export const presentDevice = (p: SignedIn, row: DeviceWithStatus, prefix: string) =>
  present(internal(viewOf(row, prefix)), deviceFieldMask(p));

// Everything under devices:write asks beyond the scope: a person or a
// service, never a device, whatever its scopes.
export function assertCanManageDevices(p: SignedIn): void {
  if (p.kind === "device") throw forbidden("A device credential cannot manage devices");
}

// Whoever pairs a tablet, or gives tablets a feature, must cover everything a
// truck device may ever hold (a plain scope covers its :self form), whatever is
// chosen now: the choices can change later. The refusal names the first scope
// missing.
export function assertCoversTruckDevice(p: SignedIn, prefix: string): void {
  assertCanManageDevices(p);
  const missing = TRUCK_DEVICE_SCOPES.find((scope) => !covers(p.scopes, scope));
  if (missing) throw insufficientScope(missing, prefix);
}

// For a route with no scope of its own to follow the company's choice: a
// truck's tablet is refused while the feature is off. Anyone else passes.
export function assertTabletFeature(p: SignedIn, feature: TabletFeature): void {
  if (p.kind === "device" && !p.tablet[feature]) throw tabletFeatureOff([feature]);
}
