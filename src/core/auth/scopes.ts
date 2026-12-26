// The one place a scope string is spelled. Everything else imports SCOPE.
// Names are the short form, with no prefix: prefix.ts gives the wire form.

export const SCOPE = {
  systemAdmin: "system:admin",
  companyExport: "company:export",
  companyImport: "company:import",
  instanceRead: "instance:read",
  instanceProvision: "instance:provision",
  instanceSupport: "instance:support",
  instanceWrite: "instance:write",
  usersRead: "users:read",
  usersWrite: "users:write",
  meRead: "me:read",
  meWrite: "me:write",
  notificationsRead: "notifications:read",
  notificationsWrite: "notifications:write",
  devicesRead: "devices:read",
  devicesWrite: "devices:write",
  eventsRead: "events:read",
  webhooksRead: "webhooks:read",
  webhooksWrite: "webhooks:write",
  loadsRead: "loads:read",
  loadsReadSelf: "loads:read:self",
  loadsWrite: "loads:write",
  loadsDelete: "loads:delete",
  loadsInvoice: "loads:invoice",
  loadsCancel: "loads:cancel",
  ratesRead: "rates:read",
  ratesWrite: "rates:write",
  customersRead: "customers:read",
  customersWrite: "customers:write",
  payRead: "pay:read",
  payWrite: "pay:write",
  revenueSettlementsRead: "revenue-settlements:read",
  revenueSettlementsWrite: "revenue-settlements:write",
  driverSettlementsRead: "driver-settlements:read",
  driverSettlementsWrite: "driver-settlements:write",
  driverSettlementsReadSelf: "driver-settlements:read:self",
  tripsRead: "trips:read",
  tripsReadSelf: "trips:read:self",
  tripsWrite: "trips:write",
  tripsDelete: "trips:delete",
  stopsRead: "stops:read",
  stopsReadSelf: "stops:read:self",
  stopsWrite: "stops:write",
  stopsWriteSelf: "stops:write:self",
  checkCallsRead: "check-calls:read",
  checkCallsReadSelf: "check-calls:read:self",
  checkCallsWrite: "check-calls:write",
  checkCallsWriteSelf: "check-calls:write:self",
  driversRead: "drivers:read",
  driversWrite: "drivers:write",
  driversDelete: "drivers:delete",
  assetsRead: "assets:read",
  assetsWrite: "assets:write",
  assetsWriteSelf: "assets:write:self",
  assetsDelete: "assets:delete",
  positionsRead: "positions:read",
  positionsReadSelf: "positions:read:self",
  positionsWrite: "positions:write",
  positionsWriteSelf: "positions:write:self",
  facilitiesRead: "facilities:read",
  facilitiesWrite: "facilities:write",
  facilitiesDelete: "facilities:delete",
  terminalsRead: "terminals:read",
  terminalsWrite: "terminals:write",
  blobsRead: "blobs:read",
  blobsWrite: "blobs:write",
  blobsDelete: "blobs:delete",
  blobsReadSelf: "blobs:read:self",
  blobsWriteSelf: "blobs:write:self",
  expensesRead: "expenses:read",
  expensesWrite: "expenses:write",
  expensesReview: "expenses:review",
  expensesDelete: "expenses:delete",
  expensesReadSelf: "expenses:read:self",
  expensesWriteSelf: "expenses:write:self",
  maintenanceRead: "maintenance:read",
  maintenanceWrite: "maintenance:write",
  maintenanceDelete: "maintenance:delete",
  maintenanceReadSelf: "maintenance:read:self",
  maintenanceWriteSelf: "maintenance:write:self",
  complianceRead: "compliance:read",
  complianceWrite: "compliance:write",
  iftaRead: "ifta:read",
  iftaWrite: "ifta:write",
  accountingRead: "accounting:read",
  accountingWrite: "accounting:write",
  hosRead: "hos:read",
  hosWrite: "hos:write",
  hosReadSelf: "hos:read:self",
  hosWriteSelf: "hos:write:self",
  scaleTicketsRead: "scale-tickets:read",
  scaleTicketsWrite: "scale-tickets:write",
  scaleTicketsReadSelf: "scale-tickets:read:self",
  scaleTicketsWriteSelf: "scale-tickets:write:self",
} as const;

