import { eq } from "drizzle-orm";
import type { Tx } from "../../db/client.js";
import {
  device as deviceTable,
  type PrincipalStatus,
  principal as principalTable,
} from "../../db/schema/index.js";
import { UUID_RE } from "../../ids.js";
import type { OwnerGuard } from "./builtin.js";
import { lockBuiltinUser, revokeUserCredentials } from "./builtinAccount.js";
import { deleteDeviceCredentials } from "./devices.js";
import { BUILTIN_ISSUER, findPrincipal, type PrincipalRecord, setStatus } from "./directory.js";
import { fromWire } from "./prefix.js";
import { DEVICE_ISSUER } from "./provisioning.js";
import { endPushSubscriptions } from "./pushAccess.js";
import type { RevokedCounts } from "./revokeUser.js";
import { type Scope, scopeDef } from "./scopes.js";

// changed: the principal was relinked while this ran, so nothing was judged.
// device-revoked: enabling the principal of a revoked device, which stays revoked.
// service-client-disabled: enabling a service principal whose client is
// disabled or gone.
// user-disabled: enabling a built-in account's principal while its user is not
// active. The resource server judges an access token by the principal alone,
// so this would bring back the user's unexpired tokens; `user enable` enables
// both and signs the user out first.
export type StatusRefusal =
  | "not-found"
  | "changed"
  | "device-revoked"
  | "last-owner"
  | "service-client-disabled"
  | "user-disabled";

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
  // Built-in mode: the IdP holds the roles, so it can tell an owner apart and
  // keep the last active one. With an external issuer there is no such guard.
  owners: OwnerGuard | undefined;
  // Called with the locked row before anything is judged, for the audit record.
  locked?: (before: PrincipalRecord) => void;
  // The scope prefix, to read a built-in service principal's registered
  // scopes (OwnerGuard.serviceClient) for authorize. Without it, as for the
  // host CLI, they are not read.
  prefix?: string;
  // The caller's own rules, judged under the locks before anything is written.
  // It throws to refuse. The host CLI has none.
  // entitled: a built-in account's scopes, from its locked user row, or a
  // built-in service principal's client's scopes, in built-in mode; null for
  // any other principal, or with an external issuer.
  authorize?: (target: {
    principal: PrincipalRecord;
    owner: boolean;
    entitled: readonly Scope[] | null;
  }) => void;
};

export type StatusChange = {
  principal: PrincipalRecord;
  // For a built-in account, what signing it out removed; for a device, its
  // bearers. Null for any other principal.
  revoked: RevokedCounts | null;
};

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
  const { principalId, status, owners } = request;
  if (owners) await owners.lockOwners(tx);
  // Read first to learn which user to lock.
  const seen = await findPrincipal(tx, principalId);
  if (!seen) throw new StatusRefused("not-found");
  const userId = seen.issuer === BUILTIN_ISSUER && UUID_RE.test(seen.subject) ? seen.subject : null;
  const user = userId === null ? undefined : await lockBuiltinUser(tx, userId);
  const [row] = await tx
    .select()
    .from(principalTable)
    .where(eq(principalTable.id, principalId))
    .for("no key update");
  if (!row || row.issuer !== seen.issuer || row.subject !== seen.subject) throw new StatusRefused("changed");
  request.locked?.(row);
  // From the locked user row: active or not, a holder of the role is an owner.
  const standing =
    owners && user !== undefined
      ? await owners.standing(tx, user, row.status, status)
      : { owner: false, lastActiveOwner: false, entitled: null };
  const { owner } = standing;
  let { entitled } = standing;
  if (owners && user === undefined && row.issuer === BUILTIN_ISSUER && row.kind === "service") {
    const client = await owners.serviceClient(tx, row.subject);
    // No half-enabled service account: its client is enabled with it, by
    // `idp service-account enable`.
    if (status === "active" && !client?.enabled) throw new StatusRefused("service-client-disabled");
    // Disabled or not: re-enabling a privileged service account needs a
    // caller that covers it. A service-account-only scope, which no person
    // holds, is not asked of the caller.
    if (request.prefix !== undefined) {
      const prefix = request.prefix;
      entitled = (client?.scopes ?? []).flatMap((wire) => {
        const scope = fromWire(wire, prefix);
        return scope && !scopeDef(scope).serviceAccountsOnly ? [scope] : [];
      });
    }
  }
  request.authorize?.({ principal: row, owner, entitled });
  // After the caller's own rules, so a caller they refuse learns nothing. Built-in mode only: with an external issuer there is no built-in user.
  if (owners && user !== undefined && status === "active" && user.status !== "active") {
    throw new StatusRefused("user-disabled");
  }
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
  if (standing.lastActiveOwner) throw new StatusRefused("last-owner");
  const updated = row.status === status ? row : await setStatus(tx, row.id, status);
  if (!updated) throw new StatusRefused("not-found");
  if (!user) {
    // Its sign-ins are the external issuer's to end; its push subscriptions are ours.
    if (signOut) await endPushSubscriptions(tx, { principalId: row.id });
    return { principal: updated, revoked: null };
  }
  const revoked = signOut
    ? await revokeUserCredentials(tx, user.id, { consents: status === "disabled" })
    : { sessions: 0, refreshTokens: 0 };
  return { principal: updated, revoked };
}
