import {
  BILL_KIND,
  BILL_PAYMENT_KIND,
  type BillPaymentRecord,
  type BillRecord,
  billStatus,
  VENDOR_KIND,
  type VendorRow,
} from "../accounting/payables.js";
import type { Principal } from "../core/auth/principal.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import { cents } from "../loads/store.js";

// Vendors, bills and their payments are part of the books: whoever reads the
// books reads all of them (AC15), nobody else any.

const vendorFields = (r: VendorRow) => ({
  name: r.name,
  accountNumber: r.accountNumber,
  email: r.email,
  phone: r.phone,
  remitTo: r.remitTo,
  termsDays: r.termsDays,
  defaultAccountId: r.defaultAccountId,
  form1099: r.form1099,
  w9ReceivedOn: r.w9ReceivedOn,
  notes: r.notes,
  archived: r.archivedAt !== null,
});
export const presentVendor = (r: VendorRow) => ({
  id: r.id,
  ...vendorFields(r),
  createdBy: r.createdBy,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

const voided = (r: { voidedAt: Date | null; voidedBy: string | null; voidReason: string | null }) =>
  r.voidedAt && r.voidedBy && r.voidReason
    ? { reason: r.voidReason, at: r.voidedAt.toISOString(), by: r.voidedBy }
    : null;

const billFields = (r: BillRecord) => ({
  billNumber: r.billNumber,
  billedOn: r.billedOn,
  dueOn: r.dueOn,
  memo: r.memo,
  documentId: r.documentId,
  total: Number(r.total),
  lines: r.lines.map((l) => ({
    accountId: l.accountId,
    expense: l.expense && {
      id: l.expense.id,
      category: l.expense.category,
      status: l.expense.status,
      amount: Number(l.expense.amount),
    },
    amount: Number(l.amount),
    description: l.description,
    truckId: l.truckId,
    trailerId: l.trailerId,
    tripId: l.tripId,
    loadId: l.loadId,
  })),
});
export const presentBill = (r: BillRecord) => ({
  id: r.id,
  vendorId: r.vendorId,
  vendorName: r.vendorName,
  ...billFields(r),
  status: billStatus(r),
  paid: r.paid / 100,
  balance: r.voidedAt ? 0 : (cents(r.total) - r.paid) / 100,
  payments: r.payments.map((p) => ({ ...p, amount: Number(p.amount) })),
  voided: voided(r),
  createdBy: r.createdBy,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

export const presentBillPayment = (r: BillPaymentRecord) => ({
  id: r.id,
  vendorId: r.vendorId,
  vendorName: r.vendorName,
  paidOn: r.paidOn,
  method: r.method,
  accountId: r.accountId,
  reference: r.reference,
  amount: Number(r.amount),
  notes: r.notes,
  applications: r.applications.map((a) => ({ ...a, amount: Number(a.amount) })),
  voided: voided(r),
  createdBy: r.createdBy,
  createdAt: r.createdAt.toISOString(),
});

const visible = (p: Principal) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.accountingRead);
for (const kind of [VENDOR_KIND, BILL_KIND, BILL_PAYMENT_KIND]) registerEventVisibility(kind, visible);
const maskOf = (names: string[]) => (p: Principal) => (visible(p) ? new Set(names) : new Set<string>());
registerChangeView<VendorRow>(VENDOR_KIND, {
  view: vendorFields,
  mask: maskOf([
    "name",
    "accountNumber",
    "email",
    "phone",
    "remitTo",
    "termsDays",
    "defaultAccountId",
    "form1099",
    "w9ReceivedOn",
    "notes",
    "archived",
  ]),
});
registerChangeView<BillRecord>(BILL_KIND, {
  view: billFields,
  mask: maskOf(["billNumber", "billedOn", "dueOn", "memo", "documentId", "total", "lines"]),
});
