import { eq } from "drizzle-orm";
import { deleteDeviceCredentials } from "../core/auth/devices.js";
import { BUILTIN_ISSUER, findPrincipal, type PrincipalRecord, setStatus } from "../core/auth/directory.js";
import { DEVICE_ISSUER } from "../core/auth/provisioning.js";
import type { Tx } from "../db/client.js";
import {
  device as deviceTable,
  type PrincipalStatus,
  principal as principalTable,
  user as userTable,
} from "../db/schema/index.js";
import { UUID_RE } from "../ids.js";
import { holdsOwnerRole, lockOwners, removesLastActiveOwner } from "./ownerProtection.js";
import { type RevokedCounts, revokeUserCredentials } from "./revokeUser.js";

// changed: the principal was relinked while this ran, so nothing was judged.
// device-revoked: enabling the principal of a revoked device, which stays revoked.
export type StatusRefusal = "not-found" | "changed" | "device-revoked" | "last-owner";

export class StatusRefused extends Error {
  constructor(readonly refusal: StatusRefusal) {
    super(`principal status change refused: ${refusal}`);
  }
}

export const isDevicePrincipal = (row: PrincipalRecord) =>
  row.kind === "device" || row.issuer === DEVICE_ISSUER;

export type StatusRequest = {
  principalId: string;
  status: PrincipalStatus;
  // Built-in mode: roles are held here, so an owner can be told apart and the
  // last active one is kept. With an external issuer there is no such guard.
  builtinMode: boolean;
  // Called with the locked row before anything is judged, for the audit record.
  locked?: (before: PrincipalRecord) => void;
  // The caller's own rules, judged under the locks before anything is written.
  // It throws to refuse. The host CLI has none.
  authorize?: (target: { principal: PrincipalRecord; owner: boolean }) => void;
};

export type StatusChange = {
  principal: PrincipalRecord;
  // For a built-in account, what signing it out removed; for a device, its
  // bearers. Null for any other principal.
  revoked: RevokedCounts | null;
};

async function lockAccount(tx: Tx, userId: string) {
  const [row] = await tx
    .select({ id: userTable.id, roles: userTable.roles, status: userTable.status })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .for("no key update");
  return row;
}

// Disables or enables a principal, for the admin API and the CLI. The caller's
// transaction must be read committed, and rolls back when this throws.
//
// Locks, in the order every writer takes them: the owner lock (built-in mode),
// the user row, the principal row, then a device's row.
//
// A built-in account is signed out when it is disabled, and again when it is
// enabled from disabled, which removes what a request in flight committed in
// between. The user's own status is not written. A device's bearers are
// deleted on the same two occasions, so one from before a disable never works
// again; the device unlocks with its secret. A revoked device's principal is
// not enabled.
export async function setPrincipalStatus(tx: Tx, request: StatusRequest): Promise<StatusChange> {
  const { principalId, status, builtinMode } = request;
  if (builtinMode) await lockOwners(tx);
  // Read first to learn which user to lock.
  const seen = await findPrincipal(tx, principalId);
  if (!seen) throw new StatusRefused("not-found");
  const userId = seen.issuer === BUILTIN_ISSUER && UUID_RE.test(seen.subject) ? seen.subject : null;
  const user = userId === null ? undefined : await lockAccount(tx, userId);
  const [row] = await tx
    .select()
    .from(principalTable)
    .where(eq(principalTable.id, principalId))
    .for("no key update");
  if (!row || row.issuer !== seen.issuer || row.subject !== seen.subject) throw new StatusRefused("changed");
  request.locked?.(row);
  // From the locked user row: active or not, a holder of the role is an owner.
  const owner = builtinMode && user !== undefined && holdsOwnerRole(user.roles);
  request.authorize?.({ principal: row, owner });
  const signOut = status === "disabled" || row.status === "disabled";
  if (isDevicePrincipal(row)) {
    const [device] = await tx
      .select({ revokedAt: deviceTable.revokedAt })
      .from(deviceTable)
      .where(eq(deviceTable.id, row.id))
      .for("no key update");
    if (status === "active" && (!device || device.revokedAt !== null))
      throw new StatusRefused("device-revoked");
    const updated = row.status === status ? row : await setStatus(tx, row.id, status);
    if (!updated) throw new StatusRefused("not-found");
    const deviceCredentials = signOut ? await deleteDeviceCredentials(tx, row.id) : 0;
    return { principal: updated, revoked: { deviceCredentials } };
  }
  if (user && owner && status === "disabled") {
    const active = user.status === "active" && row.status === "active";
    const before = { roles: user.roles, status: active ? "active" : "disabled" };
    if (await removesLastActiveOwner(tx, user.id, before, { roles: user.roles, status })) {
      throw new StatusRefused("last-owner");
    }
  }
  const updated = row.status === status ? row : await setStatus(tx, row.id, status);
  if (!updated) throw new StatusRefused("not-found");
  if (!user) return { principal: updated, revoked: null };
  const revoked = signOut ? await revokeUserCredentials(tx, user.id) : { sessions: 0 };
  return { principal: updated, revoked };
}