// The core's own scopes, spelled above.
export type CoreScope = (typeof SCOPE)[keyof typeof SCOPE];
// A scope a loaded module adds: `<module>.<resource>:<action>` (registered at
// boot by src/modules/catalogs.ts). The dot keeps it apart from every core name.
export type ModuleScope = `${string}.${string}:${string}`;
export type Scope = CoreScope | ModuleScope;

// The change that adds the first route requiring a scope no route uses yet.
export type ReservedRef =
  | "P16"
  | "R19"
  | "R20"
  | "R21"
  | "R22"
  | "R23"
  | "R24"
  | "R25"
  | "post-parity"
  | "BACKFILL #396"
  | "BACKFILL #402";

export type ScopeDef = {
  description: string;
  reach: "all" | "own" | "field" | "per-event" | "instance";
  reserved?: ReservedRef;
  // Named for a feature that is not planned. No route and no bundle holds it.
  backlog?: true;
  // Kept for one release after removal, so a token carrying it is not unknown.
  retired?: true;
  serviceAccountsOnly?: true;
  // The instance operator's (docs/operations/operator-access.md): it reaches
  // past one tenant. No role holds it, no route grants it, and it counts only in
  // the default tenant (scopesHere).
  operatorOnly?: true;
  heldByNone?: true;
};

