import type { SignedIn } from "../core/auth/principal.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import { registerEventVisibility } from "../events/policy.js";
import { STATEMENT_KIND } from "../receivables/statement.js";
import {
  type AdjustmentRow,
  COLLECTION_NOTE_KIND,
  type CollectionNoteRow,
  PAYMENT_KIND,
  type PaymentRecord,
} from "../receivables/store.js";

// Who may see receivables (payments received, adjustments, collection notes,
// aging, statements): revenue-settlements:read, which reaches every record
// (owner, fleet manager and billing hold it). Writes need
// revenue-settlements:write (the routes). An invoice's own balance is on the
// invoice, masked by rates:read like its total (src/policy/invoices.ts).

export const canReadReceivables = (p: SignedIn) => hasScope(p.scopes, SCOPE.revenueSettlementsRead);

const iso = (d: Date | null) => d?.toISOString() ?? null;

export function presentAdjustment(a: AdjustmentRow & { invoiceNumber?: string }) {
  return {
    id: a.id,
    invoiceId: a.invoiceId,
    ...(a.invoiceNumber !== undefined ? { invoiceNumber: a.invoiceNumber } : {}),
    paymentId: a.paymentId,
    kind: a.kind,
    reason: a.reason,
    note: a.note,
    amount: Number(a.amount),
    adjustedOn: a.adjustedOn,
    createdBy: a.createdBy,
    createdAt: a.createdAt.toISOString(),
    reversed: a.reversedAt
      ? { at: a.reversedAt.toISOString(), by: a.reversedBy ?? "", reason: a.reverseReason }
      : null,
  };
}

export function presentPayment(row: PaymentRecord) {
  return {
    id: row.id,
    customerId: row.customerId,
    customerName: row.customerName,
    method: row.method,
    reference: row.reference,
    receivedOn: row.receivedOn,
    amount: Number(row.amount),
    unapplied: row.unapplied / 100,
    notes: row.notes,
    documentId: row.documentId,
    shortcut: row.shortcut,
    carrierStatementId: row.carrierStatementId,
    applications: row.applications.map((a) => ({
      id: a.id,
      invoiceId: a.invoiceId,
      invoiceNumber: a.invoiceNumber,
      amount: Number(a.amount),
      appliedOn: a.appliedOn,
      createdBy: a.createdBy,
      createdAt: a.createdAt.toISOString(),
      reversed: a.reversedAt
        ? { at: a.reversedAt.toISOString(), by: a.reversedBy ?? "", reason: a.reverseReason }
        : null,
    })),
    adjustments: row.adjustments.map(presentAdjustment),
    refunds: row.refunds.map((r) => ({
      id: r.id,
      amount: Number(r.amount),
      refundedOn: r.refundedOn,
      reference: r.reference,
      note: r.note,
      createdBy: r.createdBy,
      createdAt: r.createdAt.toISOString(),
      reversed: r.reversedAt
        ? { at: r.reversedAt.toISOString(), by: r.reversedBy ?? "", reason: null }
        : null,
    })),
    voided: row.voidedAt
      ? { at: row.voidedAt.toISOString(), by: row.voidedBy ?? "", reason: row.voidReason ?? "" }
      : null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function presentCollectionNote(n: CollectionNoteRow) {
  return {
    id: n.id,
    invoiceId: n.invoiceId,
    note: n.note,
    contact: n.contact,
    promisedOn: n.promisedOn,
    followUpOn: n.followUpOn,
    createdBy: n.createdBy,
    createdAt: iso(n.createdAt) ?? "",
  };
}

// Payments, collection notes and statements are shown to whoever reads
// receivables.
for (const kind of [PAYMENT_KIND, COLLECTION_NOTE_KIND, STATEMENT_KIND]) {
  registerEventVisibility(
    kind,
    (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.revenueSettlementsRead),
  );
}
