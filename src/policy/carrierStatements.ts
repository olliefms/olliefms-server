import { expectedBy, type StatementLoad } from "../carrierStatements/loads.js";
import { effectsOf, type StatementCheck, type StatementRecord } from "../carrierStatements/plan.js";
import type { ReadLine } from "../carrierStatements/read.js";
import { CARRIER_STATEMENT_KIND, type StatementDetail } from "../carrierStatements/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import { registerEventVisibility } from "../events/policy.js";
import { cents } from "../loads/store.js";

// Who may see a carrier's statements: revenue-settlements:read, which reaches
// every record and its money, as for payments. Writes need
// revenue-settlements:write (the routes); recording one approves the expenses
// it makes with no more than that, since the carrier took the money already.

export const canReadStatements = (p: SignedIn) => hasScope(p.scopes, SCOPE.revenueSettlementsRead);

const num = (v: string | null) => (v === null ? null : Number(v));
const iso = (d: Date | null) => d?.toISOString() ?? null;
const dollars = (n: number) => n / 100;

export function presentCheck(c: StatementCheck) {
  return { ...c, amount: c.amount === null ? null : dollars(c.amount) };
}

export function presentStatementRow(s: StatementRecord) {
  const of = (kind: string) =>
    dollars(s.lines.filter((l) => l.kind === kind).reduce((n, l) => n + cents(l.amount), 0));
  return {
    id: s.id,
    status: s.status,
    customerId: s.customerId,
    customerName: s.customerName,
    statementNumber: s.statementNumber,
    accountRef: s.accountRef,
    truckId: s.truckId,
    periodEnd: s.periodEnd,
    openingBalance: Number(s.openingBalance),
    earnings: of("earning"),
    deductions: of("deduction"),
    netPay: Number(s.netPay),
    closingBalance: Number(s.closingBalance),
    paidOn: s.paidOn,
    paymentReference: s.paymentReference,
    escrowBalance: num(s.escrowBalance),
    ytdEarnings: num(s.ytdEarnings),
    notes: s.notes,
    documentId: s.documentId,
    historyOnly: s.historyOnly,
    paymentId: s.paymentId,
    recorded: s.recordedAt ? { at: s.recordedAt.toISOString(), by: s.recordedBy ?? "" } : null,
    voided: s.voidedAt
      ? { at: s.voidedAt.toISOString(), by: s.voidedBy ?? "", reason: s.voidReason ?? "" }
      : null,
    createdBy: s.createdBy,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
  };
}

export function presentStatement({ record: s, plan }: StatementDetail) {
  const effects = effectsOf(s, plan);
  return {
    ...presentStatementRow(s),
    lines: s.lines.map((l) => ({
      id: l.id,
      kind: l.kind,
      category: l.category,
      categorySource: l.categorySource,
      description: l.description,
      amount: Number(l.amount),
      occurredOn: l.occurredOn,
      freightBill: l.freightBill,
      loadId: l.loadId,
      loadNumber: l.loadNumber,
      truckId: l.truckId,
      gross: num(l.gross),
      percent: num(l.percent),
      originalBalance: num(l.originalBalance),
      remainingBalance: num(l.remainingBalance),
      expenses: s.costs
        .filter((c) => c.lineId === l.id && c.expenseId !== null)
        .map((c) => ({ expenseId: c.expenseId as string, amount: Number(c.amount), made: c.made })),
    })),
    loads: plan.loads.map(({ invoices: _invoices, ...l }) => ({
      ...l,
      quoted: dollars(l.quoted),
      paid: dollars(l.paid),
      paidInAll: dollars(l.paidInAll),
      difference: dollars(l.paidInAll - l.quoted),
      applied: dollars(l.applied),
      onAccount: dollars(l.onAccount),
      shortPaid: dollars(l.shortPaid),
      extra: dollars(l.extra),
      counted: dollars(l.counted),
    })),
    effects: Object.fromEntries(Object.entries(effects).map(([k, n]) => [k, dollars(n)])) as {
      [K in keyof typeof effects]: number;
    },
    checks: plan.checks.map(presentCheck),
  };
}

export const presentReadLine = (l: ReadLine) => ({ ...l });

export function presentStatementLoad(l: StatementLoad) {
  return {
    loadId: l.id,
    loadNumber: l.loadNumber,
    customerRef: l.customerRef,
    customerId: l.customerId,
    customerName: l.customerName,
    deliveredAt: iso(l.doneAt),
    quoted: l.quoted,
    paid: l.paid,
    difference: l.paid === null ? null : dollars(cents(l.paid) - cents(l.quoted)),
    state: l.state,
    expectedBy: l.paid === null && l.doneAt ? iso(expectedBy(l.doneAt)) : null,
    statementIds: l.statementIds,
  };
}

registerEventVisibility(
  CARRIER_STATEMENT_KIND,
  (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.revenueSettlementsRead),
);
