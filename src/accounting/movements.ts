import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import {
  bill,
  billLine,
  billPayment,
  billPaymentApplication,
  carrierStatement,
  carrierStatementExpense,
  carrierStatementLine,
  carrierStatementLoad,
  customer,
  driver,
  driverReimbursement,
  type ExpenseCategory,
  escrowAccount,
  escrowEntry,
  expense,
  factorEntry,
  factoringSchedule,
  factoringScheduleInvoice,
  invoice,
  invoiceAdjustment,
  invoiceLine,
  invoiceLoad,
  type LineBasis,
  payAdjustment,
  payment,
  paymentApplication,
  paymentRefund,
  type RateItemType,
  reimbursedExpense,
  settlement,
  settlementLine,
  trip,
  vendor,
} from "../db/schema/index.js";
import { cents } from "../loads/store.js";
import { type RuleKey, ruleDef } from "./chart.js";

// What each money record should have posted, worked out from the record as it
// is now (decision AC3). Nothing here writes: src/accounting/post.ts compares
// this with what is posted and posts the difference. A movement has a key that
// stays the same while the record lives, a day, and lines that balance on each
// basis. Money that came off later (a voided invoice, a reversed application)
// is a movement of its own on the day it came off, which is how receivables'
// own "as of a day" reports count it.

type Db = Pick<Tx, "select">;

export const SOURCE_KINDS = [
  "invoice",
  "payment",
  "invoice_adjustment",
  "expense",
  "settlement",
  "pay_adjustment",
  "escrow_entry",
  "factor_entry",
  "bill",
  "bill_payment",
  "carrier_statement",
  "driver_reimbursement",
  // The accruals of a close (AC8): made by src/accounting/close.ts, not here.
  "accounting_close",
] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export type Dims = {
  customerId?: string | null;
  driverId?: string | null;
  truckId?: string | null;
  trailerId?: string | null;
  tripId?: string | null;
  loadId?: string | null;
  factorId?: string | null;
  vendorId?: string | null;
};
// The account is the one the rule names, or accountId when a person chose it
// on the record itself.
// asOf: it undoes what another record posted on that day, so it goes to the
// account the rule named then, and stays when that day is in the books and the
// movement's own is before them.
export type MovementLine = Dims & { cents: number; basis: LineBasis; asOf?: string | undefined } & (
    | { rule: RuleKey; accountId?: undefined }
    | { rule: null; accountId: string }
  );
export type Movement = { key: string; on: string; memo: string; lines: MovementLine[] };

// Balance-sheet rules kept for what happened before the books start.
const keptAtOpening = (rule: RuleKey | null) => rule !== null && ruleDef(rule).opening === true;

export const negated = (lines: MovementLine[]): MovementLine[] =>
  lines.map((l) => ({ ...l, cents: -l.cents }));

const later = (a: string, b: string) => (a > b ? a : b);

// A carrier's statement, the payment made with it and the expenses it made
// count on the accrual basis on their own days, and on the cash basis from the
// day the carrier's money came: not at all while it hasn't. A statement that
// came to nothing is never paid, so its last day it is. A refund is money of
// its own and keeps its day.
type CashDay = Pick<typeof carrierStatement.$inferSelect, "paidOn" | "netPay" | "periodEnd">;
function whenPaid(s: CashDay, movements: Movement[]): Movement[] {
  const from = s.paidOn ?? (cents(s.netPay) === 0 ? s.periodEnd : null);
  return movements.flatMap((m) => {
    const cashOn = from === null ? null : m.on > s.periodEnd ? later(m.on, from) : from;
    if (cashOn === m.on || /^(un)?refund:/.test(m.key)) return [m];
    const on = (basis: "accrual" | "cash") =>
      m.lines.filter((l) => l.basis === "both" || l.basis === basis).map((l) => ({ ...l, basis }));
    return [
      { ...m, lines: on("accrual") },
      ...(cashOn === null ? [] : [{ ...m, key: `${m.key}:cash`, on: cashOn, lines: on("cash") }]),
    ];
  });
}

// Splits an amount over weights to the cent, the largest remainders first.
export function prorate(amount: number, weights: number[]): number[] {
  const total = weights.reduce((a, b) => a + b, 0);
  if (total === 0) return weights.map((_, i) => (i === 0 ? amount : 0));
  const exact = weights.map((w) => (amount * w) / total);
  const out = exact.map(Math.floor);
  let left = amount - out.reduce((a, b) => a + b, 0);
  const order = exact
    .map((x, i) => [x - Math.floor(x), i] as const)
    .sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, i] of order) {
    if (left <= 0) break;
    out[i] = (out[i] as number) + 1;
    left -= 1;
  }
  return out;
}