// Key order is the order of ALL_SCOPES and of docs/scopes.md.
const DEFINITIONS: Record<CoreScope, ScopeDef> = {
  // Platform and identity
  [SCOPE.systemAdmin]: {
    description:
      "Administer the company: its email, brand, fleet settings and modules, its OAuth clients and service " +
      "accounts, everyone's webhooks, and who is an owner",
    reach: "all",
  },
  [SCOPE.companyExport]: {
    description:
      "Download all of the company's records and documents at once, pay, licences and medical cards included",
    reach: "all",
  },
  [SCOPE.companyImport]: {
    description: "Bring all of a company's records in from OllieFMS v2, or replace an earlier import",
    reach: "all",
  },
  [SCOPE.instanceRead]: {
    description:
      "List and read the tenants this server serves and how many trucks each ran, never a tenant's own records",
    reach: "instance",
    operatorOnly: true,
  },
  [SCOPE.instanceProvision]: {
    description:
      "Add tenants to this server and invite the first owner of one nobody has set up, and nothing else",
    reach: "instance",
    operatorOnly: true,
  },
  [SCOPE.instanceSupport]: {
    description:
      "See how a tenant is set up and whether it works: settings, counts and times, never its records. " +
      "Each look is recorded where the tenant's administrators see it",
    reach: "instance",
    operatorOnly: true,
  },
  [SCOPE.instanceWrite]: {
    description:
      "Add, suspend, resume, close and reopen tenants of this server, and say when one may be deleted",
    reach: "instance",
    operatorOnly: true,
  },
  [SCOPE.usersRead]: { description: "List and read principals and built-in IdP users", reach: "all" },
  [SCOPE.usersWrite]: {
    description: "Disable and enable principals; manage built-in IdP users",
    reach: "all",
  },
  [SCOPE.meRead]: {
    description: "Own principal details and driver profile, or a truck device's truck and roster",
    reach: "own",
  },
  [SCOPE.meWrite]: { description: "Edit own preferences and profile fields", reach: "own" },
  [SCOPE.notificationsRead]: {
    description: "List own notifications and read the own notifications stream",
    reach: "own",
  },
  [SCOPE.notificationsWrite]: {
    description: "Mark own notifications read, choose which types notify, register Web Push subscriptions",
    reach: "own",
  },
  [SCOPE.devicesRead]: {
    description: "List enrolled truck devices, their truck and status",
    reach: "all",
  },
  [SCOPE.devicesWrite]: {
    description:
      "Enrol or pair a device for a truck, rotate its secret, revoke it, and choose what truck tablets may do",
    reach: "all",
  },
  [SCOPE.eventsRead]: {
    description: "The event list and stream, each event still filtered by policy",
    reach: "per-event",
  },
  [SCOPE.webhooksRead]: {
    description: "List own webhooks and their delivery logs",
    reach: "own",
  },
  [SCOPE.webhooksWrite]: {
    description: "Register, change, test and delete own webhooks, which receive own notifications",
    reach: "own",
  },

  // Loads, customers and money fields
  [SCOPE.loadsRead]: {
    description: "List and read loads with their planned stops and customer; rate fields masked",
    reach: "all",
  },
  [SCOPE.loadsReadSelf]: {
    description: "Read the load number and special instructions of loads on the caller's own trips",
    reach: "own",
  },
  [SCOPE.loadsWrite]: {
    description: "Create and update loads, including their planned pickup and delivery stops",
    reach: "all",
  },
  [SCOPE.loadsDelete]: {
    description: "Hard-delete an open load (not cancelled or invoiced)",
    reach: "all",
  },
  [SCOPE.loadsInvoice]: {
    description: "Issue invoices for loads, correct or void them, and record their payment",
    reach: "all",
  },
  [SCOPE.loadsCancel]: {
    description: "Cancel a load with a required reason, or reinstate it",
    reach: "all",
  },
  [SCOPE.ratesRead]: {
    description: "Unmask revenue-side line items and their total on readable loads",
    reach: "field",
  },
  [SCOPE.ratesWrite]: {
    description: "Set revenue-side line items on a load",
    reach: "field",
  },
  [SCOPE.customersRead]: { description: "List and read customers", reach: "all" },
  [SCOPE.customersWrite]: { description: "Create and update customers", reach: "all" },
  [SCOPE.payRead]: {
    description: "Unmask driver-side pay rates and pay fields",
    reach: "field",
  },
  [SCOPE.payWrite]: {
    description: "Set driver-side pay rates and pay fields",
    reach: "field",
  },
  [SCOPE.revenueSettlementsRead]: {
    description:
      "List and read payments received, adjustments, collection notes, aging, customer accounts and statements",
    reach: "all",
  },
  [SCOPE.revenueSettlementsWrite]: {
    description:
      "Record, apply, void and refund payments received; adjust invoice balances; log collection notes; make and send statements",
    reach: "all",
  },
  [SCOPE.driverSettlementsRead]: {
    description:
      "List and read driver settlement statements, pay adjustments, recurring deductions and escrow accounts",
    reach: "all",
  },
  [SCOPE.driverSettlementsWrite]: {
    description:
      "Draft, approve, reopen and pay driver settlement statements; keep pay adjustments, recurring deductions, escrow accounts and pay schedules",
    reach: "all",
  },
  [SCOPE.driverSettlementsReadSelf]: {
    description:
      "Read own approved settlement statements, with the pay rates and revenue lines they show, and own deductions and escrow balances",
    reach: "own",
  },

  // Trips, stops and check calls
  [SCOPE.tripsRead]: { description: "List and read every trip", reach: "all" },
  [SCOPE.tripsReadSelf]: { description: "List and read own trips", reach: "own" },
  [SCOPE.tripsWrite]: {
    description: "Create and edit trips and run lifecycle actions",
    reach: "all",
  },
  [SCOPE.tripsDelete]: {
    description: "Hard-delete a trip that has no history",
    reach: "all",
  },
  [SCOPE.stopsRead]: {
    description: "Read trip stops, with facility details and drivers' tips",
    reach: "all",
  },
  [SCOPE.stopsReadSelf]: {
    description: "Read the stops of own trips, with facility details and drivers' tips",
    reach: "own",
  },
  [SCOPE.stopsWrite]: {
    description: "Edit, add and remove stops on any trip, including planned and actual times and ETA",
    reach: "all",
  },
  [SCOPE.stopsWriteSelf]: {
    description:
      "Write only actual arrival, actual departure and ETA on own trips' stops, and leave tips about them",
    reach: "own",
  },
  [SCOPE.checkCallsRead]: { description: "Read check calls", reach: "all" },
  [SCOPE.checkCallsReadSelf]: { description: "Read check calls of own trips", reach: "own" },
  [SCOPE.checkCallsWrite]: { description: "Record a check call on any trip", reach: "all" },
  [SCOPE.checkCallsWriteSelf]: {
    description: "Record a check call on an own trip",
    reach: "own",
  },

  // Drivers, assets and positions
  [SCOPE.driversRead]: { description: "Read driver profiles", reach: "all" },
  [SCOPE.driversWrite]: {
    description: "Create and update driver profiles",
    reach: "all",
  },
  [SCOPE.driversDelete]: {
    description: "Hard-delete a driver profile that has no history",
    reach: "all",
  },
  [SCOPE.assetsRead]: { description: "Read trucks and trailers", reach: "all" },
  [SCOPE.assetsWrite]: {
    description: "Create and update trucks and trailers; set a truck's seated roster and hooked trailers",
    reach: "all",
  },
  [SCOPE.assetsWriteSelf]: {
    description:
      "Hook and drop trailers on own truck (the one seated in, or a device's), adding a trailer the fleet has never recorded",
    reach: "own",
  },
  [SCOPE.assetsDelete]: {
    description: "Hard-delete a truck or trailer that has no history",
    reach: "all",
  },
  [SCOPE.positionsRead]: { description: "Read vehicle and driver positions", reach: "all" },
  [SCOPE.positionsReadSelf]: {
    description: "Read where the truck of an own trip is now, while the trip is dispatched or in transit",
    reach: "own",
  },
  [SCOPE.positionsWrite]: {
    description: "Ingest positions from a telematics integration",
    reach: "all",
    serviceAccountsOnly: true,
  },
  [SCOPE.positionsWriteSelf]: {
    description: "Report own position, or the position of a truck device's truck",
    reach: "own",
  },

  // Facilities and terminals
  [SCOPE.facilitiesRead]: { description: "Read facility records and drivers' tips about them", reach: "all" },
  [SCOPE.facilitiesWrite]: {
    description:
      "Create and update facilities, including geocode and manual coordinates, and correct, check and hide tips",
    reach: "all",
  },
  [SCOPE.facilitiesDelete]: {
    description: "Hard-delete a facility that no stop references",
    reach: "all",
  },
  [SCOPE.terminalsRead]: { description: "Read terminals, fleets and the company time zone", reach: "all" },
  [SCOPE.terminalsWrite]: {
    description: "Create and update terminals and fleets, and set the company time zone",
    reach: "all",
  },

  // Documents
  [SCOPE.blobsRead]: {
    description: "Read, list, search and download any document",
    reach: "all",
  },
  [SCOPE.blobsWrite]: {
    description: "Upload and change any document",
    reach: "all",
  },
  [SCOPE.blobsDelete]: { description: "Archive any document", reach: "all" },
  [SCOPE.blobsReadSelf]: {
    description: "Read documents on own records and driver resources shared with the caller",
    reach: "own",
  },
  [SCOPE.blobsWriteSelf]: { description: "Upload documents to own records", reach: "own" },

  // Expenses, maintenance and compliance
  [SCOPE.expensesRead]: {
    description: "Read any expense, and total expenses by category, truck, trailer, trip, driver or load",
    reach: "all",
  },
  [SCOPE.expensesWrite]: {
    description: "Record and change any expense (fuel, tolls, repairs, parts, parking and the rest)",
    reach: "all",
  },
  [SCOPE.expensesReview]: {
    description: "Approve, partly approve, reject or void expenses",
    reach: "all",
  },
  [SCOPE.expensesDelete]: {
    description: "Delete an expense that has not been reviewed",
    reach: "all",
  },
  [SCOPE.expensesReadSelf]: { description: "Read own expenses and what they do to own pay", reach: "own" },
  [SCOPE.expensesWriteSelf]: {
    description: "Record own expenses, edit them until approved, resubmit a rejected one",
    reach: "own",
  },
  [SCOPE.maintenanceRead]: {
    description:
      "Read maintenance records, programs, what is due and maintenance costs (costs need expenses:read too)",
    reach: "all",
  },
  [SCOPE.maintenanceWrite]: {
    description: "Create, work, complete and cancel maintenance records; manage maintenance programs",
    reach: "all",
  },
  [SCOPE.maintenanceDelete]: {
    description: "Delete a maintenance record entered by mistake (one with no expenses or documents)",
    reach: "all",
  },
  [SCOPE.maintenanceReadSelf]: {
    description: "Read open defects, inspection reports and maintenance due on own equipment, without costs",
    reach: "own",
  },
  [SCOPE.maintenanceWriteSelf]: {
    description:
      "Sign inspection reports and report defects on own truck or a trailer hooked to it, and review the last ones",
    reach: "own",
  },
  [SCOPE.complianceRead]: {
    description:
      "Unmask a driver's date of birth and licence number; read permits, filings and insurance records, the driver safety record and monthly driver measures",
    reach: "all",
  },
  [SCOPE.complianceWrite]: {
    description:
      "Create, update, renew and archive permits, filings and insurance records; keep the driver safety record and monthly driver measures",
    reach: "all",
  },
  [SCOPE.iftaRead]: {
    description:
      "Read the IFTA profile, miles per state and province, crossings, trip sheets, tax rates, quarterly returns, filings and the carrier check",
    reach: "all",
  },
  [SCOPE.iftaWrite]: {
    description:
      "Set the IFTA profile, keep trip sheets, recompute miles from positions, and record and correct filed returns",
    reach: "all",
  },
  [SCOPE.accountingRead]: {
    description:
      "Read the books: accounts, journal, financial reports, driver pay and customer balances included",
    reach: "all",
  },
  [SCOPE.accountingWrite]: {
    description:
      "Keep the books: open them, write entries, change accounts and posting rules, close and reopen months",
    reach: "all",
  },

  // Backfill domains
  [SCOPE.hosRead]: {
    description: "Read drivers' hours available and plan trips against them",
    reach: "all",
  },
  [SCOPE.hosWrite]: { description: "Enter hours available for any driver", reach: "all" },
  [SCOPE.hosReadSelf]: {
    description: "Read own hours available and plan own trips against them",
    reach: "own",
  },
  [SCOPE.hosWriteSelf]: {
    description: "Enter own hours available, or on a truck device those of the drivers seated in the truck",
    reach: "own",
  },
  [SCOPE.scaleTicketsRead]: {
    description: "Read every scale ticket: axle weights, limits and advice",
    reach: "all",
  },
  [SCOPE.scaleTicketsWrite]: {
    description: "Enter, correct and void any scale ticket",
    reach: "all",
  },
  [SCOPE.scaleTicketsReadSelf]: {
    description: "Read scale tickets of own trips and truck",
    reach: "own",
  },
  [SCOPE.scaleTicketsWriteSelf]: {
    description: "Enter scale tickets on own trips and truck, and correct or void the ones entered",
    reach: "own",
  },
};

