import type { SignedIn } from "../core/auth/principal.js";
import { inReach, reachOf } from "../core/auth/reach.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import type { MinimumPayWorked } from "../minimumPay/statement.js";
import type { DraftLine } from "../settlements/compute.js";
import {
  ESCROW_ACCOUNT_KIND,
  type EscrowAccountRow,
  type EscrowEntryRow,
  PAY_ADJUSTMENT_KIND,
  PAY_DEDUCTION_KIND,
  type PayAdjustmentRow,
  type PayDeductionRow,
  SETTLEMENT_KIND,
  type SettlementRecord,
} from "../settlements/store.js";
import { fields, internal, present } from "./present.js";
import type { FieldSet } from "./types.js";

// Who may see and change driver settlements (decisions ST15, ST16).
// - driver-settlements:read reads every statement, adjustment, recurring
//   deduction and escrow account; driver-settlements:write keeps them.
// - driver-settlements:read:self (drivers) reads the caller's own approved
//   and paid statements, with the rates and revenue lines they show, and their
//   own deductions and escrow balances. A draft is the office's working copy:
//   a driver never sees one, nor the office's internal notes.
// - A statement is the driver's pay, so no pay:read is needed to read one.

export const settlementReadReach = (p: SignedIn) => reachOf(p, SCOPE.driverSettlementsRead);

export const mayWriteSettlements = (p: SignedIn) => hasScope(p.scopes, SCOPE.driverSettlementsWrite);

// The list filter: undefined for every driver, a driver for :self, "none".
export function settlementListFilter(p: SignedIn): string | "none" | undefined {
  const reach = settlementReadReach(p);
  if (reach.kind === "all") return undefined;
  if (reach.kind === "own" && reach.driverProfileId !== null) return reach.driverProfileId;
  return "none";
}

// A driver reads statements of their own driver profile, and of the hired
// drivers settling through them (ST7) the statement is the owner's.
export const canReadDriverPay = (p: SignedIn, driverId: string) =>
  inReach(settlementReadReach(p), { driverProfileIds: [driverId], truckId: null });

export const canReadSettlement = (p: SignedIn, row: Pick<SettlementRecord, "driverId" | "approvedAt">) => {
  const reach = settlementReadReach(p);
  if (reach.kind === "all") return true;
  return row.approvedAt !== null && canReadDriverPay(p, row.driverId);
};

export type SettlementLineView = {
  kind: DraftLine["kind"];
  driverId: string;
  occurredOn: string;
  description: string;
  amount: number | null;
  // Optional deductions: the amount due, of which `amount` was taken.
  due: number | null;
  // What PUT /v1/settlements/{id}/holds takes; drafts only.
  itemKey: string | null;
  tripId: string | null;
  expenseId: string | null;
  adjustmentId: string | null;
  deductionId: string | null;
  carriedFromId: string | null;
  detail: Record<string, unknown> | null;
};

export type SettlementView = {
  id: string;
  number: string | null;
  status: SettlementRecord["status"];
  driverId: string;
  driverName: string;
  periodStart: string;
  periodEnd: string;
  payDate: string;
  driverNotes: string | null;
  internalNotes: string | null;
  earnings: number;
  deductions: number;
  netPay: number;
  carriedOut: number;
  lines: SettlementLineView[];
  held: SettlementLineView[];
  skipped: SettlementLineView[];
  incompleteTripIds: string[];
  perDiem: {
    taxFree: number;
    overLimit: number;
    fromPay: number;
    daysToReview: string[];
    daysWaiting: string[];
    homeMissing: boolean;
    termsIncomplete: boolean;
    tripsNotOver: string[];
  } | null;
  minimumPayDaysMissed: number | null;
  minimumPay: MinimumPayWorked | null;
  escrow: Array<{ id: string; name: string; balance: number }>;
  approved: { at: string; by: string } | null;
  payment: {
    paidOn: string;
    method: NonNullable<SettlementRecord["paidMethod"]>;
    reference: string | null;
    recordedAt: string;
    recordedBy: string;
  } | null;
  createdAt: string;
  updatedAt: string;
};

