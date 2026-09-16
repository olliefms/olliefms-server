export const ROLES = ["owner", "fleet_manager", "dispatcher", "driver"] as const;
export type Role = (typeof ROLES)[number];
export type Scope = string;
export type Deny = { deny: string };

const DISPATCHER_SCOPES: Scope[] = [
  "loads:read",
  "loads:write",
  "loads:invoice",
  "loads:cancel",
  "trips:read",
  "trips:write",
  "stops:read",
  "stops:write",
  "check-calls:read",
  "check-calls:write",
  "drivers:read",
  "drivers:write",
  "assets:read",
  "assets:write",
  "positions:read",
  "devices:read",
  "devices:write",
  "facilities:read",
  "facilities:write",
  "terminals:read",
  "blobs:read",
  "blobs:write",
  "expenses:read",
  "expenses:write",
  "expenses:review",
  "maintenance:read",
  "maintenance:write",
  "compliance:read",
  "events:read",
  "notifications:*",
  "me:*",
];

const DRIVER_SCOPES: Scope[] = [
  "trips:read",
  "stops:write",
  "check-calls:read",
  "check-calls:write",
  "blobs:read",
  "blobs:write",
  "expenses:read",
  "expenses:write",
  "notifications:*",
  "me:*",
];

export function roleScopes(role: Role): Scope[] {
  if (role === "owner" || role === "fleet_manager") return ["*"];
  if (role === "dispatcher") return [...DISPATCHER_SCOPES];
  return [...DRIVER_SCOPES];
}

export function effectiveScopes(roles: Role[], extra: Scope[]): Scope[] {
  const all = [...new Set([...roles.flatMap(roleScopes), ...extra])];
  return all.includes("*") ? ["*"] : all;
}

export function hasScope(scopes: Scope[], required: Scope): boolean {
  if (scopes.includes("*") || scopes.includes(required)) return true;
  const [resource] = required.split(":");
  return scopes.includes(`${resource}:*`);
}

export function scopesEqual(a: Scope[], b: Scope[]): boolean {
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((s) => setB.has(s));
}

export function narrowRoles(have: Role[], requested: Role[] | undefined): Role[] | Deny {
  if (requested === undefined) return have;
  if (requested.length === 0) return { deny: "empty_roles" };
  if (requested.some((r) => !have.includes(r))) return { deny: "role_not_held" };
  return requested;
}
