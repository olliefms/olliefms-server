import type { SignedIn } from "../core/auth/principal.js";
import { inReach, reachOf } from "../core/auth/reach.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import {
  dispositionOf,
  EXPENSE_KIND,
  type ExpenseRecord,
  type ExpenseRow,
  type PayEffect,
  payEffectOf,
} from "../expenses/store.js";
import { fields, internal, present } from "./present.js";
import { scopeMask } from "./scopeMask.js";
import type { FieldSet } from "./types.js";

// Who may see and change expenses (decision E8).
// - expenses:read reads every expense; expenses:read:self (drivers) the
//   expenses whose driver is the caller. A truck device holds neither.
// - expenses:write records and edits any expense; expenses:write:self records
//   the caller's own, as their driver, on their own trips and equipment, and
//   edits it until it is approved, and resubmits it when rejected. Neither sets who carries the cost, the
//   billable flag, the load or an import reference without expenses:write.
// - expenses:review approves, rejects, voids, and edits an approved expense
//   (which sends it back for review). expenses:delete deletes any submitted
//   expense; whoever submitted one may delete it while it is submitted.
// - How a driver was paid back outside a statement (reimbursement) is shown
//   with pay:read or driver-settlements:read, and to the driver. Recording and
//   undoing such a payment is the settlements' to allow (driver-settlements:write).
// - Amounts are not masked. What an expense does to a driver's pay
//   (payEffect) needs pay:read, except a driver's own.

export const expenseReadReach = (p: SignedIn) => reachOf(p, SCOPE.expensesRead);
export const expenseWriteReach = (p: SignedIn) => reachOf(p, SCOPE.expensesWrite);

const ownersOf = (row: Pick<ExpenseRow, "driverId">) => ({ driverProfileIds: [row.driverId], truckId: null });

export const canReadExpense = (p: SignedIn, row: Pick<ExpenseRow, "driverId">) =>
  inReach(expenseReadReach(p), ownersOf(row));

export const canWriteExpense = (p: SignedIn, row: Pick<ExpenseRow, "driverId">) =>
  inReach(expenseWriteReach(p), ownersOf(row));

// The driver a :self writer writes as; null for one who reaches every expense.
// undefined: may not write at all (no reach, or a device, or no driver profile).
export function ownDriverOf(p: SignedIn): string | null | undefined {
  const reach = expenseWriteReach(p);
  if (reach.kind === "all") return null;
  if (reach.kind === "own" && reach.driverProfileId !== null) return reach.driverProfileId;
  return undefined;
}

// The list filter: undefined for every expense, a driver for :self, "none".
export function expenseListFilter(p: SignedIn): string | "none" | undefined {
  const reach = expenseReadReach(p);
  if (reach.kind === "all") return undefined;
  if (reach.kind === "own" && reach.driverProfileId !== null) return reach.driverProfileId;
  return "none";
}

// Fields a :self writer may not set.
export const OFFICE_FIELDS = [
  "driverId",
  "chargeTo",
  "billable",
  "loadId",
  "maintenanceId",
  "externalRef",
] as const;

// Whether the caller reads every expense (the summaries on trips and loads).
export const mayReadAllExpenses = (p: SignedIn) => expenseReadReach(p).kind === "all";

// Whether the caller may ask which expenses their drivers are still owed.
export const mayAskOwed = (p: SignedIn) =>
  expenseReadReach(p).kind !== "all" ||
  hasScope(p.scopes, SCOPE.payRead) ||
  hasScope(p.scopes, SCOPE.driverSettlementsRead);

export const mayReview = (p: SignedIn) => hasScope(p.scopes, SCOPE.expensesReview);

// Whether the caller may delete this expense (only a submitted one is, the
// store decides that).
export const mayDeleteExpense = (p: SignedIn, row: ExpenseRow) =>
  hasScope(p.scopes, SCOPE.expensesDelete) || (row.submittedBy === p.principalId && canWriteExpense(p, row));

export type ExpenseView = {
  id: string;
  category: string;
  status: string;
  disposition: "approved" | "partial" | "rejected" | null;
  amount: number;
  approvedAmount: number | null;
  incurredOn: string;
  incurredAt: string | null;
  vendor: string | null;
  notes: string | null;
  paidBy: string;
  paymentRef: string | null;
  chargeTo: string;
  billable: boolean;
  driverId: string | null;
  truckId: string | null;
  trailerId: string | null;
  tripId: string | null;
  loadId: string | null;
  maintenanceId: string | null;
  jurisdiction: string | null;
  fuelType: string | null;
  quantity: number | null;
  unit: string | null;
  unitPrice: number | null;
  odometer: number | null;
  source: string;
  externalRef: string | null;
  documentIds: string[];
  review: { reviewedAt: string; reviewedBy: string; note: string | null } | null;
  resubmission: {
    resubmittedAt: string;
    resubmittedBy: string;
    note: string | null;
    rejectionNote: string | null;
  } | null;
  documentsWaived: { reason: string } | null;
  voided: { reason: string; voidedAt: string; voidedBy: string } | null;
  payEffect: PayEffect | null;
  reimbursement: {
    id: string;
    paidOn: string;
    method: string;
    reference: string | null;
    amount: number;
  } | null;
  submittedBy: string;
  createdAt: string;
  updatedAt: string;
};