// What happened before the books start keeps only the balances it left, against
// opening balance equity, as one movement on the day before (AC7).
export function atOpening(movements: Movement[], startsOn: string, dayBefore: string): Movement[] {
  const out = movements.filter((m) => m.on >= startsOn);
  const sums = new Map<string, MovementLine>();
  for (const m of movements) {
    if (m.on >= startsOn) continue;
    for (const l of m.lines) {
      if (!keptAtOpening(l.rule) && !(l.asOf && l.asOf >= startsOn)) continue;
      const { cents: n, ...rest } = l;
      const key = JSON.stringify([
        rest.rule,
        rest.basis,
        rest.customerId ?? null,
        rest.driverId ?? null,
        rest.truckId ?? null,
        rest.trailerId ?? null,
        rest.tripId ?? null,
        rest.loadId ?? null,
        rest.factorId ?? null,
        rest.vendorId ?? null,
        rest.asOf ?? null,
      ]);
      const was = sums.get(key);
      if (was) was.cents += n;
      else sums.set(key, { ...l });
    }
  }
  const kept = [...sums.values()].filter((l) => l.cents !== 0);
  if (!kept.length) return out;
  const equity: MovementLine[] = [];
  for (const basis of ["both", "accrual", "cash"] as const) {
    const sum = kept.filter((l) => l.basis === basis).reduce((a, l) => a + l.cents, 0);
    if (sum !== 0) equity.push({ rule: "opening_equity", cents: -sum, basis });
  }
  return [{ key: "opening", on: dayBefore, memo: "Opening balance", lines: [...kept, ...equity] }, ...out];
}

type Loader = (db: Db, ids: string[], dayOf: (at: Date) => string) => Promise<Map<string, Movement[]>>;

const invoiceNumbers = async (db: Db, ids: string[]) =>
  new Map(
    ids.length
      ? (
          await db
            .select({ id: invoice.id, number: invoice.invoiceNumber })
            .from(invoice)
            .where(inArray(invoice.id, ids))
        ).map((r) => [r.id, r.number])
      : [],
  );

// Issued: receivable against revenue by line type. Voided: the same, undone.
const invoices: Loader = async (db, ids, dayOf) => {
  const rows = await db.select().from(invoice).where(inArray(invoice.id, ids));
  const lines = await db
    .select()
    .from(invoiceLine)
    .where(inArray(invoiceLine.invoiceId, ids))
    .orderBy(invoiceLine.invoiceId, invoiceLine.position);
  const out = new Map<string, Movement[]>();
  for (const i of rows) {
    const customerId = i.customerId;
    const issued: MovementLine[] = [
      { rule: "ar", cents: cents(i.total), basis: "accrual", customerId },
      ...lines
        .filter((l) => l.invoiceId === i.id)
        .map((l) => ({
          rule: `revenue.${l.type}` as const,
          cents: -cents(l.amount),
          basis: "accrual" as const,
          customerId,
          loadId: l.loadId,
        })),
    ];
    const movements = [
      { key: "issue", on: i.invoicedOn, memo: `Invoice ${i.invoiceNumber}, ${i.billToName}`, lines: issued },
    ];
    if (i.voidedAt) {
      movements.push({
        key: "void",
        on: later(dayOf(i.voidedAt), i.invoicedOn),
        memo: `Invoice ${i.invoiceNumber} voided`,
        lines: negated(issued),
      });
    }
    out.set(i.id, movements);
  }
  return out;
};

