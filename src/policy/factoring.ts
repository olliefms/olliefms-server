import { hasScope, SCOPE } from "../core/auth/scopes.js";
import { registerEventVisibility } from "../events/policy.js";
import {
  CUSTOMER_FACTORING_KIND,
  ENTRY_KIND,
  type EntryRow,
  FACTOR_KIND,
  type FactorRow,
  SCHEDULE_KIND,
  type ScheduleRecord,
} from "../factoring/store.js";

// Who may see factoring (factors and their terms, customers' factoring and
// notices, schedules, the factor ledger): revenue-settlements:read, like the
// rest of receivables (src/policy/receivables.ts). Writes need
// revenue-settlements:write (the routes).

const iso = (d: Date | null) => d?.toISOString() ?? null;

export function presentFactor(f: FactorRow) {
  return {
    id: f.id,
    name: f.name,
    remitTo: {
      name: f.remitName,
      line1: f.remitLine1,
      line2: f.remitLine2,
      city: f.remitCity,
      state: f.remitState,
      postalCode: f.remitPostalCode,
      country: f.remitCountry,
    },
    email: f.email,
    phone: f.phone,
    portalUrl: f.portalUrl,
    module: f.module,
    sends: f.sends,
    advanceRate: Number(f.advanceRate),
    feePercent: Number(f.feePercent),
    reservePercent: Number(f.reservePercent),
    recourseDays: f.recourseDays,
    isDefault: f.isDefault,
    notes: f.notes,
    archivedAt: iso(f.archivedAt),
    createdAt: f.createdAt.toISOString(),
    updatedAt: f.updatedAt.toISOString(),
  };
}

export function presentSchedule(s: ScheduleRecord) {
  return {
    id: s.id,
    factorId: s.factorId,
    factorName: s.factorName,
    number: s.scheduleNumber,
    status: s.status,
    invoices: s.invoices.map((i) => ({
      invoiceId: i.invoiceId,
      invoiceNumber: i.invoiceNumber,
      customerId: i.customerId,
      customerName: i.customerName,
      amount: i.amount,
      rejected: i.rejected
        ? { at: i.rejected.at.toISOString(), by: i.rejected.by, reason: i.rejected.reason }
        : null,
    })),
    total: s.total,
    submitted: s.submittedAt
      ? {
          at: s.submittedAt.toISOString(),
          by: s.submittedBy ?? "",
          method: s.submitMethod ?? "portal",
          reference: s.submitReference,
        }
      : null,
    submitError: s.submitError,
    funded: s.fundedAt
      ? {
          on: s.fundedOn ?? "",
          at: s.fundedAt.toISOString(),
          by: s.fundedBy ?? "",
          deposit: Number(s.deposit ?? 0),
        }
      : null,
    pdf: s.pdf ? `/v1/factoring/schedules/${s.id}/pdf` : null,
    notes: s.notes,
    createdBy: s.createdBy,
    createdAt: s.createdAt.toISOString(),
  };
}

export function presentEntry(e: EntryRow) {
  const amount = Number(e.amount);
  return {
    id: e.id,
    factorId: e.factorId,
    kind: e.kind,
    amount,
    // What it does to what the factor holds for the fleet: a reversal counts
    // the other way.
    signedAmount: e.reversesId ? -amount : amount,
    entryOn: e.entryOn,
    invoiceId: e.invoiceId,
    scheduleId: e.scheduleId,
    reversesId: e.reversesId,
    reference: e.externalRef,
    note: e.note,
    createdBy: e.createdBy,
    createdAt: e.createdAt.toISOString(),
  };
}

for (const kind of [FACTOR_KIND, CUSTOMER_FACTORING_KIND, SCHEDULE_KIND, ENTRY_KIND]) {
  registerEventVisibility(
    kind,
    (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.revenueSettlementsRead),
  );
}
