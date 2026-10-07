import type { Principal } from "../auth/principal.js";
import { hasScope } from "../auth/roles.js";
import { forbidden, unauthorized } from "../http/problems.js";

function canManageUserWith(p: Principal, userId: string, scope: string): boolean {
  if (p.kind === "device" || p.kind === "anonymous") return false;
  // A user session may manage its own account. An API key must hold the scope
  // even for that same user, so a narrowed key cannot revoke sessions or keys
  // or mint a sibling key.
  if (p.kind === "user" && p.userId === userId) return true;
  return hasScope(p.scopes, scope);
}

export function canReadUser(p: Principal, userId: string): boolean {
  return canManageUserWith(p, userId, "users:read");
}

export function canWriteUser(p: Principal, userId: string): boolean {
  return canManageUserWith(p, userId, "users:write");
}

export function assertCanReadUser(
  p: Principal,
  userId: string,
): asserts p is Exclude<Principal, { kind: "device" } | { kind: "anonymous" }> {
  if (p.kind === "device" || p.kind === "anonymous") throw unauthorized();
  if (!canReadUser(p, userId)) throw forbidden("Only managers may access another user's resources");
}

export function assertCanWriteUser(
  p: Principal,
  userId: string,
): asserts p is Exclude<Principal, { kind: "device" } | { kind: "anonymous" }> {
  if (p.kind === "device" || p.kind === "anonymous") throw unauthorized();
  if (!canWriteUser(p, userId)) throw forbidden("Only managers may access another user's resources");
}