for (const def of Object.values(DEFINITIONS)) Object.freeze(def);

// The core's catalog. A module's scopes are kept apart (registerModuleScopes):
// read any scope's definition with scopeDef, and list them all with allScopes.
export const SCOPE_CATALOG: Readonly<Record<CoreScope, Readonly<ScopeDef>>> = Object.freeze(DEFINITIONS);

// The core's scopes alone, in catalog order (docs/scopes.md).
export const ALL_SCOPES: readonly CoreScope[] = Object.freeze(Object.keys(SCOPE_CATALOG) as CoreScope[]);

// A module scope's definition: who added it, and the built-in roles that get it
// by default. Role names are data here: only the built-in identity provider
// reads them (src/idp/roles.ts).
export type ModuleScopeDef = ScopeDef & { module: string; defaultRoles: readonly string[] };

export const MODULE_SCOPE_PATTERN =
  /^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9-]{0,63}:[a-z][a-z0-9-]{0,31}(:self)?$/;

const moduleScopes = new Map<ModuleScope, Readonly<ModuleScopeDef>>();

// Adds a loaded module's scopes, once, before the app is built. Registering the
// same definitions again (the CLI runs in a test's process many times) is a
// no-op; a different definition under a taken name throws.
export function registerModuleScopes(
  module: string,
  defs: Readonly<
    Record<string, { description: string; reach: ScopeDef["reach"]; defaultRoles: readonly string[] }>
  >,
): void {
  for (const [name, def] of Object.entries(defs)) {
    if (!MODULE_SCOPE_PATTERN.test(name) || !name.startsWith(`${module}.`)) {
      throw new Error(`module ${module}: scope ${name} must be ${module}.<resource>:<action>`);
    }
    const entry = Object.freeze({ ...def, defaultRoles: Object.freeze([...def.defaultRoles]), module });
    const taken = moduleScopes.get(name as ModuleScope);
    if (taken && JSON.stringify(taken) !== JSON.stringify(entry)) {
      throw new Error(`module ${module}: scope ${name} is already registered differently`);
    }
    moduleScopes.set(name as ModuleScope, entry);
  }
}