const SETTLEMENT_ALL = fields<SettlementView>()(
  "id",
  "number",
  "status",
  "driverId",
  "driverName",
  "periodStart",
  "periodEnd",
  "payDate",
  "driverNotes",
  "internalNotes",
  "earnings",
  "deductions",
  "netPay",
  "carriedOut",
  "lines",
  "held",
  "skipped",
  "incompleteTripIds",
  "perDiem",
  "minimumPayDaysMissed",
  "minimumPay",
  "escrow",
  "approved",
  "payment",
  "createdAt",
  "updatedAt",
);
const SETTLEMENT_OWN = new Set([...SETTLEMENT_ALL].filter((f) => f !== "internalNotes" && f !== "held"));
const NOTHING = fields<SettlementView>()();

export function settlementFieldMask(p: SignedIn): FieldSet<SettlementView> {
  const reach = settlementReadReach(p);
  if (reach.kind === "all") return SETTLEMENT_ALL;
  if (reach.kind === "own") return SETTLEMENT_OWN as FieldSet<SettlementView>;
  return NOTHING;
}

const lineView = (l: DraftLine, draft: boolean): SettlementLineView => ({
  kind: l.kind,
  driverId: l.driverId,
  occurredOn: l.occurredOn,
  description: l.description,
  amount: l.amount,
  due: l.due ?? null,
  itemKey: draft ? l.itemKey || null : null,
  tripId: l.tripId,
  expenseId: l.expenseId,
  adjustmentId: l.adjustmentId,
  deductionId: l.deductionId,
  carriedFromId: l.carriedFromId,
  detail: l.detail,
});

