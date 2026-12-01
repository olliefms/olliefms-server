import type { Principal, SignedIn } from "../auth/principal.js";
import { hasScope, SCOPE, type Scope } from "../core/auth/scopes.js";
import { insufficientScope, unauthenticated } from "../http/problems.js";

// A user session on its own account. An API key never is, even for its own user.
const isOwnSession = (p: Principal, userId: string) => p.kind === "user" && p.userId === userId;

function canManageUserWith(p: Principal, userId: string, scope: Scope): boolean {
  if (p.kind === "device" || p.kind === "anonymous") return false;
  // A user session may manage its own account. An API key must hold the scope
  // even for that same user, so a narrowed key cannot revoke sessions or keys
  // or mint a sibling key.
  if (isOwnSession(p, userId)) return true;
  return hasScope(p.scopes, scope);
}

export function canReadUser(p: Principal, userId: string): boolean {
  return canManageUserWith(p, userId, SCOPE.usersRead);
}

export function canWriteUser(p: Principal, userId: string): boolean {
  return canManageUserWith(p, userId, SCOPE.usersWrite);
}

// A signed-in caller refused here lacks the scope: that is the only reason the
// check fails for one. prefix names it on the wire.
export function assertCanReadUser(
  p: Principal,
  userId: string,
  prefix: string,
): asserts p is Exclude<Principal, { kind: "device" } | { kind: "anonymous" }> {
  if (p.kind === "device" || p.kind === "anonymous") throw unauthenticated();
  if (!canReadUser(p, userId)) throw insufficientScope(SCOPE.usersRead, prefix);
}

export function assertCanWriteUser(
  p: Principal,
  userId: string,
  prefix: string,
): asserts p is Exclude<Principal, { kind: "device" } | { kind: "anonymous" }> {
  if (p.kind === "device" || p.kind === "anonymous") throw unauthenticated();
  if (!canWriteUser(p, userId)) throw insufficientScope(SCOPE.usersWrite, prefix);
}

// What changing a user's credentials asks beyond assertCanWriteUser: users:write
// manages users other than the owner, so an owner's also needs system:admin,
// except from the owner's own session. owner says the target holds the owner
// role, as read from the database.
export function assertCanChangeUserCredentials(
  p: SignedIn,
  target: { userId: string; owner: boolean },
  prefix: string,
): void {
  if (!target.owner || isOwnSession(p, target.userId)) return;
  if (!hasScope(p.scopes, SCOPE.systemAdmin)) throw insufficientScope(SCOPE.systemAdmin, prefix);
}