// Received: money in (or, paid to a factor, less owed to it) against the
// customer's credit. Applied: the credit against the receivable; on the cash
// basis, against revenue in the invoice's own proportions (AC10).
const payments: Loader = async (db, ids, dayOf) => {
  const rows = await db.select().from(payment).where(inArray(payment.id, ids));
  const apps = await db
    .select()
    .from(paymentApplication)
    .where(inArray(paymentApplication.paymentId, ids))
    .orderBy(paymentApplication.id);
  const refunds = await db
    .select()
    .from(paymentRefund)
    .where(inArray(paymentRefund.paymentId, ids))
    .orderBy(paymentRefund.id);
  const invoiceIds = [...new Set(apps.map((a) => a.invoiceId))];
  const numbers = await invoiceNumbers(db, invoiceIds);
  const lines = invoiceIds.length
    ? await db
        .select()
        .from(invoiceLine)
        .where(inArray(invoiceLine.invoiceId, invoiceIds))
        .orderBy(invoiceLine.invoiceId, invoiceLine.position)
    : [];
  // Each invoice's applications before one of these, whoever paid: its lines
  // are paid off together, to the cent, over all of them.
  const everApplied = invoiceIds.length
    ? await db
        .select({
          id: paymentApplication.id,
          invoiceId: paymentApplication.invoiceId,
          amount: paymentApplication.amount,
        })
        .from(paymentApplication)
        .where(inArray(paymentApplication.invoiceId, invoiceIds))
    : [];
  const factors = await factorsOf(
    db,
    apps
      .filter((a) => rows.find((r) => r.id === a.paymentId)?.method === "paid_to_factor")
      .map((a) => a.invoiceId),
  );
  const statementIds = rows.flatMap((p) => (p.carrierStatementId ? [p.carrierStatementId] : []));
  const statements = statementIds.length
    ? await db.select().from(carrierStatement).where(inArray(carrierStatement.id, statementIds))
    : [];
  const out = new Map<string, Movement[]>();
  for (const p of rows) {
    const customerId = p.customerId;
    const amount = cents(p.amount);
    const mine = apps.filter((a) => a.paymentId === p.id);
    const toFactor = p.method === "paid_to_factor";
    const factorId = mine.map((a) => factors.get(a.invoiceId)).find((f) => f !== undefined);
    const what = `${toFactor ? "Paid to factor" : "Payment"}${p.reference ? ` ${p.reference}` : ""}`;
    const received: MovementLine[] = [
      {
        // With a carrier's statement: the money comes as part of its net pay.
        rule: toFactor ? "factor" : p.carrierStatementId ? "carrier_clearing" : "bank",
        cents: amount,
        basis: "both",
        customerId,
        ...(factorId ? { factorId } : {}),
      },
      { rule: "customer_credit", cents: -amount, basis: "both", customerId },
    ];
    const movements: Movement[] = [{ key: "receive", on: p.receivedOn, memo: what, lines: received }];
    if (p.voidedAt) {
      movements.push({
        key: "void",
        on: later(dayOf(p.voidedAt), p.receivedOn),
        memo: `${what} voided`,
        lines: negated(received),
      });
    }
    for (const a of mine) {
      const n = cents(a.amount);
      const billed = lines.filter((l) => l.invoiceId === a.invoiceId);
      const weights = billed.map((l) => cents(l.amount));
      const earlier = everApplied
        .filter((x) => x.invoiceId === a.invoiceId && x.id < a.id)
        .reduce((sum, x) => sum + cents(x.amount), 0);
      const paidBefore = prorate(earlier, weights);
      const shares = prorate(earlier + n, weights).map((x, i) => x - (paidBefore[i] as number));
      const applied: MovementLine[] = [
        { rule: "customer_credit", cents: n, basis: "both", customerId },
        { rule: "ar", cents: -n, basis: "accrual", customerId },
        ...billed.map((l, i) => ({
          rule: `revenue.${l.type}` as const,
          cents: -(shares[i] as number),
          basis: "cash" as const,
          customerId,
          loadId: l.loadId,
        })),
      ];
      const memo = `${what} applied to invoice ${numbers.get(a.invoiceId) ?? ""}`;
      movements.push({ key: `apply:${a.id}`, on: a.appliedOn, memo, lines: applied });
      if (a.reversedAt) {
        movements.push({
          key: `unapply:${a.id}`,
          on: later(dayOf(a.reversedAt), a.appliedOn),
          memo: `${memo}, taken off`,
          lines: negated(applied),
        });
      }
    }
    for (const r of refunds.filter((x) => x.paymentId === p.id)) {
      const n = cents(r.amount);
      const refunded: MovementLine[] = [
        { rule: "customer_credit", cents: n, basis: "both", customerId },
        { rule: "bank", cents: -n, basis: "both", customerId },
      ];
      movements.push({ key: `refund:${r.id}`, on: r.refundedOn, memo: `${what} refunded`, lines: refunded });
      if (r.reversedAt) {
        movements.push({
          key: `unrefund:${r.id}`,
          on: later(dayOf(r.reversedAt), r.refundedOn),
          memo: `Refund of ${what.toLowerCase()} reversed`,
          lines: negated(refunded),
        });
      }
    }
    const statement = statements.find((s) => s.id === p.carrierStatementId);
    out.set(p.id, statement ? whenPaid(statement, movements) : movements);
  }
  return out;
};

// The factor that bought each invoice, by its funded schedule.
async function factorsOf(db: Db, invoiceIds: string[]): Promise<Map<string, string>> {
  if (!invoiceIds.length) return new Map();
  const rows = await db
    .select({ invoiceId: factoringScheduleInvoice.invoiceId, factorId: factoringSchedule.factorId })
    .from(factoringScheduleInvoice)
    .innerJoin(factoringSchedule, eq(factoringSchedule.id, factoringScheduleInvoice.scheduleId))
    .where(
      and(
        inArray(factoringScheduleInvoice.invoiceId, invoiceIds),
        isNotNull(factoringSchedule.fundedAt),
        sql`${factoringScheduleInvoice.rejectedAt} is null`,
      ),
    );
  return new Map(rows.map((r) => [r.invoiceId, r.factorId]));
}

