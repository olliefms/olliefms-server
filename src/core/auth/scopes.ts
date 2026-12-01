// The one place a scope string is spelled. Everything else imports SCOPE.
// Names are the short form, with no prefix: prefix.ts gives the wire form.

export const SCOPE = {
  systemAdmin: "system:admin",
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
  assetsDelete: "assets:delete",
  positionsRead: "positions:read",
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
  complianceRead: "compliance:read",
  complianceWrite: "compliance:write",
  fuelRead: "fuel:read",
  fuelWrite: "fuel:write",
  fuelReadSelf: "fuel:read:self",
  fuelWriteSelf: "fuel:write:self",
  tollsRead: "tolls:read",
  tollsWrite: "tolls:write",
  tollsReadSelf: "tolls:read:self",
  tollsWriteSelf: "tolls:write:self",
  hosRead: "hos:read",
  hosWrite: "hos:write",
  hosReadSelf: "hos:read:self",
  scaleTicketsRead: "scale-tickets:read",
  scaleTicketsWrite: "scale-tickets:write",
  scaleTicketsReadSelf: "scale-tickets:read:self",
  scaleTicketsWriteSelf: "scale-tickets:write:self",
} as const;

export type Scope = (typeof SCOPE)[keyof typeof SCOPE];

// The change that adds the first route requiring a scope no route uses yet.
export type ReservedRef =
  | "P12"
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
  | "BACKFILL #397"
  | "BACKFILL #398"
  | "BACKFILL #399"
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
  heldByNone?: true;
};