// Every scope there is: the core's, then the modules', in registration order.
export function allScopes(): readonly Scope[] {
  return [...ALL_SCOPES, ...moduleScopes.keys()];
}

export function moduleScopeEntries(): ReadonlyArray<[ModuleScope, Readonly<ModuleScopeDef>]> {
  return [...moduleScopes.entries()];
}

// Own-property check: "toString" and "__proto__" are not scopes.
export function isScope(value: string): value is Scope {
  return Object.hasOwn(SCOPE_CATALOG, value) || moduleScopes.has(value as ModuleScope);
}

// The definition of a scope isScope accepted.
export function scopeDef(scope: Scope): Readonly<ScopeDef> {
  const def = Object.hasOwn(SCOPE_CATALOG, scope)
    ? SCOPE_CATALOG[scope as CoreScope]
    : moduleScopes.get(scope as ModuleScope);
  if (!def) throw new Error(`not a scope: ${scope}`);
  return def;
}

// Exact match only. No wildcard, and a plain scope does not satisfy its :self form.
export function hasScope(scopes: Iterable<string> | readonly string[], required: Scope): boolean {
  for (const scope of scopes) if (scope === required) return true;
  return false;
}

// A token's scopes as they count in the tenant the request is for: an operator
// scope only in the default tenant. An external issuer serves every tenant
// (docs/operations/tenancy.md), so its tokens are cut down here; the built-in
// one gives an operator scope to nobody elsewhere to begin with.
export function scopesHere(scopes: readonly Scope[], inDefaultTenant: boolean): Scope[] {
  return scopes.filter((scope) => inDefaultTenant || !scopeDef(scope).operatorOnly);
}

const SELF_SUFFIX = ":self";

// Whether the held scopes carry at least the authority of the required one: the
// same name, or the plain scope when its :self form is required. Never the
// reverse. The held names are not checked against the catalog, so a stored name
// must pass isScope before it is given here as the required one.
export function covers(held: Iterable<string>, required: Scope): boolean {
  const plain = required.endsWith(SELF_SUFFIX) ? required.slice(0, -SELF_SUFFIX.length) : required;
  for (const scope of held) if (scope === required || scope === plain) return true;
  return false;
}
