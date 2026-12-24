import { isScope, moduleScopeEntries, SCOPE, type Scope, scopeDef } from "../core/auth/public.js";

// Role names live only in this directory: they expand to an account's
// entitlement (entitledScopes), which the authorization server grants from.
// Everything past principal resolution reads scopes.

export const ROLES = ["owner", "fleet_manager", "dispatcher", "billing", "safety", "driver"] as const;
export type Role = (typeof ROLES)[number];

// Every scope a person can hold, :self forms included: enrolling a truck device
// needs the enroller to hold everything the device will.
const OWNER_SCOPES: readonly Scope[] = [
  SCOPE.systemAdmin,
  SCOPE.companyExport,
  SCOPE.companyImport,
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
  SCOPE.loadsReadSelf,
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
  SCOPE.assetsWriteSelf,
  SCOPE.assetsDelete,
  SCOPE.positionsRead,
  SCOPE.positionsReadSelf,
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
  SCOPE.maintenanceReadSelf,
  SCOPE.maintenanceWriteSelf,
  SCOPE.complianceRead,
  SCOPE.complianceWrite,
  SCOPE.iftaRead,
  SCOPE.iftaWrite,
  SCOPE.accountingRead,
  SCOPE.accountingWrite,
  SCOPE.hosRead,
  SCOPE.hosWrite,
  SCOPE.hosReadSelf,
  SCOPE.hosWriteSelf,
  SCOPE.scaleTicketsRead,
  SCOPE.scaleTicketsWrite,
  SCOPE.scaleTicketsReadSelf,
  SCOPE.scaleTicketsWriteSelf,
];

const FLEET_MANAGER_SCOPES: readonly Scope[] = OWNER_SCOPES.filter(
  (s) => s !== SCOPE.systemAdmin && s !== SCOPE.companyExport && s !== SCOPE.companyImport,
);

const DISPATCHER_SCOPES: readonly Scope[] = [
  SCOPE.meRead,
  SCOPE.meWrite,
  SCOPE.notificationsRead,
  SCOPE.notificationsWrite,
  SCOPE.devicesRead,
  SCOPE.eventsRead,
  SCOPE.webhooksRead,
  SCOPE.webhooksWrite,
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
  SCOPE.hosRead,
  SCOPE.hosWrite,
  SCOPE.scaleTicketsRead,
  SCOPE.scaleTicketsWrite,
];

// Accounts receivable: reads loads and the trips that delivered them, invoices
// them, sets their revenue lines and keeps customers, and runs driver
// settlements (decision ST16). Dispatchers keep
// invoicing too, since in a small fleet one person does both. Uploads
// documents (invoice backup, lumper receipts) as it bills, and reads expenses
// so it can bill lumpers and other costs back to customers.
const BILLING_SCOPES: readonly Scope[] = [
  SCOPE.meRead,
  SCOPE.meWrite,
  SCOPE.notificationsRead,
  SCOPE.notificationsWrite,
  SCOPE.eventsRead,
  SCOPE.webhooksRead,
  SCOPE.webhooksWrite,
  SCOPE.loadsRead,
  SCOPE.loadsInvoice,
  SCOPE.ratesRead,
  SCOPE.ratesWrite,
  SCOPE.customersRead,
  SCOPE.customersWrite,
  SCOPE.revenueSettlementsRead,
  SCOPE.revenueSettlementsWrite,
  SCOPE.driverSettlementsRead,
  SCOPE.driverSettlementsWrite,
  SCOPE.tripsRead,
  SCOPE.stopsRead,
  SCOPE.facilitiesRead,
  SCOPE.terminalsRead,
  SCOPE.blobsRead,
  SCOPE.blobsWrite,
  SCOPE.expensesRead,
  // Fuel tax returns are often the bookkeeper's (IFTA decision IF16).
  SCOPE.iftaRead,
  SCOPE.iftaWrite,
  // The bookkeeper keeps the books (AC15).
  SCOPE.accountingRead,
  SCOPE.accountingWrite,
];