// A short pay, discount or write-off: less receivable, no money. The cash
// basis never counted the revenue, so it counts nothing here.
const adjustments: Loader = async (db, ids, dayOf) => {
  const rows = await db
    .select({ a: invoiceAdjustment, customerId: invoice.customerId, number: invoice.invoiceNumber })
    .from(invoiceAdjustment)
    .innerJoin(invoice, eq(invoice.id, invoiceAdjustment.invoiceId))
    .where(inArray(invoiceAdjustment.id, ids));
  const loads = rows.length
    ? await db
        .select()
        .from(invoiceLoad)
        .where(
          inArray(
            invoiceLoad.invoiceId,
            rows.map((r) => r.a.invoiceId),
          ),
        )
    : [];
  const out = new Map<string, Movement[]>();
  for (const { a, customerId, number } of rows) {
    const n = cents(a.amount);
    const on = loads.filter((l) => l.invoiceId === a.invoiceId);
    const loadId = on.length === 1 ? (on[0]?.loadId ?? null) : null;
    const lines: MovementLine[] = [
      { rule: a.kind, cents: n, basis: "accrual", customerId, loadId },
      { rule: "ar", cents: -n, basis: "accrual", customerId },
    ];
    const memo = `Invoice ${number}: ${a.kind.replace("_", " ")} (${a.reason.replaceAll("_", " ")})`;
    const movements: Movement[] = [{ key: "adjust", on: a.adjustedOn, memo, lines }];
    if (a.reversedAt) {
      movements.push({
        key: "reverse",
        on: later(dayOf(a.reversedAt), a.adjustedOn),
        memo: `${memo}, reversed`,
        lines: negated(lines),
      });
    }
    out.set(a.id, movements);
  }
  return out;
};

// A reviewed expense: the fleet's part to its category, the driver's part to
// their next statement (the pay effects of src/expenses/store.ts), against
// what the company or the driver paid. A driver's own cost is not the fleet's.
// What a driver paid for the fleet is spent on the cash basis when their
// statement is paid, not before.
const expenses: Loader = async (db, ids) => {
  const rows = await db.select().from(expense).where(inArray(expense.id, ids));
  // Made by a carrier's statement: the carrier took it from its pay.
  const makers = await db
    .select({ expenseId: carrierStatementExpense.expenseId, s: carrierStatement })
    .from(carrierStatementExpense)
    .innerJoin(carrierStatement, eq(carrierStatement.id, carrierStatementExpense.statementId))
    .where(and(inArray(carrierStatementExpense.expenseId, ids), eq(carrierStatementExpense.made, true)));
  const out = new Map<string, Movement[]>();
  for (const e of rows) {
    if (e.status !== "approved" && e.status !== "rejected") continue;
    const dims: Dims = {
      driverId: e.driverId,
      truckId: e.truckId,
      trailerId: e.trailerId,
      tripId: e.tripId,
      loadId: e.loadId,
    };
    const total = cents(e.amount);
    const approved = e.approvedAmount === null ? 0 : cents(e.approvedAmount);
    const category: RuleKey = `expense.${e.category}`;
    const lines: MovementLine[] = [];
    if (e.paidBy === "company") {
      // With no driver there is nobody to charge: the company bore it all.
      const fleet = e.driverId === null ? total : e.chargeTo === "fleet" ? approved : 0;
      lines.push(
        { rule: category, cents: fleet, basis: "both", ...dims },
        { rule: "driver_clearing", cents: total - fleet, basis: "both", ...dims },
        { rule: "company_paid", cents: -total, basis: "both", ...dims },
      );
    } else if (e.chargeTo === "fleet" && e.driverId === null) {
      // Whoever paid it, no statement will pay them back: it is owed like a
      // purchase on account.
      lines.push(
        { rule: category, cents: approved, basis: "both", ...dims },
        { rule: "company_paid", cents: -approved, basis: "both", ...dims },
      );
    } else if (e.chargeTo === "fleet") {
      lines.push(
        { rule: category, cents: approved, basis: "accrual", ...dims },
        { rule: "driver_clearing", cents: -approved, basis: "accrual", ...dims },
      );
    }
    const kept = lines.filter((l) => l.cents !== 0);
    if (!kept.length) continue;
    const memo = `${e.category.replace("_", " ")}${e.vendor ? `, ${e.vendor}` : ""}${e.paymentRef ? ` (${e.paymentRef})` : ""}`;
    const movements: Movement[] = [
      { key: "expense", on: e.incurredOn, memo: memo.charAt(0).toUpperCase() + memo.slice(1), lines: kept },
    ];
    const by = makers.find((m) => m.expenseId === e.id);
    out.set(e.id, by ? whenPaid(by.s, movements) : movements);
  }
  return out;
};