// Key order is the order of ALL_SCOPES and of docs/scopes.md.
const DEFINITIONS: Record<Scope, ScopeDef> = {
  // Platform and identity
  [SCOPE.systemAdmin]: {
    description:
      "Instance settings, key rotation, OAuth clients, owner transfer, dataset maintenance, and disabling " +
      "or enabling an owner",
    reach: "instance",
    reserved: "P16",
  },
  [SCOPE.usersRead]: { description: "List and read principals", reach: "all" },
  [SCOPE.usersWrite]: {
    description: "Disable and enable principals; manage built-in IdP users",
    reach: "all",
  },
  [SCOPE.meRead]: {
    description: "Own principal details and driver profile, or a truck device's truck and roster",
    reach: "own",
    reserved: "R25",
  },
  [SCOPE.meWrite]: { description: "Edit own preferences and profile fields", reach: "own", reserved: "R25" },
  [SCOPE.notificationsRead]: {
    description: "Own notifications, delivery preferences and the notifications stream",
    reach: "own",
    reserved: "R25",
  },
  [SCOPE.notificationsWrite]: {
    description: "Mark own notifications read; change own preferences",
    reach: "own",
    reserved: "R25",
  },
  [SCOPE.devicesRead]: {
    description: "List enrolled truck devices, their truck and status",
    reach: "all",
    reserved: "P12",
  },
  [SCOPE.devicesWrite]: {
    description: "Enrol a device for a truck, rotate its secret, revoke it",
    reach: "all",
    reserved: "P12",
  },
  [SCOPE.eventsRead]: {
    description: "The event list and stream, each event still filtered by policy",
    reach: "per-event",
  },
  [SCOPE.webhooksRead]: {
    description: "List webhook subscriptions and delivery logs",
    reach: "all",
    reserved: "post-parity",
  },
  [SCOPE.webhooksWrite]: {
    description: "Create, change and delete webhook subscriptions",
    reach: "all",
    reserved: "post-parity",
  },

  // Loads, customers and money fields
  [SCOPE.loadsRead]: {
    description: "List and read loads with their planned stops and customer; rate fields masked",
    reach: "all",
    reserved: "R21",
  },
  [SCOPE.loadsReadSelf]: {
    description: "Read loads on a trip assigned to the caller; rate fields masked",
    reach: "own",
    reserved: "R21",
    heldByNone: true,
  },
  [SCOPE.loadsWrite]: {
    description: "Create and update loads, including their planned pickup and delivery stops",
    reach: "all",
    reserved: "R21",
  },
  [SCOPE.loadsDelete]: {
    description: "Hard-delete a load that has no history",
    reach: "all",
    reserved: "R21",
  },
  [SCOPE.loadsInvoice]: { description: "Mark a load invoiced", reach: "all", reserved: "R21" },
  [SCOPE.loadsCancel]: {
    description: "Cancel a load, with a required reason",
    reach: "all",
    reserved: "R21",
  },
  [SCOPE.ratesRead]: {
    description: "Unmask revenue-side rates, line items and customer pricing on readable loads",
    reach: "field",
    reserved: "R21",
  },
  [SCOPE.ratesWrite]: {
    description: "Set revenue-side rate and line items on a load",
    reach: "field",
    reserved: "R21",
  },
  [SCOPE.customersRead]: { description: "List and read customers", reach: "all", reserved: "R21" },
  [SCOPE.customersWrite]: { description: "Create and update customers", reach: "all", reserved: "R21" },
  [SCOPE.payRead]: {
    description: "Unmask driver-side pay rates and pay fields",
    reach: "field",
    reserved: "BACKFILL #396",
  },
  [SCOPE.payWrite]: {
    description: "Set driver-side pay rates and pay fields",
    reach: "field",
    reserved: "BACKFILL #396",
  },
  [SCOPE.revenueSettlementsRead]: {
    description: "List and read customer receivables and payments received",
    reach: "all",
    reserved: "BACKFILL #396",
  },
  [SCOPE.revenueSettlementsWrite]: {
    description: "Create and adjust receivables; record and apply payments received",
    reach: "all",
    reserved: "BACKFILL #396",
  },
  [SCOPE.driverSettlementsRead]: {
    description: "List and read driver settlements and statements",
    reach: "all",
    reserved: "BACKFILL #396",
  },
  [SCOPE.driverSettlementsWrite]: {
    description: "Create, adjust and close driver settlements; pay an approved driver-paid toll",
    reach: "all",
    reserved: "BACKFILL #396",
  },
  [SCOPE.driverSettlementsReadSelf]: {
    description: "Read own settlements and statements only, with no rate fields",
    reach: "own",
    reserved: "BACKFILL #396",
  },

  // Trips, stops and check calls
  [SCOPE.tripsRead]: { description: "List and read every trip", reach: "all", reserved: "R22" },
  [SCOPE.tripsReadSelf]: { description: "List and read own trips", reach: "own", reserved: "R22" },
  [SCOPE.tripsWrite]: {
    description: "Create and edit trips and run lifecycle actions",
    reach: "all",
    reserved: "R22",
  },
  [SCOPE.tripsDelete]: {
    description: "Hard-delete a trip that has no history",
    reach: "all",
    reserved: "R22",
  },
  [SCOPE.stopsRead]: { description: "Read trip stops, with facility details", reach: "all", reserved: "R22" },
  [SCOPE.stopsReadSelf]: { description: "Read the stops of own trips", reach: "own", reserved: "R22" },
  [SCOPE.stopsWrite]: {
    description: "Edit, add and remove stops on any trip, including planned and actual times and ETA",
    reach: "all",
    reserved: "R22",
  },
  [SCOPE.stopsWriteSelf]: {
    description: "Write only actual arrival, actual departure and ETA on own trips' stops",
    reach: "own",
    reserved: "R22",
  },
  [SCOPE.checkCallsRead]: { description: "Read check calls", reach: "all", reserved: "R23" },
  [SCOPE.checkCallsReadSelf]: { description: "Read check calls of own trips", reach: "own", reserved: "R23" },
  [SCOPE.checkCallsWrite]: { description: "Record a check call on any trip", reach: "all", reserved: "R23" },
  [SCOPE.checkCallsWriteSelf]: {
    description: "Record a check call on an own trip",
    reach: "own",
    reserved: "R23",
  },

  // Drivers, assets and positions
  [SCOPE.driversRead]: { description: "Read driver profiles", reach: "all", reserved: "R20" },
  [SCOPE.driversWrite]: {
    description: "Create and update driver profiles; attach and detach equipment",
    reach: "all",
    reserved: "R20",
  },
  [SCOPE.driversDelete]: {
    description: "Hard-delete a driver profile that has no history",
    reach: "all",
    reserved: "R20",
  },
  [SCOPE.assetsRead]: { description: "Read trucks and trailers", reach: "all", reserved: "R20" },
  [SCOPE.assetsWrite]: {
    description: "Create and update trucks and trailers; attach equipment; set a truck's seated roster",
    reach: "all",
    reserved: "R20",
  },
  [SCOPE.assetsDelete]: {
    description: "Hard-delete a truck or trailer that has no history",
    reach: "all",
    reserved: "R20",
  },
  [SCOPE.positionsRead]: { description: "Read vehicle and driver positions", reach: "all", reserved: "R23" },
  [SCOPE.positionsWrite]: {
    description: "Ingest positions from a telematics integration",
    reach: "all",
    reserved: "R23",
    serviceAccountsOnly: true,
  },
  [SCOPE.positionsWriteSelf]: {
    description: "Report own position, or the position of a truck device's truck",
    reach: "own",
    reserved: "R23",
  },

  // Facilities and terminals
  [SCOPE.facilitiesRead]: { description: "Read facility records", reach: "all", reserved: "R19" },
  [SCOPE.facilitiesWrite]: {
    description: "Create and update facilities, including geocode and manual coordinates",
    reach: "all",
    reserved: "R19",
  },
  [SCOPE.facilitiesDelete]: {
    description: "Hard-delete a facility that no stop references",
    reach: "all",
    reserved: "R19",
  },
  [SCOPE.terminalsRead]: { description: "Read terminal records", reach: "all", reserved: "R19" },
  [SCOPE.terminalsWrite]: { description: "Create and update terminals", reach: "all", reserved: "R19" },

  // Documents
  [SCOPE.blobsRead]: {
    description: "Read, list, search and download any document",
    reach: "all",
    reserved: "R24",
  },
  [SCOPE.blobsWrite]: {
    description: "Upload, update and re-summarise any document",
    reach: "all",
    reserved: "R24",
  },
  [SCOPE.blobsDelete]: { description: "Delete a document", reach: "all", reserved: "R24" },
  [SCOPE.blobsReadSelf]: {
    description: "Read documents on own records and driver resources shared with the caller",
    reach: "own",
    reserved: "R24",
  },
  [SCOPE.blobsWriteSelf]: { description: "Upload documents to own records", reach: "own", reserved: "R24" },

  // Expenses, maintenance and compliance
  [SCOPE.expensesRead]: { description: "Read any expense", reach: "all", reserved: "R25" },
  [SCOPE.expensesWrite]: { description: "Create and update any expense", reach: "all", reserved: "R25" },
  [SCOPE.expensesReview]: {
    description: "Approve or reject expenses not tied to a trip",
    reach: "all",
    reserved: "R25",
  },
  [SCOPE.expensesDelete]: {
    description: "Delete an expense that has not been reviewed",
    reach: "all",
    reserved: "R25",
  },
  [SCOPE.expensesReadSelf]: { description: "Read own expenses", reach: "own", reserved: "R25" },
  [SCOPE.expensesWriteSelf]: {
    description: "Submit and edit own unreviewed expenses",
    reach: "own",
    reserved: "R25",
  },
  [SCOPE.maintenanceRead]: { description: "Read maintenance records", reach: "all", reserved: "R25" },
  [SCOPE.maintenanceWrite]: {
    description: "Create and update maintenance records",
    reach: "all",
    reserved: "R25",
  },
  [SCOPE.maintenanceDelete]: { description: "Delete a maintenance record", reach: "all", reserved: "R25" },
  [SCOPE.complianceRead]: {
    description: "Read permits and insurance records",
    reach: "all",
    reserved: "BACKFILL #399",
  },
  [SCOPE.complianceWrite]: {
    description: "Create and update permits and insurance records",
    reach: "all",
    reserved: "BACKFILL #399",
  },

  // Backfill domains
  [SCOPE.fuelRead]: {
    description: "Read fuel purchases and IFTA reports",
    reach: "all",
    reserved: "BACKFILL #397",
  },
  [SCOPE.fuelWrite]: {
    description: "Create and update fuel purchases",
    reach: "all",
    reserved: "BACKFILL #397",
  },
  [SCOPE.fuelReadSelf]: { description: "Read own fuel purchases", reach: "own", reserved: "BACKFILL #397" },
  [SCOPE.fuelWriteSelf]: {
    description: "Submit own fuel purchases",
    reach: "own",
    reserved: "BACKFILL #397",
  },
  [SCOPE.tollsRead]: {
    description: "Read toll records on any trip",
    reach: "all",
    reserved: "BACKFILL #398",
  },
  [SCOPE.tollsWrite]: {
    description: "Create and update toll records; approve or reject a driver-paid toll",
    reach: "all",
    reserved: "BACKFILL #398",
  },
  [SCOPE.tollsReadSelf]: {
    description: "Read toll records on own trips",
    reach: "own",
    reserved: "BACKFILL #398",
  },
  [SCOPE.tollsWriteSelf]: {
    description: "Log, edit and resubmit driver-paid tolls on own trips until approved",
    reach: "own",
    reserved: "BACKFILL #398",
  },
  [SCOPE.hosRead]: { description: "Deferred: read hours-of-service records", reach: "all", backlog: true },
  [SCOPE.hosWrite]: { description: "Deferred: write hours-of-service records", reach: "all", backlog: true },
  [SCOPE.hosReadSelf]: {
    description: "Deferred: read own hours-of-service records",
    reach: "own",
    backlog: true,
  },
  [SCOPE.scaleTicketsRead]: {
    description: "Read scale ticket records",
    reach: "all",
    reserved: "BACKFILL #402",
  },
  [SCOPE.scaleTicketsWrite]: {
    description: "Create and update scale tickets",
    reach: "all",
    reserved: "BACKFILL #402",
  },
  [SCOPE.scaleTicketsReadSelf]: {
    description: "Read scale tickets on own trips",
    reach: "own",
    reserved: "BACKFILL #402",
  },
  [SCOPE.scaleTicketsWriteSelf]: {
    description: "Submit scale tickets on own trips",
    reach: "own",
    reserved: "BACKFILL #402",
  },
};

for (const def of Object.values(DEFINITIONS)) Object.freeze(def);

export const SCOPE_CATALOG: Readonly<Record<Scope, Readonly<ScopeDef>>> = Object.freeze(DEFINITIONS);

export const ALL_SCOPES: readonly Scope[] = Object.freeze(Object.keys(SCOPE_CATALOG) as Scope[]);

// Own-property check: "toString" and "__proto__" are not scopes.
export function isScope(value: string): value is Scope {
  return Object.hasOwn(SCOPE_CATALOG, value);
}

// Exact match only. No wildcard, and a plain scope does not satisfy its :self form.
export function hasScope(scopes: Iterable<string> | readonly string[], required: Scope): boolean {
  for (const scope of scopes) if (scope === required) return true;
  return false;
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
