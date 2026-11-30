import { covers, isScope, SCOPE, type Scope } from "../core/auth/scopes.js";

// Role names are only inputs to the session and API-key resolver in this
// directory. Everything past principal resolution reads scopes.

export const ROLES = ["owner", "fleet_manager", "dispatcher", "driver"] as const;
export type Role = (typeof ROLES)[number];
export type Deny = { deny: string };

// Every scope a person can hold, :self forms included: enrolling a truck device
// needs the enroller to hold everything the device will.
const OWNER_SCOPES: readonly Scope[] = [
  SCOPE.systemAdmin,
  SCOPE.usersRead,
  SCOPE.usersWrite,
  SCOPE.meRead,
  SCOPE.meWrite,
  SCOPE.notificationsRead,
  SCOPE.notificationsWrite,
  SCOPE.devicesRead,
  SCOPE.devicesWrite,
  SCOPE.eventsRead,
  SCOPE.webhooksRead,
  SCOPE.webhooksWrite,
  SCOPE.loadsRead,
  SCOPE.loadsWrite,
  SCOPE.loadsDelete,
  SCOPE.loadsInvoice,
  SCOPE.loadsCancel,
  SCOPE.ratesRead,
  SCOPE.ratesWrite,
  SCOPE.customersRead,
  SCOPE.customersWrite,
  SCOPE.payRead,
  SCOPE.payWrite,
  SCOPE.revenueSettlementsRead,
  SCOPE.revenueSettlementsWrite,
  SCOPE.driverSettlementsRead,
  SCOPE.driverSettlementsWrite,
  SCOPE.driverSettlementsReadSelf,
  SCOPE.tripsRead,
  SCOPE.tripsReadSelf,
  SCOPE.tripsWrite,
  SCOPE.tripsDelete,
  SCOPE.stopsRead,
  SCOPE.stopsReadSelf,
  SCOPE.stopsWrite,
  SCOPE.stopsWriteSelf,
  SCOPE.checkCallsRead,
  SCOPE.checkCallsReadSelf,
  SCOPE.checkCallsWrite,
  SCOPE.checkCallsWriteSelf,
  SCOPE.driversRead,
  SCOPE.driversWrite,
  SCOPE.driversDelete,
  SCOPE.assetsRead,
  SCOPE.assetsWrite,
  SCOPE.assetsDelete,
  SCOPE.positionsRead,
  SCOPE.positionsWriteSelf,
  SCOPE.facilitiesRead,
  SCOPE.facilitiesWrite,
  SCOPE.facilitiesDelete,
  SCOPE.terminalsRead,
  SCOPE.terminalsWrite,
  SCOPE.blobsRead,
  SCOPE.blobsWrite,
  SCOPE.blobsDelete,
  SCOPE.blobsReadSelf,
  SCOPE.blobsWriteSelf,
  SCOPE.expensesRead,
  SCOPE.expensesWrite,
  SCOPE.expensesReview,
  SCOPE.expensesDelete,
  SCOPE.expensesReadSelf,
  SCOPE.expensesWriteSelf,
  SCOPE.maintenanceRead,
  SCOPE.maintenanceWrite,
  SCOPE.maintenanceDelete,
  SCOPE.complianceRead,
  SCOPE.complianceWrite,
  SCOPE.fuelRead,
  SCOPE.fuelWrite,
  SCOPE.fuelReadSelf,
  SCOPE.fuelWriteSelf,
  SCOPE.tollsRead,
  SCOPE.tollsWrite,
  SCOPE.tollsReadSelf,
  SCOPE.tollsWriteSelf,
  SCOPE.scaleTicketsRead,
  SCOPE.scaleTicketsWrite,
  SCOPE.scaleTicketsReadSelf,
  SCOPE.scaleTicketsWriteSelf,
];

const FLEET_MANAGER_SCOPES: readonly Scope[] = OWNER_SCOPES.filter((s) => s !== SCOPE.systemAdmin);