// A payment outside a statement that paid a driver back, recorded for the books:
// it clears what the expenses put to settle, and on the cash basis the costs
// are spent that day, as when a statement pays them. One kept out of the books
// posts nothing, and its expenses stay to settle.
const reimbursements: Loader = async (db, ids) => {
  const rows = await db
    .select({ r: driverReimbursement, x: expense, amount: reimbursedExpense.amount })
    .from(driverReimbursement)
    .innerJoin(reimbursedExpense, eq(reimbursedExpense.reimbursementId, driverReimbursement.id))
    .innerJoin(expense, eq(expense.id, reimbursedExpense.expenseId))
    .where(
      and(
        inArray(driverReimbursement.id, ids),
        eq(driverReimbursement.inBooks, true),
        isNull(driverReimbursement.undoneAt),
      ),
    )
    .orderBy(reimbursedExpense.expenseId);
  const out = new Map<string, Movement[]>();
  for (const id of ids) {
    const mine = rows.filter((row) => row.r.id === id);
    const r = mine[0]?.r;
    if (!r) continue;
    const lines = mine.flatMap(({ x, amount }): MovementLine[] => {
      const dims: Dims = {
        driverId: x.driverId,
        truckId: x.truckId,
        trailerId: x.trailerId,
        tripId: x.tripId,
        loadId: x.loadId,
      };
      return [
        { rule: "driver_clearing", cents: cents(amount), basis: "accrual", ...dims },
        { rule: `expense.${x.category}`, cents: cents(amount), basis: "cash", ...dims },
      ];
    });
    lines.push({ rule: "bank", cents: -cents(r.amount), basis: "both", driverId: r.driverId });
    out.set(id, [
      {
        key: "pay",
        on: r.paidOn,
        memo: `Driver reimbursed${r.reference ? ` (${r.reference})` : ""}`,
        lines,
      },
    ]);
  }
  return out;
};

const PAY_CLASSES = ["company", "owner_operator", "lease_purchase"] as const;
const payRule = (classification: string): RuleKey =>
  `driver_pay.${(PAY_CLASSES as readonly string[]).includes(classification) ? (classification as (typeof PAY_CLASSES)[number]) : "company"}`;

// An approved statement: each line against what the driver is owed, on the day
// its period ends. On the cash basis the same lines count on the day it is
// paid (or its period's end when it came to nothing). A carried balance is
// already in what the driver owes.
const settlements: Loader = async (db, ids) => {
  const rows = await db
    .select()
    .from(settlement)
    .where(and(inArray(settlement.id, ids), isNotNull(settlement.approvedAt)));
  const lines = await db
    .select({
      l: settlementLine,
      classification: driver.classification,
      truckId: trip.truckId,
      deductionKind: sql<string | null>`${settlementLine.detail} ->> 'deductionKind'`,
      adjustmentKind: sql<string | null>`${settlementLine.detail} ->> 'adjustmentKind'`,
      category: expense.category,
      expenseTruckId: expense.truckId,
    })
    .from(settlementLine)
    .innerJoin(driver, eq(driver.id, settlementLine.driverId))
    .leftJoin(trip, eq(trip.id, settlementLine.tripId))
    .leftJoin(expense, eq(expense.id, settlementLine.expenseId))
    .where(inArray(settlementLine.settlementId, ids))
    .orderBy(settlementLine.settlementId, settlementLine.position);
  const out = new Map<string, Movement[]>();
  for (const s of rows) {
    const accrual: MovementLine[] = [];
    const cash: MovementLine[] = [];
    let owed = 0;
    for (const r of lines.filter((x) => x.l.settlementId === s.id)) {
      const n = cents(r.l.amount);
      if (n === 0 || r.l.kind === "carried_balance") continue;
      owed += n;
      const dims: Dims = {
        driverId: r.l.driverId,
        tripId: r.l.tripId,
        truckId: r.truckId ?? r.expenseTruckId ?? null,
      };
      const rule = ruleOfLine(r);
      accrual.push({ rule, cents: n, basis: "accrual", ...dims });
      cash.push({
        rule: r.l.kind === "reimbursement" && r.category ? `expense.${r.category}` : rule,
        cents: n,
        basis: "cash",
        ...dims,
      });
    }
    const payable = (basis: LineBasis): MovementLine[] =>
      owed === 0 ? [] : [{ rule: "driver_payable", cents: -owed, basis, driverId: s.driverId }];
    const name = `Statement ${s.settlementNumber}`;
    const movements: Movement[] = [];
    if (accrual.length) {
      movements.push({
        key: "approve",
        on: s.periodEnd,
        memo: name,
        lines: [...accrual, ...payable("accrual")],
      });
    }
    const net = cents(s.netPay ?? 0);
    const cashOn = s.paidOn ?? (net === 0 ? s.periodEnd : null);
    if (cash.length && cashOn) {
      movements.push({
        key: "cash",
        on: cashOn,
        memo: `${name}, cash basis`,
        lines: [...cash, ...payable("cash")],
      });
    }
    if (s.paidOn && net !== 0) {
      movements.push({
        key: "pay",
        on: s.paidOn,
        memo: `${name} paid${s.paidReference ? ` (${s.paidReference})` : ""}`,
        lines: [
          { rule: "driver_payable", cents: net, basis: "both", driverId: s.driverId },
          { rule: "bank", cents: -net, basis: "both", driverId: s.driverId },
        ],
      });
    }
    out.set(s.id, movements);
  }
  return out;
};

