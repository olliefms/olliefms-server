import type { Principal, SignedIn } from "../core/auth/principal.js";
import { covers, hasScope, SCOPE, type Scope } from "../core/auth/scopes.js";
import { forbidden, insufficientScope, unauthenticated } from "../http/problems.js";

// A device is not a person: it manages no account, whatever scopes it holds.
const NOT_FOR_DEVICES = "A device credential cannot manage user accounts";

// The scope, for every caller: a user acting on its own account included.
function canManageUserWith(p: Principal, scope: Scope): boolean {
  if (p.kind === "device" || p.kind === "anonymous") return false;
  return hasScope(p.scopes, scope);
}

export function canReadUser(p: Principal): boolean {
  return canManageUserWith(p, SCOPE.usersRead);
}

export function canWriteUser(p: Principal): boolean {
  return canManageUserWith(p, SCOPE.usersWrite);
}

// A person refused here lacks the scope: that is the only reason the check
// fails for one. prefix names it on the wire.
export function assertCanReadUser(
  p: Principal,
  prefix: string,
): asserts p is Exclude<SignedIn, { kind: "device" }> {
  if (p.kind === "anonymous") throw unauthenticated();
  if (p.kind === "device") throw forbidden(NOT_FOR_DEVICES);
  if (!canReadUser(p)) throw insufficientScope(SCOPE.usersRead, prefix);
}

export function assertCanWriteUser(
  p: Principal,
  prefix: string,
): asserts p is Exclude<SignedIn, { kind: "device" }> {
  if (p.kind === "anonymous") throw unauthenticated();
  if (p.kind === "device") throw forbidden(NOT_FOR_DEVICES);
  if (!canWriteUser(p)) throw insufficientScope(SCOPE.usersWrite, prefix);
}

// What changing a user's credentials asks beyond assertCanWriteUser, of every
// caller, the user itself included: an owner's also needs system:admin, and the
// caller must cover every scope the user holds (the dominance rule,
// src/policy/accounts.ts), so users:write alone does not reach an account that
// holds more. owner and entitled are read from the locked user row.
export function assertCanChangeUserCredentials(
  p: SignedIn,
  target: { userId: string; owner: boolean; entitled: readonly Scope[] },
  prefix: string,
): void {
  if (p.kind === "device") throw forbidden(NOT_FOR_DEVICES);
  if (target.owner && !hasScope(p.scopes, SCOPE.systemAdmin)) {
    throw insufficientScope(SCOPE.systemAdmin, prefix);
  }
  for (const scope of target.entitled) {
    if (!covers(p.scopes, scope)) throw insufficientScope(scope, prefix);
  }
}