export function settlementViewOf(row: SettlementRecord): SettlementView {
  const draft = row.approvedAt === null;
  const w = row.worked;
  return {
    id: row.id,
    number: row.settlementNumber,
    status: row.status,
    driverId: row.driverId,
    driverName: row.driverName,
    periodStart: row.periodStart,
    periodEnd: row.periodEnd,
    payDate: row.payDate,
    driverNotes: row.driverNotes,
    internalNotes: row.internalNotes,
    earnings: w.earnings,
    deductions: w.deductions,
    netPay: w.netPay,
    carriedOut: w.carriedOut,
    lines: w.lines.map((l) => lineView(l, draft)),
    held: w.held.map((l) => lineView(l, draft)),
    skipped: w.skipped.map((l) => lineView(l, draft)),
    incompleteTripIds: w.incomplete,
    perDiem:
      w.perDiem && w.perDiem.method !== "none"
        ? {
            taxFree: w.perDiem.taxFree,
            overLimit: w.perDiem.overLimit,
            fromPay: w.perDiem.fromPay,
            daysToReview: w.perDiem.toReview,
            daysWaiting: w.perDiem.waiting,
            homeMissing: w.perDiem.homeMissing,
            termsIncomplete: w.perDiem.termsIncomplete,
            tripsNotOver: w.perDiem.notOver,
          }
        : null,
    minimumPayDaysMissed: row.minimumPayDaysMissed === null ? null : Number(row.minimumPayDaysMissed),
    minimumPay: w.minimumPay,
    escrow: row.escrow,
    approved:
      row.approvedAt && row.approvedBy ? { at: row.approvedAt.toISOString(), by: row.approvedBy } : null,
    payment:
      row.paidOn && row.paidMethod && row.paidAt && row.paidBy
        ? {
            paidOn: row.paidOn,
            method: row.paidMethod,
            reference: row.paidReference,
            recordedAt: row.paidAt.toISOString(),
            recordedBy: row.paidBy,
          }
        : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const presentSettlement = (p: SignedIn, row: SettlementRecord) =>
  present(internal(settlementViewOf(row)), settlementFieldMask(p));

// Events carry the statement's header only: its lines are on the statement.
const settlementEventView = (row: SettlementRecord) => {
  const v = settlementViewOf(row);
  return {
    number: v.number,
    status: v.status,
    periodStart: v.periodStart,
    periodEnd: v.periodEnd,
    payDate: v.payDate,
    driverNotes: v.driverNotes,
    internalNotes: v.internalNotes,
    minimumPayDaysMissed: v.minimumPayDaysMissed,
    netPay: v.netPay,
    payment: v.payment,
  };
};

export type PayAdjustmentView = {
  id: string;
  driverId: string;
  kind: PayAdjustmentRow["kind"];
  amount: number;
  occurredOn: string;
  note: string;
  reference: string | null;
  settlementId: string | null;
  correctsSettlementId: string | null;
  escrowAccountId: string | null;
  documentId: string | null;
  documentsWaived: { reason: string } | null;
  // The approved statement it is on; null while it waits for one.
  settledOn: { id: string; number: string | null } | null;
  voided: { reason: string; voidedAt: string; voidedBy: string } | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

export function adjustmentViewOf(
  row: PayAdjustmentRow,
  settledOn: { id: string; number: string | null } | null = null,
): PayAdjustmentView {
  return {
    id: row.id,
    driverId: row.driverId,
    kind: row.kind,
    amount: Number(row.amount),
    occurredOn: row.occurredOn,
    note: row.note,
    reference: row.reference,
    settlementId: row.settlementId,
    correctsSettlementId: row.correctsSettlementId,
    escrowAccountId: row.escrowAccountId,
    documentId: row.documentId,
    documentsWaived: row.documentsWaivedReason ? { reason: row.documentsWaivedReason } : null,
    settledOn,
    voided:
      row.voidedAt && row.voidedBy && row.voidReason
        ? { reason: row.voidReason, voidedAt: row.voidedAt.toISOString(), voidedBy: row.voidedBy }
        : null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export type PayDeductionView = {
  id: string;
  driverId: string;
  kind: PayDeductionRow["kind"];
  description: string | null;
  amount: number;
  frequency: PayDeductionRow["frequency"];
  totalAmount: number | null;
  startingPaid: number;
  taken: number;
  remaining: number | null;
  startsOn: string;
  endsOn: string | null;
  leaseReference: string | null;
  escrowAccountId: string | null;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
};

const num = (v: string | null) => (v === null ? null : Number(v));

export function deductionViewOf(
  row: PayDeductionRow,
  balance: { taken: number; remaining: number | null } = {
    taken: 0,
    remaining: row.totalAmount === null ? null : Number(row.totalAmount) - Number(row.startingPaid),
  },
): PayDeductionView {
  return {
    id: row.id,
    driverId: row.driverId,
    kind: row.kind,
    description: row.description,
    amount: Number(row.amount),
    frequency: row.frequency,
    totalAmount: num(row.totalAmount),
    startingPaid: Number(row.startingPaid),
    taken: balance.taken,
    remaining: balance.remaining,
    startsOn: row.startsOn,
    endsOn: row.endsOn,
    leaseReference: row.leaseReference,
    escrowAccountId: row.escrowAccountId,
    archived: row.archivedAt !== null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export type EscrowAccountView = {
  id: string;
  driverId: string;
  name: string;
  targetAmount: number | null;
  minimumAmount: number | null;
  balance: number;
  closedOn: string | null;
  createdAt: string;
};

export const escrowAccountViewOf = (row: EscrowAccountRow, balance: number): EscrowAccountView => ({
  id: row.id,
  driverId: row.driverId,
  name: row.name,
  targetAmount: num(row.targetAmount),
  minimumAmount: num(row.minimumAmount),
  balance,
  closedOn: row.closedOn,
  createdAt: row.createdAt.toISOString(),
});

export type EscrowEntryView = {
  id: string;
  kind: EscrowEntryRow["kind"];
  amount: number;
  occurredOn: string;
  note: string | null;
  settlementId: string | null;
  createdAt: string;
};

export const escrowEntryViewOf = (row: EscrowEntryRow): EscrowEntryView => ({
  id: row.id,
  kind: row.kind,
  amount: Number(row.amount),
  occurredOn: row.occurredOn,
  note: row.note,
  settlementId: row.settlementId,
  createdAt: row.createdAt.toISOString(),
});

// Settlement events, and those of adjustments, deductions, escrow and the pay
// schedule, go to whoever reads every driver's settlements. Drivers hold no
// events:read; they hear of an approved statement by notification.
const readsAll = (p: Parameters<Parameters<typeof registerEventVisibility>[1]>[0]) =>
  p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.driverSettlementsRead);
for (const kind of [
  SETTLEMENT_KIND,
  PAY_ADJUSTMENT_KIND,
  PAY_DEDUCTION_KIND,
  ESCROW_ACCOUNT_KIND,
  "pay_schedule",
])
  registerEventVisibility(kind, readsAll);
registerChangeView<{ paySchedule: unknown }>("pay_schedule", {
  view: (row) => row,
  mask: () => new Set(["paySchedule"]),
});
const EVENT_FIELDS: ReadonlySet<string> = new Set([
  "number",
  "status",
  "periodStart",
  "periodEnd",
  "payDate",
  "driverNotes",
  "internalNotes",
  "minimumPayDaysMissed",
  "netPay",
  "payment",
]);
registerChangeView<SettlementRecord>(SETTLEMENT_KIND, {
  view: settlementEventView,
  mask: () => EVENT_FIELDS,
});