function ruleOfLine(r: {
  l: typeof settlementLine.$inferSelect;
  classification: string;
  deductionKind: string | null;
  adjustmentKind: string | null;
}): RuleKey {
  switch (r.l.kind) {
    case "trip_pay":
    case "per_diem_excess":
    case "minimum_pay":
    case "minimum_pay_credit":
      return payRule(r.classification);
    case "per_diem":
      return "driver_per_diem";
    case "reimbursement":
    case "expense_deduction":
      return "driver_clearing";
    case "adjustment":
      if (r.adjustmentKind === "escrow_withdrawal") return "escrow";
      if (r.adjustmentKind === "advance") return "driver_advances";
      if (r.adjustmentKind === "chargeback") return "driver_deduction.chargeback";
      if (r.adjustmentKind === "other_deduction") return "driver_deduction.other";
      return payRule(r.classification);
    case "deduction":
      if (r.deductionKind === "loan") return "driver_loans";
      if (r.deductionKind === "escrow_deposit") return "escrow";
      return `driver_deduction.${r.deductionKind ?? "other"}` as RuleKey;
    default:
      throw new Error(`settlement line ${r.l.kind} has no rule`);
  }
}

// An advance is money handed to the driver, repaid by the statement that
// takes it back. Other adjustments count when a statement does.
const advances: Loader = async (db, ids) => {
  const rows = await db
    .select()
    .from(payAdjustment)
    .where(and(inArray(payAdjustment.id, ids), eq(payAdjustment.kind, "advance")));
  const out = new Map<string, Movement[]>();
  for (const a of rows) {
    if (a.voidedAt) continue;
    const n = cents(a.amount);
    out.set(a.id, [
      {
        key: "advance",
        on: a.occurredOn,
        memo: `Driver advance${a.reference ? ` ${a.reference}` : ""}`,
        lines: [
          { rule: "driver_advances", cents: n, basis: "both", driverId: a.driverId },
          { rule: "bank", cents: -n, basis: "both", driverId: a.driverId },
        ],
      },
    ]);
  }
  return out;
};

// Escrow the office posts by hand: interest the fleet pays, and a balance held
// before OllieFMS kept it. Deposits and withdrawals come with statements.
const escrowEntries: Loader = async (db, ids) => {
  const rows = await db
    .select({ e: escrowEntry, driverId: escrowAccount.driverId, name: escrowAccount.name })
    .from(escrowEntry)
    .innerJoin(escrowAccount, eq(escrowAccount.id, escrowEntry.accountId))
    .where(and(inArray(escrowEntry.id, ids), inArray(escrowEntry.kind, ["interest", "opening"])));
  const out = new Map<string, Movement[]>();
  for (const { e, driverId, name } of rows) {
    const n = cents(e.amount);
    out.set(e.id, [
      {
        key: e.kind,
        on: e.occurredOn,
        memo: `Escrow ${name}: ${e.kind === "interest" ? "interest" : "opening balance"}`,
        lines: [
          {
            rule: e.kind === "interest" ? "escrow_interest" : "opening_equity",
            cents: n,
            basis: "both",
            driverId,
          },
          { rule: "escrow", cents: -n, basis: "both", driverId },
        ],
      },
    ]);
  }
  return out;
};

// The factor account is what the fleet owes the factor less what the factor
// holds for it (AC11). An advance is borrowed; the debtor paying the factor
// repays it (the payments above); a reserve release is the rest coming back.
// Fees taken from a funding come off the deposit, later ones off the reserve.
// A reserve held and a chargeback move no money of their own: the first is
// part of the invoice still owed, the second is the factor taking its advance
// out of what it holds, both already inside the one balance.
const factorEntries: Loader = async (db, ids) => {
  const rows = await db
    .select({ e: factorEntry, customerId: invoice.customerId, number: invoice.invoiceNumber })
    .from(factorEntry)
    .leftJoin(invoice, eq(invoice.id, factorEntry.invoiceId))
    .where(inArray(factorEntry.id, ids));
  const out = new Map<string, Movement[]>();
  for (const { e, customerId, number } of rows) {
    const n = cents(e.amount) * (e.reversesId ? -1 : 1);
    const pair = ((): [RuleKey, RuleKey] | null => {
      switch (e.kind) {
        case "advance":
        case "reserve_release":
          return ["bank", "factor"];
        case "fee":
          return ["factoring_fee", "bank"];
        case "other_fee":
          return ["factoring_fee", e.scheduleId ? "bank" : "factor"];
        case "chargeback_fee":
          return ["factoring_fee", "factor"];
        case "repurchase":
          return ["factor", "bank"];
        default:
          return null;
      }
    })();
    if (!pair) continue;
    const dims: Dims = { factorId: e.factorId, customerId };
    out.set(e.id, [
      {
        key: "entry",
        on: e.entryOn,
        memo: `Factor ${e.kind.replaceAll("_", " ")}${number ? `, invoice ${number}` : ""}${e.reversesId ? ", reversed" : ""}`,
        lines: [
          { rule: pair[0], cents: n, basis: "both", ...dims },
          { rule: pair[1], cents: -n, basis: "both", ...dims },
        ],
      },
    ]);
  }
  return out;
};

