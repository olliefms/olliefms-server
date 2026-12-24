import type { SignedIn } from "../core/auth/principal.js";
import { allScopes, covers, hasScope, SCOPE, type Scope, scopeDef } from "../core/auth/scopes.js";
import { cannotDisableSelf, forbidden, insufficientScope } from "../http/problems.js";
import { fields, internal, present } from "./present.js";

// Who may change a built-in account over the admin API (/v1/idp/users), and
// what of one is shown. The identity provider (src/idp) expands roles to
// scopes and asks with scope lists only; nothing here knows a role.
//
// Dominance: a change to an account needs the caller's scopes to cover every
// scope the account holds before the change and every scope it will hold after
// it (a new account: after only). So nobody grants what they do not hold, an
// owner's account (which holds system:admin) needs system:admin, and a token a
// client narrowed manages only what it carries. A plain scope covers its :self
// form. Changing who holds the owner role (ownerChange) needs system:admin by
// name, whatever else the rule would allow: that is owner transfer.

const NOT_FOR_DEVICES = "A device credential cannot manage user accounts";

export function assertCanChangeAccount(
  p: SignedIn,
  target: { before: readonly Scope[] | null; after: readonly Scope[]; ownerChange: boolean },
  prefix: string,
): void {
  if (p.kind === "device") throw forbidden(NOT_FOR_DEVICES);
  if (target.ownerChange && !hasScope(p.scopes, SCOPE.systemAdmin)) {
    throw insufficientScope(SCOPE.systemAdmin, prefix);
  }
  for (const scope of [...(target.before ?? []), ...target.after]) {
    if (!covers(p.scopes, scope)) throw insufficientScope(scope, prefix);
  }
}

// A service account over the admin API (/v1/idp/clients, system:admin): the
// caller must cover every scope the account has, or is to have, so a token a
// client narrowed cannot make or take over one wider than itself. A scope
// marked service-account-only, which no person holds, needs only the route's
// system:admin; an operator scope is asked of the caller like any other, so a
// tenant's owner cannot take over an operator's account. Applies to creating one and to every change of one (disable,
// enable, a new secret, delete). The first scope missing is named.
export function assertCanManageServiceAccount(p: SignedIn, scopes: readonly Scope[], prefix: string): void {
  if (p.kind === "device") throw forbidden("A device credential cannot manage service accounts");
  assertCoversAll(p, scopes, prefix);
}

// A first-party client over the admin API: it skips consent, so it gets
// whatever its users hold of its scopes without asking them. The caller must
// cover every scope it may ask for (scopes null: every scope a person can
// hold), as for a service account; system:admin alone no longer stands for
// the owner, since a service account or a narrowed token can hold it.
export function assertCanRegisterFirstParty(
  p: SignedIn,
  scopes: readonly Scope[] | null,
  prefix: string,
): void {
  if (p.kind === "device") throw forbidden("A device credential cannot manage OAuth clients");
  const asked =
    scopes ??
    allScopes().filter((scope) => {
      const def = scopeDef(scope);
      return !def.backlog && !def.retired && !def.heldByNone && !def.serviceAccountsOnly && !def.operatorOnly;
    });
  assertCoversAll(p, asked, prefix);
}

function assertCoversAll(p: SignedIn, scopes: readonly Scope[], prefix: string): void {
  for (const scope of scopes) {
    if (scopeDef(scope).serviceAccountsOnly) continue;
    if (!covers(p.scopes, scope)) throw insufficientScope(scope, prefix);
  }
}

// A caller cannot disable its own account.
export function assertNotSelf(p: SignedIn, targetPrincipalId: string | null): void {
  if (targetPrincipalId !== null && p.principalId === targetPrincipalId) throw cannotDisableSelf();
}

// A built-in account as the admin API shows it. Scope names are on the wire
// (prefixed). roles are the IdP's own names, which this module only carries.
export type AccountView = {
  id: string;
  principalId: string | null;
  username: string | null;
  displayName: string;
  email: string | null;
  emailVerified: boolean;
  roles: string[];
  extraScopes: string[];
  scopes: string[];
  status: "active" | "disabled";
  userStatus: string;
  principalStatus: string | null;
  createdAt: string;
  updatedAt: string;
  lastSeenAt: string | null;
  hasPassword?: boolean;
  passkeys?: number;
  sessions?: number;
  signIns?: number;
  companySignIn?: { linkedBy: "email" | "sign-in"; linkedAt: string; lastSignInAt: string } | null;
};

const SHOWN = fields<AccountView>()(
  "id",
  "principalId",
  "username",
  "displayName",
  "email",
  "emailVerified",
  "roles",
  "extraScopes",
  "scopes",
  "status",
  "userStatus",
  "principalStatus",
  "createdAt",
  "updatedAt",
  "lastSeenAt",
  "hasPassword",
  "passkeys",
  "sessions",
  "signIns",
  "companySignIn",
);
const NOTHING = fields<AccountView>()();

// users:write answers with the account it changed, so it sees the same fields.
export const accountFieldMask = (p: SignedIn) =>
  covers(p.scopes, SCOPE.usersRead) || covers(p.scopes, SCOPE.usersWrite) ? SHOWN : NOTHING;

export const presentAccount = (p: SignedIn, view: AccountView) =>
  present(internal(view), accountFieldMask(p));