const BASE = fields<ExpenseView>()(
  "id",
  "category",
  "status",
  "disposition",
  "amount",
  "approvedAmount",
  "incurredOn",
  "incurredAt",
  "vendor",
  "notes",
  "paidBy",
  "paymentRef",
  "chargeTo",
  "billable",
  "driverId",
  "truckId",
  "trailerId",
  "tripId",
  "loadId",
  "maintenanceId",
  "jurisdiction",
  "fuelType",
  "quantity",
  "unit",
  "unitPrice",
  "odometer",
  "source",
  "externalRef",
  "documentIds",
  "review",
  "resubmission",
  "documentsWaived",
  "voided",
  "submittedBy",
  "createdAt",
  "updatedAt",
);
const PAY = fields<ExpenseView>()("payEffect", "reimbursement");
const PAID_BACK = fields<ExpenseView>()("reimbursement");
const NOTHING = fields<ExpenseView>()();

export function expenseFieldMask(p: SignedIn): FieldSet<ExpenseView> {
  const reach = expenseReadReach(p);
  if (reach.kind === "none") return NOTHING;
  const mask = scopeMask(p.scopes, BASE, [
    { scope: SCOPE.payRead, fields: PAY },
    { scope: SCOPE.driverSettlementsRead, fields: PAID_BACK },
  ]);
  // A driver sees what their own expenses do to their pay.
  if (reach.kind === "own") return new Set([...mask, ...PAY]);
  return mask;
}

const num = (v: string | null) => (v === null ? null : Number(v));

function viewOf(row: ExpenseRecord): ExpenseView {
  return {
    id: row.id,
    category: row.category,
    status: row.status,
    disposition: dispositionOf(row),
    amount: Number(row.amount),
    approvedAmount: num(row.approvedAmount),
    incurredOn: row.incurredOn,
    incurredAt: row.incurredAt?.toISOString() ?? null,
    vendor: row.vendor,
    notes: row.notes,
    paidBy: row.paidBy,
    paymentRef: row.paymentRef,
    chargeTo: row.chargeTo,
    billable: row.billable,
    driverId: row.driverId,
    truckId: row.truckId,
    trailerId: row.trailerId,
    tripId: row.tripId,
    loadId: row.loadId,
    maintenanceId: row.maintenanceId,
    jurisdiction: row.jurisdiction,
    fuelType: row.fuelType,
    quantity: num(row.quantity),
    unit: row.unit,
    unitPrice: num(row.unitPrice),
    odometer: row.odometer,
    source: row.source,
    externalRef: row.externalRef,
    documentIds: row.documentIds,
    review:
      row.reviewedAt && row.reviewedBy
        ? { reviewedAt: row.reviewedAt.toISOString(), reviewedBy: row.reviewedBy, note: row.reviewNote }
        : null,
    resubmission:
      row.resubmittedAt && row.resubmittedBy
        ? {
            resubmittedAt: row.resubmittedAt.toISOString(),
            resubmittedBy: row.resubmittedBy,
            note: row.resubmitNote,
            rejectionNote: row.rejectionNote,
          }
        : null,
    documentsWaived: row.documentsWaivedReason ? { reason: row.documentsWaivedReason } : null,
    voided:
      row.voidedAt && row.voidedBy && row.voidReason
        ? { reason: row.voidReason, voidedAt: row.voidedAt.toISOString(), voidedBy: row.voidedBy }
        : null,
    payEffect: payEffectOf(row),
    reimbursement: row.reimbursement && { ...row.reimbursement, amount: Number(row.reimbursement.amount) },
    submittedBy: row.submittedBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const presentExpense = (p: SignedIn, row: ExpenseRecord) =>
  present(internal(viewOf(row)), expenseFieldMask(p));

// The answer to a write: a caller who may write the expense and not read it (a
// program that only records them, or a driver's token that may write everyone's)
// gets the one it wrote, without its pay effect
// and without what the server fills in from records the caller may not read:
// the driver's trip and equipment, and who carries the cost.
const FILLED_IN: ReadonlySet<string> = new Set(["tripId", "truckId", "trailerId", "chargeTo"]);
const WRITTEN: FieldSet<ExpenseView> = new Set([...BASE].filter((f) => !FILLED_IN.has(f)));
export const presentWrittenExpense = (p: SignedIn, row: ExpenseRecord) =>
  !canReadExpense(p, row) && canWriteExpense(p, row)
    ? present(internal(viewOf(row)), WRITTEN)
    : presentExpense(p, row);

// Expense events go to whoever reads every expense, old and new values masked
// like the expense (payEffect needs pay:read). Drivers hold no events:read.
registerEventVisibility(
  EXPENSE_KIND,
  (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.expensesRead),
);
registerChangeView<ExpenseRecord>(EXPENSE_KIND, {
  view: viewOf,
  mask: (p) => expenseFieldMask(p as SignedIn),
  names: { review: ["review", "disposition"] },
});
