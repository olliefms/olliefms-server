import type { SignedIn } from "../core/auth/principal.js";
import { inReach, reachOf } from "../core/auth/reach.js";
import { covers, hasScope, SCOPE } from "../core/auth/scopes.js";
import { billingAddressOf, CUSTOMER_KIND, type CustomerRow } from "../customers/store.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import type { Address } from "../http/address.js";
import { fields, internal, present } from "./present.js";

// Who may see and change customers. A caller who may read or write customers
// sees every field. A load shows its customer's id and name to whoever may
// read the load (src/policy/loads.ts), without customers:read.

export type CustomerView = {
  id: string;
  name: string;
  billingAddress: Address | null;
  billingEmail: string | null;
  phone: string | null;
  notes: string | null;
  archived: boolean;
  archivedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

const ALL = fields<CustomerView>()(
  "id",
  "name",
  "billingAddress",
  "billingEmail",
  "phone",
  "notes",
  "archived",
  "archivedAt",
  "createdBy",
  "createdAt",
  "updatedAt",
);
const NOTHING = fields<CustomerView>()();

export const customerFieldMask = (p: SignedIn) =>
  covers(p.scopes, SCOPE.customersRead) || covers(p.scopes, SCOPE.customersWrite) ? ALL : NOTHING;

// customers:read has no :self form: a caller reaches every customer or none.
export const canReadCustomer = (p: SignedIn) =>
  inReach(reachOf(p, SCOPE.customersRead), { driverProfileIds: [], truckId: null });

function viewOf(row: CustomerRow): CustomerView {
  return {
    id: row.id,
    name: row.name,
    billingAddress: billingAddressOf(row),
    billingEmail: row.billingEmail,
    phone: row.phone,
    notes: row.notes,
    archived: row.archivedAt !== null,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const presentCustomer = (p: SignedIn, row: CustomerRow) =>
  present(internal(viewOf(row)), customerFieldMask(p));

// A customer's events go to whoever may read customers, with old and new
// values masked like the customer.
registerEventVisibility(
  CUSTOMER_KIND,
  (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.customersRead),
);
registerChangeView<CustomerRow>(CUSTOMER_KIND, {
  view: viewOf,
  mask: (p) => customerFieldMask(p as SignedIn),
});
