import type { SignedIn } from "../core/auth/principal.js";
import { inReach, reachOf } from "../core/auth/reach.js";
import { covers, hasScope, SCOPE } from "../core/auth/scopes.js";
import { type CarrierProfile, carrierProfileOf } from "../customers/carrier.js";
import { billingAddressOf, CUSTOMER_KIND, type CustomerRow } from "../customers/store.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import type { Address } from "../http/address.js";
import type { Exposure } from "../invoices/store.js";
import { fields, internal, present } from "./present.js";
import { scopeMask } from "./scopeMask.js";

// Who may see and change customers. A caller who may read or write customers
// sees every field but creditExposure, which adds up revenue and so needs
// rates:read as well. A load shows its customer's id and name to whoever may
// read the load (src/policy/loads.ts), without customers:read.

// What the customer owes and has booked, against its credit limit.
export type CreditExposure = {
  overdue: number;
  invoiced: number;
  uninvoiced: number;
  total: number;
  overLimit: boolean;
};

export type CustomerView = {
  id: string;
  name: string;
  billingAddress: Address | null;
  invoiceEmails: string[];
  phone: string | null;
  paymentTermsDays: number | null;
  creditLimit: number | null;
  creditExposure: CreditExposure | null;
  mcNumber: string | null;
  dotNumber: string | null;
  carrier: CarrierProfile | null;
  notes: string | null;
  requiredDocuments: string[];
  podFromBol: boolean;
  arrivalGraceMinutes: number | null;
  invoiceDelivery: {
    method: string | null;
    effectiveMethod: string;
    autoSend: boolean;
    attachments: string;
    portalUrl: string | null;
    portalNotes: string | null;
  };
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
  "invoiceEmails",
  "phone",
  "paymentTermsDays",
  "creditLimit",
  "mcNumber",
  "dotNumber",
  "carrier",
  "notes",
  "requiredDocuments",
  "podFromBol",
  "arrivalGraceMinutes",
  "invoiceDelivery",
  "archived",
  "archivedAt",
  "createdBy",
  "createdAt",
  "updatedAt",
);
const RATES = fields<CustomerView>()("creditExposure");
const NOTHING = fields<CustomerView>()();

export const customerFieldMask = (p: SignedIn) =>
  covers(p.scopes, SCOPE.customersRead) || covers(p.scopes, SCOPE.customersWrite)
    ? scopeMask(p.scopes, ALL, [{ scope: SCOPE.ratesRead, fields: RATES }])
    : NOTHING;

// Whether the caller is shown credit exposure, so the route knows to work it out.
export const seesExposure = (p: SignedIn) => customerFieldMask(p).has("creditExposure");

// customers:read has no :self form: a caller reaches every customer or none.
export const canReadCustomer = (p: SignedIn) =>
  inReach(reachOf(p, SCOPE.customersRead), { driverProfileIds: [], truckId: null });

function exposureView(row: CustomerRow, e: Exposure | undefined): CreditExposure | null {
  if (!e) return null;
  const total = e.overdue + e.invoiced + e.uninvoiced;
  const limit = row.creditLimit === null ? null : Math.round(Number(row.creditLimit) * 100);
  return {
    overdue: e.overdue / 100,
    invoiced: e.invoiced / 100,
    uninvoiced: e.uninvoiced / 100,
    total: total / 100,
    overLimit: limit !== null && total > limit,
  };
}

function viewOf(row: CustomerRow, exposure: Exposure | undefined): CustomerView {
  return {
    id: row.id,
    name: row.name,
    billingAddress: billingAddressOf(row),
    invoiceEmails: row.invoiceEmails,
    phone: row.phone,
    paymentTermsDays: row.paymentTermsDays,
    creditLimit: row.creditLimit === null ? null : Number(row.creditLimit),
    creditExposure: exposureView(row, exposure),
    mcNumber: row.mcNumber,
    dotNumber: row.dotNumber,
    carrier: carrierProfileOf(row),
    notes: row.notes,
    requiredDocuments: row.requiredDocuments,
    podFromBol: row.podFromBol,
    arrivalGraceMinutes: row.arrivalGraceMinutes,
    invoiceDelivery: {
      method: row.invoiceDeliveryMethod,
      effectiveMethod: row.invoiceDeliveryMethod ?? (row.invoiceEmails.length ? "email" : "portal"),
      autoSend: row.invoiceAutoSend,
      attachments: row.invoiceAttachments,
      portalUrl: row.invoicePortalUrl,
      portalNotes: row.invoicePortalNotes,
    },
    archived: row.archivedAt !== null,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const presentCustomer = (p: SignedIn, row: CustomerRow, exposure?: Exposure) =>
  present(internal(viewOf(row, exposure)), customerFieldMask(p));

// A customer's events go to whoever may read customers, with old and new
// values masked like the customer.
registerEventVisibility(
  CUSTOMER_KIND,
  (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.customersRead),
);
registerChangeView<CustomerRow>(CUSTOMER_KIND, {
  view: (row) => viewOf(row, undefined),
  mask: (p) => customerFieldMask(p as SignedIn),
});

// The fleet's required-document defaults (src/customers/store.ts): seen by
// whoever reads customers.
registerEventVisibility(
  "document_defaults",
  (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.customersRead),
);