const DISPATCHER_SCOPES: readonly Scope[] = [
  SCOPE.meRead,
  SCOPE.meWrite,
  SCOPE.notificationsRead,
  SCOPE.notificationsWrite,
  SCOPE.devicesRead,
  SCOPE.eventsRead,
  SCOPE.loadsRead,
  SCOPE.loadsWrite,
  SCOPE.loadsInvoice,
  SCOPE.loadsCancel,
  SCOPE.ratesRead,
  SCOPE.ratesWrite,
  SCOPE.customersRead,
  SCOPE.customersWrite,
  SCOPE.tripsRead,
  SCOPE.tripsWrite,
  SCOPE.stopsRead,
  SCOPE.stopsWrite,
  SCOPE.checkCallsRead,
  SCOPE.checkCallsWrite,
  SCOPE.driversRead,
  SCOPE.driversWrite,
  SCOPE.assetsRead,
  SCOPE.assetsWrite,
  SCOPE.positionsRead,
  SCOPE.facilitiesRead,
  SCOPE.facilitiesWrite,
  SCOPE.terminalsRead,
  SCOPE.blobsRead,
  SCOPE.blobsWrite,
  SCOPE.expensesRead,
  SCOPE.expensesWrite,
  SCOPE.expensesReview,
  SCOPE.maintenanceRead,
  SCOPE.maintenanceWrite,
  SCOPE.complianceRead,
  SCOPE.fuelRead,
  SCOPE.fuelWrite,
  SCOPE.tollsRead,
  SCOPE.tollsWrite,
  SCOPE.scaleTicketsRead,
  SCOPE.scaleTicketsWrite,
];

const DRIVER_SCOPES: readonly Scope[] = [
  SCOPE.meRead,
  SCOPE.meWrite,
  SCOPE.notificationsRead,
  SCOPE.notificationsWrite,
  SCOPE.driverSettlementsReadSelf,
  SCOPE.tripsReadSelf,
  SCOPE.stopsReadSelf,
  SCOPE.stopsWriteSelf,
  SCOPE.checkCallsReadSelf,
  SCOPE.checkCallsWriteSelf,
  SCOPE.positionsWriteSelf,
  SCOPE.blobsReadSelf,
  SCOPE.blobsWriteSelf,
  SCOPE.expensesReadSelf,
  SCOPE.expensesWriteSelf,
  SCOPE.fuelReadSelf,
  SCOPE.fuelWriteSelf,
  SCOPE.tollsReadSelf,
  SCOPE.tollsWriteSelf,
  SCOPE.scaleTicketsReadSelf,
  SCOPE.scaleTicketsWriteSelf,
];

// A stored role name this build does not know grants nothing.
export function roleScopes(role: string): Scope[] {
  if (role === "owner") return [...OWNER_SCOPES];
  if (role === "fleet_manager") return [...FLEET_MANAGER_SCOPES];
  if (role === "dispatcher") return [...DISPATCHER_SCOPES];
  if (role === "driver") return [...DRIVER_SCOPES];
  return [];
}

// Everything a user may hold now: their role bundles plus extra scopes. Extras
// are stored strings. A wildcard or a name outside the catalog is dropped, never
// expanded.
export function entitledScopes(roles: readonly string[], extra: readonly string[]): Scope[] {
  return [...new Set([...roles.flatMap(roleScopes), ...extra.filter(isScope)])];
}

// The stored or requested names that the held scopes cover, once each. A name
// outside the catalog is dropped before it is compared.
export function coveredScopes(held: readonly Scope[], names: readonly string[]): Scope[] {
  return [...new Set(names.filter((name): name is Scope => isScope(name) && covers(held, name)))];
}

export function scopesEqual(a: readonly Scope[], b: readonly Scope[]): boolean {
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((s) => setB.has(s));
}

// The scopes a new session carries. A request is granted whole or not at all.
export function narrowScopes(
  entitled: readonly Scope[],
  requested: readonly Scope[] | undefined,
): Scope[] | Deny {
  if (requested === undefined) return [...entitled];
  if (requested.length === 0) return { deny: "empty_scopes" };
  if (requested.some((s) => !covers(entitled, s))) return { deny: "scope_not_held" };
  return [...new Set(requested)];
}