// What each line of a bill was for: the account it names, or, for an expense
// in the books already, the unpaid purchases that expense went to on its day.
const costOf = (l: typeof billLine.$inferSelect, vendorId: string) => {
  const dims = {
    vendorId,
    truckId: l.truckId,
    trailerId: l.trailerId,
    tripId: l.tripId,
    loadId: l.loadId,
  };
  return l.accountId
    ? { ...dims, rule: null, accountId: l.accountId }
    : { ...dims, rule: "company_paid" as const, asOf: l.expenseOn ?? undefined };
};

// Billed: what it was for against what the vendor is owed, on the accrual
// basis (AP2). Voided: the same, undone.
const bills: Loader = async (db, ids, dayOf) => {
  const rows = await db
    .select({ b: bill, name: vendor.name })
    .from(bill)
    .innerJoin(vendor, eq(vendor.id, bill.vendorId))
    .where(inArray(bill.id, ids));
  const lines = await db
    .select()
    .from(billLine)
    .where(inArray(billLine.billId, ids))
    .orderBy(billLine.billId, billLine.position);
  const out = new Map<string, Movement[]>();
  for (const { b, name } of rows) {
    const vendorId = b.vendorId;
    const billed: MovementLine[] = [
      ...lines
        .filter((l) => l.billId === b.id)
        .map((l) => ({ ...costOf(l, vendorId), cents: cents(l.amount), basis: "accrual" as const })),
      { rule: "ap", cents: -cents(b.total), basis: "accrual", vendorId },
    ];
    const memo = `Bill ${b.billNumber}, ${name}`;
    const movements: Movement[] = [{ key: "bill", on: b.billedOn, memo, lines: billed }];
    if (b.voidedAt) {
      movements.push({
        key: "void",
        on: later(dayOf(b.voidedAt), b.billedOn),
        memo: `${memo}, voided`,
        lines: negated(billed),
      });
    }
    out.set(b.id, movements);
  }
  return out;
};

// Paid: less owed against the account it came from; on the cash basis, what
// the bills were for in their own proportions, as revenue is (AC10). A
// vendor's credit is the same with the account it takes back.
const billPayments: Loader = async (db, ids, dayOf) => {
  const rows = await db
    .select({ p: billPayment, name: vendor.name })
    .from(billPayment)
    .innerJoin(vendor, eq(vendor.id, billPayment.vendorId))
    .where(inArray(billPayment.id, ids));
  const mine = await db
    .select()
    .from(billPaymentApplication)
    .where(inArray(billPaymentApplication.paymentId, ids))
    .orderBy(billPaymentApplication.id);
  const billIds = [...new Set(mine.map((a) => a.billId))];
  const lines = billIds.length
    ? await db
        .select()
        .from(billLine)
        .where(inArray(billLine.billId, billIds))
        .orderBy(billLine.billId, billLine.position)
    : [];
  const out = new Map<string, Movement[]>();
  for (const { p, name } of rows) {
    const vendorId = p.vendorId;
    const n = cents(p.amount);
    const paid: MovementLine[] = [
      { rule: "ap", cents: n, basis: "accrual", vendorId },
      p.accountId
        ? { rule: null, accountId: p.accountId, cents: -n, basis: "both", vendorId }
        : { rule: "bank", cents: -n, basis: "both", vendorId },
    ];
    for (const a of mine.filter((x) => x.paymentId === p.id)) {
      const billed = lines.filter((l) => l.billId === a.billId);
      paid.push(
        ...billed.map((l, i) => ({
          ...costOf(l, vendorId),
          cents: a.shares[i] ?? 0,
          basis: "cash" as const,
        })),
      );
    }
    const memo = `${p.method === "vendor_credit" ? "Credit from" : "Paid"} ${name}${p.reference ? ` (${p.reference})` : ""}`;
    const movements: Movement[] = [{ key: "pay", on: p.paidOn, memo, lines: paid }];
    if (p.voidedAt) {
      movements.push({
        key: "void",
        on: later(dayOf(p.voidedAt), p.paidOn),
        memo: `${memo}, voided`,
        lines: negated(paid),
      });
    }
    out.set(p.id, movements);
  }
  return out;
};

