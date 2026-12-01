import { TRUCK_DEVICE_SCOPES } from "../core/auth/deviceScopes.js";
import type { DeviceWithStatus } from "../core/auth/devices.js";
import { toWire } from "../core/auth/prefix.js";
import type { SignedIn } from "../core/auth/principal.js";
import { covers, hasScope, SCOPE, type Scope } from "../core/auth/scopes.js";
import { forbidden, insufficientScope } from "../http/problems.js";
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
  enrolledBy: string;
  createdAt: string;
  secretRotatedAt: string | null;
  lastUnlockAt: string | null;
  revokedAt: string | null;
};

const SHOWN = fields<DeviceView>()(
  "id",
  "truckId",
  "name",
  "status",
  "scopes",
  "enrolledBy",
  "createdAt",
  "secretRotatedAt",
  "lastUnlockAt",
  "revokedAt",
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
    scopes: row.scopes.map((s) => toWire(s as Scope, prefix)),
    enrolledBy: row.enrolledBy,
    createdAt: row.createdAt.toISOString(),
    secretRotatedAt: row.secretRotatedAt?.toISOString() ?? null,
    lastUnlockAt: row.lastUnlockAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
  };
}

export const presentDevice = (p: SignedIn, row: DeviceWithStatus, prefix: string) =>
  present(internal(viewOf(row, prefix)), deviceFieldMask(p));

// Enrolling, rotating and revoking ask beyond the route's devices:write: a
// person or a service, never a device, whatever its scopes.
export function assertCanManageDevices(p: SignedIn): void {
  if (p.kind === "device") throw forbidden("A device credential cannot enrol, rotate or revoke a device");
}

// What a new device stores: the truck-device bundle exactly. The enroller must
// cover every scope of it, a plain scope covering its :self form; the refusal
// names the first one missing.
export function enrolmentScopes(p: SignedIn, prefix: string): readonly Scope[] {
  assertCanManageDevices(p);
  const missing = TRUCK_DEVICE_SCOPES.find((scope) => !covers(p.scopes, scope));
  if (missing) throw insufficientScope(missing, prefix);
  return TRUCK_DEVICE_SCOPES;
}