// Safety and compliance: driver qualification (licences, medical cards,
// hiring and termination), equipment inspections and registrations, permits,
// insurance and maintenance. No loads, rates or pay.
const SAFETY_SCOPES: readonly Scope[] = [
  SCOPE.meRead,
  SCOPE.meWrite,
  SCOPE.notificationsRead,
  SCOPE.notificationsWrite,
  SCOPE.devicesRead,
  SCOPE.eventsRead,
  SCOPE.webhooksRead,
  SCOPE.webhooksWrite,
  SCOPE.driversRead,
  SCOPE.driversWrite,
  SCOPE.assetsRead,
  SCOPE.assetsWrite,
  SCOPE.facilitiesRead,
  SCOPE.terminalsRead,
  SCOPE.blobsRead,
  SCOPE.blobsWrite,
  SCOPE.maintenanceRead,
  SCOPE.maintenanceWrite,
  SCOPE.complianceRead,
  SCOPE.complianceWrite,
  SCOPE.iftaRead,
  SCOPE.iftaWrite,
  // Hours available are safety's concern as much as dispatch's.
  SCOPE.hosRead,
  SCOPE.hosWrite,
  // So are axle weights and overweight fines.
  SCOPE.scaleTicketsRead,
  SCOPE.scaleTicketsWrite,
];

const DRIVER_SCOPES: readonly Scope[] = [
  SCOPE.meRead,
  SCOPE.meWrite,
  SCOPE.notificationsRead,
  SCOPE.notificationsWrite,
  SCOPE.webhooksRead,
  SCOPE.webhooksWrite,
  SCOPE.loadsReadSelf,
  SCOPE.driverSettlementsReadSelf,
  SCOPE.tripsReadSelf,
  SCOPE.stopsReadSelf,
  SCOPE.stopsWriteSelf,
  SCOPE.checkCallsReadSelf,
  SCOPE.checkCallsWriteSelf,
  SCOPE.assetsWriteSelf,
  SCOPE.positionsReadSelf,
  SCOPE.positionsWriteSelf,
  SCOPE.blobsReadSelf,
  SCOPE.blobsWriteSelf,
  SCOPE.expensesReadSelf,
  SCOPE.expensesWriteSelf,
  SCOPE.maintenanceReadSelf,
  SCOPE.maintenanceWriteSelf,
  SCOPE.hosReadSelf,
  SCOPE.hosWriteSelf,
  SCOPE.scaleTicketsReadSelf,
  SCOPE.scaleTicketsWriteSelf,
];

// A stored role name this build does not know grants nothing.
export function roleScopes(role: string): Scope[] {
  return [...coreRoleScopes(role), ...moduleRoleScopes(role)];
}

function coreRoleScopes(role: string): readonly Scope[] {
  if (role === "owner") return OWNER_SCOPES;
  if (role === "fleet_manager") return FLEET_MANAGER_SCOPES;
  if (role === "dispatcher") return DISPATCHER_SCOPES;
  if (role === "billing") return BILLING_SCOPES;
  if (role === "safety") return SAFETY_SCOPES;
  if (role === "driver") return DRIVER_SCOPES;
  return [];
}

// A loaded module's scopes (docs/operations/modules.md): the owner holds every
// one, as it holds every core scope a person can; another built-in role holds
// those whose module lists it in defaultRoles. A role name no built-in role
// has grants nothing.
function moduleRoleScopes(role: string): Scope[] {
  if (!(ROLES as readonly string[]).includes(role)) return [];
  return moduleScopeEntries()
    .filter(([, def]) => role === "owner" || def.defaultRoles.includes(role))
    .map(([scope]) => scope);
}

// Everything a user may hold now: their role bundles plus extra scopes. Extras
// are stored strings. A wildcard or a name outside the catalog is dropped, never
// expanded, and so is an operator scope, which no user may hold.
export function entitledScopes(roles: readonly string[], extra: readonly string[]): Scope[] {
  return [
    ...new Set([
      ...roles.flatMap(roleScopes),
      ...extra.filter(isScope).filter((s) => !scopeDef(s).operatorOnly),
    ]),
  ];
}