// A carrier's statement, recorded: what it came to is owed by the carrier
// (carrier_clearing) until it pays. What paid invoices, or waits on account, is
// the payment made with it. The rest is here: income with no invoice, costs
// (each is an expense, so this only takes it out of what is unpaid), refunds of
// costs, and what the carrier holds, advanced or takes for a loan.
const carrierStatements: Loader = async (db, ids, dayOf) => {
  const rows = await db
    .select({ s: carrierStatement, name: customer.name })
    .from(carrierStatement)
    .innerJoin(customer, eq(customer.id, carrierStatement.customerId))
    .where(inArray(carrierStatement.id, ids));
  const lines = await db
    .select()
    .from(carrierStatementLine)
    .where(inArray(carrierStatementLine.statementId, ids))
    .orderBy(carrierStatementLine.statementId, carrierStatementLine.position);
  const loads = await db
    .select()
    .from(carrierStatementLoad)
    .where(inArray(carrierStatementLoad.statementId, ids))
    .orderBy(carrierStatementLoad.statementId, carrierStatementLoad.loadId);
  const costs = await db
    .select()
    .from(carrierStatementExpense)
    .where(inArray(carrierStatementExpense.statementId, ids))
    .orderBy(carrierStatementExpense.id);
  const out = new Map<string, Movement[]>();
  for (const { s, name } of rows) {
    if (!s.recordedAt || s.historyOnly) continue;
    const customerId = s.customerId;
    const mine = lines.filter((l) => l.statementId === s.id);
    const posted: MovementLine[] = [];
    const post = (rule: RuleKey, n: number, dims: Dims = {}, asOf?: string) => {
      if (n === 0) return;
      posted.push({ rule, cents: n, basis: "both", customerId, ...dims, ...(asOf ? { asOf } : {}) });
      posted.push({ rule: "carrier_clearing", cents: -n, basis: "both", customerId });
    };
    const income = (l: (typeof mine)[number], n: number) =>
      post(`revenue.${(l.category ?? "other") as RateItemType}`, -n, {
        loadId: l.loadId,
        truckId: l.truckId,
      });
    post("opening_equity", -cents(s.openingAdjustment));
    for (const l of mine) {
      const n = cents(l.amount);
      const about: Dims = { loadId: l.loadId, truckId: l.truckId ?? s.truckId };
      if (l.kind === "earning") {
        if (l.loadId === null) income(l, n);
      } else if (l.category === "escrow") post("carrier_escrow", -n, about);
      else if (l.category === "loan") post("carrier_loan", -n, about);
      else if (l.category === "advance") post("company_paid", -n, about);
      else if (n > 0) post(`expense.${l.category as ExpenseCategory}`, -n, about);
      else {
        for (const e of costs.filter((x) => x.lineId === l.id)) {
          post("company_paid", cents(e.amount), about, e.expenseOn);
        }
      }
    }
    for (const a of loads.filter((x) => x.statementId === s.id)) {
      // Paid before: the bank had it then, and this payment is for the rest.
      post("bank", -cents(a.counted), { loadId: a.loadId });
      const extra = cents(a.extra);
      if (extra === 0) continue;
      const earned = mine.filter((l) => l.kind === "earning" && l.loadId === a.loadId);
      const all = earned.reduce((sum, l) => sum + cents(l.amount), 0);
      const up = earned.filter((l) => cents(l.amount) > 0);
      if (extra === all) for (const l of earned) income(l, cents(l.amount));
      else {
        const shares = prorate(
          extra,
          up.map((l) => cents(l.amount)),
        );
        for (const [i, l] of up.entries()) income(l, shares[i] as number);
      }
    }
    const memo = `Statement from ${name}, ${s.periodEnd}${s.statementNumber ? ` (${s.statementNumber})` : ""}`;
    const paid: MovementLine[] = [
      { rule: "bank", cents: cents(s.netPay), basis: "both", customerId },
      { rule: "carrier_clearing", cents: -cents(s.netPay), basis: "both", customerId },
    ];
    const movements: Movement[] = [];
    if (posted.length) movements.push({ key: "record", on: s.periodEnd, memo, lines: posted });
    if (s.paidOn && cents(s.netPay) !== 0) {
      movements.push({ key: "pay", on: s.paidOn, memo: `${memo}, paid`, lines: paid });
    }
    if (s.voidedAt) {
      for (const m of [...movements]) {
        movements.push({
          key: `void_${m.key}`,
          on: later(dayOf(s.voidedAt), m.on),
          memo: `${m.memo}, voided`,
          lines: negated(m.lines),
        });
      }
    }
    out.set(s.id, whenPaid(s, movements));
  }
  return out;
};

const LOADERS: Record<Exclude<SourceKind, "accounting_close">, Loader> = {
  invoice: invoices,
  payment: payments,
  invoice_adjustment: adjustments,
  expense: expenses,
  settlement: settlements,
  pay_adjustment: advances,
  escrow_entry: escrowEntries,
  factor_entry: factorEntries,
  bill: bills,
  bill_payment: billPayments,
  carrier_statement: carrierStatements,
  driver_reimbursement: reimbursements,
};

// What these records of one kind should have posted. A record that is gone, or
// that posts nothing, is absent.
export const movementsOf = (
  db: Db,
  kind: Exclude<SourceKind, "accounting_close">,
  ids: string[],
  dayOf: (at: Date) => string,
) => (ids.length ? LOADERS[kind](db, ids, dayOf) : Promise.resolve(new Map<string, Movement[]>()));
