import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import {
  CARRIER_HELD_CATEGORIES,
  type CarrierLoadTreatment,
  type carrierStatement,
  type carrierStatementExpense,
  type carrierStatementLine,
  type carrierStatementLoad,
  expense,
  invoice,
  invoiceLine,
  invoiceLoad,
  load,
  loadRateItem,
} from "../db/schema/index.js";
import { cents } from "../loads/store.js";
import { sameWords } from "./read.js";

// What recording a statement would do, and what looks wrong on it, worked out
// from the records as they are (docs/design/carrier-statements.md). Nothing
// here writes. In cents.

type Db = Pick<Tx, "select" | "execute">;

export type StatementRow = typeof carrierStatement.$inferSelect;
export type LineRow = typeof carrierStatementLine.$inferSelect;
export type LoadRow = typeof carrierStatementLoad.$inferSelect;
export type CostRow = typeof carrierStatementExpense.$inferSelect;
export type StatementRecord = StatementRow & {
  customerName: string;
  lines: Array<LineRow & { loadNumber: string | null }>;
  loads: LoadRow[];
  costs: CostRow[];
  paymentId: string | null;
};

export const CHECKS = [
  "does_not_add_up",
  "category_missing",
  "not_over_yet",
  "treatment_needed",
  "expenses_exceed_line",
  "expense_unavailable",
  "opening_balance_differs",
  "remaining_balance_differs",
  "share_differs",
  "load_not_found",
  "paid_short",
  "paid_over",
  "not_invoiced",
  "expense_maybe_counted",
  "line_repeated",
] as const;
export type CheckCode = (typeof CHECKS)[number];
export type StatementCheck = {
  code: CheckCode;
  // It can't be recorded until this is put right.
  blocks: boolean;
  lineId: string | null;
  loadId: string | null;
  // By how much, in cents, where there is a how much.
  amount: number | null;
  expenseIds: string[];
};

export type LoadOutcome = {
  loadId: string;
  loadNumber: string;
  // The choice made, or what is done without one; null: someone must choose.
  treatment: CarrierLoadTreatment | null;
  chosen: boolean;
  reason: LoadRow["reason"];
  note: string | null;
  quoted: number;
  // On this statement, and on every recorded one with it.
  paid: number;
  paidInAll: number;
  applied: number;
  onAccount: number;
  shortPaid: number;
  extra: number;
  counted: number;
  // Which invoices the applied and short-paid parts are of.
  invoices: Array<{ invoiceId: string; applied: number; shortPaid: number }>;
};

export type Plan = {
  loads: LoadOutcome[];
  // Per line with a cost: the part its own expenses don't cover.
  toMake: Array<{ line: LineRow; amount: number }>;
  checks: StatementCheck[];
};

const HELD: readonly string[] = CARRIER_HELD_CATEGORIES;
// Money taken off for something bought: an expense.
export const isCost = (l: Pick<LineRow, "kind" | "category" | "amount">) =>
  l.kind === "deduction" && l.category !== null && !HELD.includes(l.category) && cents(l.amount) < 0;

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const rowsOf = async <T>(db: Db, q: ReturnType<typeof sql>) => (await db.execute(q)).rows as T[];

export const loadIdsOf = (lines: LineRow[]) => [
  ...new Set(lines.flatMap((l) => (l.kind === "earning" && l.loadId ? [l.loadId] : []))),
];

// The live invoices of these loads that still owe something, or did.
export async function invoicesOf(db: Pick<Tx, "select">, loadIds: string[]) {
  if (!loadIds.length) return [];
  return db
    .select({ loadId: invoiceLoad.loadId, id: invoice.id, balance: invoice.balance, on: invoice.invoicedOn })
    .from(invoiceLoad)
    .innerJoin(invoice, eq(invoice.id, invoiceLoad.invoiceId))
    .where(and(inArray(invoiceLoad.loadId, loadIds), isNull(invoice.voidedAt)))
    .orderBy(asc(invoice.invoicedOn), asc(invoice.id));
}

// What each load was to pay, and what other recorded statements paid for it.
async function loadFacts(db: Db, loadIds: string[], statementId: string) {
  const quoted = new Map(
    (
      await db
        .select({
          id: load.id,
          number: load.loadNumber,
          total: sql<string>`coalesce(sum(${loadRateItem.amount}), 0)`,
        })
        .from(load)
        .leftJoin(loadRateItem, eq(loadRateItem.loadId, load.id))
        .where(inArray(load.id, loadIds))
        .groupBy(load.id, load.loadNumber)
    ).map((r) => [r.id, r]),
  );
  const before = new Map(
    (
      await rowsOf<{ load_id: string; paid: string }>(
        db,
        sql`select l.load_id, sum(l.amount)::text as paid
          from carrier_statement_line l join carrier_statement s on s.id = l.statement_id
          where l.load_id = any(${sql.param(loadIds)}::uuid[]) and l.kind = 'earning'
            and s.status = 'recorded' and s.id <> ${statementId}
          group by l.load_id`,
      )
    ).map((r) => [r.load_id, cents(r.paid)]),
  );
  const billed = await db
    .select({
      loadId: invoiceLine.loadId,
      invoiceId: invoiceLine.invoiceId,
      amount: sql<string>`sum(${invoiceLine.amount})`,
    })
    .from(invoiceLine)
    .where(inArray(invoiceLine.loadId, loadIds))
    .groupBy(invoiceLine.loadId, invoiceLine.invoiceId);
  return { quoted, before, billed };
}

export async function planOf(db: Db, d: StatementRecord, today: string): Promise<Plan> {
  const checks: StatementCheck[] = [];
  const say = (code: CheckCode, blocks: boolean, more: Partial<StatementCheck> = {}) =>
    checks.push({ code, blocks, lineId: null, loadId: null, amount: null, expenseIds: [], ...more });
  const draft = d.status === "draft";
  const money = !d.historyOnly;

  const off =
    cents(d.openingBalance) +
    sum(d.lines.map((l) => cents(l.amount))) -
    cents(d.netPay) -
    cents(d.closingBalance);
  if (off !== 0) say("does_not_add_up", true, { amount: off });
  if (draft && d.periodEnd > today) say("not_over_yet", true);

  // ---- loads ----
  const loadIds = loadIdsOf(d.lines);
  const loads: LoadOutcome[] = [];
  if (loadIds.length) {
    const { quoted, before, billed } = await loadFacts(db, loadIds, d.id);
    const invoices = draft && money ? await invoicesOf(db, loadIds) : [];
    // A summary invoice's balance is shared by its loads.
    const owed = new Map(invoices.map((i) => [i.id, cents(i.balance)]));
    for (const loadId of loadIds) {
      const facts = quoted.get(loadId);
      const paid = sum(
        d.lines.filter((l) => l.kind === "earning" && l.loadId === loadId).map((l) => cents(l.amount)),
      );
      const kept = d.loads.find((x) => x.loadId === loadId);
      const out: LoadOutcome = {
        loadId,
        loadNumber: facts?.number ?? "",
        treatment: kept?.treatment ?? null,
        chosen: kept !== undefined,
        reason: kept?.reason ?? null,
        note: kept?.note ?? null,
        quoted: cents(facts?.total ?? 0),
        paid,
        paidInAll: paid + (d.status === "void" ? 0 : (before.get(loadId) ?? 0)),
        applied: cents(kept?.applied ?? 0),
        onAccount: cents(kept?.onAccount ?? 0),
        shortPaid: cents(kept?.shortPaid ?? 0),
        extra: cents(kept?.extra ?? 0),
        counted: cents(kept?.counted ?? 0),
        invoices: [],
      };
      if (draft && money) {
        const mine = invoices.filter((i) => i.loadId === loadId);
        const open = mine.filter((i) => (owed.get(i.id) ?? 0) > 0);
        const choice = kept?.treatment;
        if (choice === "counted") out.counted = paid;
        else if (choice === "extra" || paid <= 0) {
          out.extra = paid;
          out.treatment = "extra";
        } else if (!mine.length) {
          out.onAccount = paid;
          out.treatment = choice ?? "apply";
          say("not_invoiced", false, { loadId, amount: paid });
        } else if (!open.length) {
          // Paid already. By an earlier statement, this is a later correction;
          // by anything else, it may be the same money again.
          if (before.has(loadId)) {
            out.extra = paid;
            out.treatment = "extra";
          } else {
            out.treatment = null;
            say("treatment_needed", true, { loadId, amount: paid });
          }
        } else {
          let left = paid;
          for (const i of open) {
            const balance = owed.get(i.id) as number;
            const share = cents(
              billed.find((b) => b.loadId === loadId && b.invoiceId === i.id)?.amount ?? i.balance,
            );
            const due = Math.max(0, Math.min(balance, share));
            const applied = Math.min(left, due);
            const shortPaid = choice === "settle" ? due - applied : 0;
            left -= applied;
            owed.set(i.id, balance - applied - shortPaid);
            if (applied || shortPaid) out.invoices.push({ invoiceId: i.id, applied, shortPaid });
          }
          out.applied = paid - left;
          out.extra = left;
          out.shortPaid = sum(out.invoices.map((i) => i.shortPaid));
          out.treatment = choice ?? "apply";
        }
      }
      loads.push(out);
      const difference = out.paidInAll - out.quoted;
      if (difference !== 0) {
        say(difference < 0 ? "paid_short" : "paid_over", false, { loadId, amount: difference });
      }
    }
  }

  // ---- lines ----
  const toMake: Plan["toMake"] = [];
  const costs = d.lines.filter(isCost);
  for (const l of d.lines) {
    const lineId = l.id;
    if (draft && money && l.category === null) say("category_missing", true, { lineId });
    if (l.kind === "earning" && l.loadId === null && l.freightBill !== null) {
      say("load_not_found", false, { lineId });
    }
    if (l.gross !== null && l.percent !== null) {
      const share = Math.round((cents(l.gross) * Number(l.percent)) / 100);
      const differs = cents(l.amount) - share;
      if (Math.abs(differs) > 1) say("share_differs", false, { lineId, amount: differs });
    }
  }
  if (draft && money) {
    const named = d.costs.flatMap((c) => (c.expenseId ? [c.expenseId] : []));
    const usable = new Map((await usableExpenses(db, { ids: named })).map((e) => [e.id, e]));
    for (const l of costs) {
      const mine = d.costs.filter((c) => c.lineId === l.id);
      const gone = mine.filter((c) => !c.expenseId || !usable.has(c.expenseId));
      if (gone.length) {
        say("expense_unavailable", true, {
          lineId: l.id,
          expenseIds: gone.flatMap((c) => (c.expenseId ? [c.expenseId] : [])),
        });
      }
      const covered = sum(mine.map((c) => cents(usable.get(c.expenseId ?? "")?.amount ?? 0)));
      const left = -cents(l.amount) - covered;
      if (left < 0) say("expenses_exceed_line", true, { lineId: l.id, amount: -left });
      if (left > 0) toMake.push({ line: l, amount: left });
    }
    for (const c of d.costs) {
      if (!costs.some((l) => l.id === c.lineId)) {
        say("expense_unavailable", true, {
          lineId: c.lineId,
          expenseIds: c.expenseId ? [c.expenseId] : [],
        });
      }
    }
    // An expense entered already that looks like the same money.
    if (toMake.length) {
      const near = await usableExpenses(db, { from: dayBefore(d.periodEnd, 30), to: d.periodEnd });
      for (const { line, amount } of toMake) {
        const alike = near.filter(
          (e) =>
            e.category === line.category &&
            cents(e.amount) === amount &&
            !named.includes(e.id) &&
            (!line.occurredOn || !e.incurredOn || within(e.incurredOn, line.occurredOn, 7)),
        );
        if (alike.length) {
          say("expense_maybe_counted", false, {
            lineId: line.id,
            amount,
            expenseIds: alike.map((e) => e.id),
          });
        }
      }
    }
  }

  // ---- against the statements before ----
  if (d.status !== "void") await compareWithEarlier(db, d, say);
  return { loads, toMake, checks: checks.sort((a, b) => Number(b.blocks) - Number(a.blocks)) };
}

const dayBefore = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
const within = (a: string, b: string, days: number) =>
  Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) <= days * 86_400_000;

// Expenses a statement may name, as for bills: the company paid, someone
// decided on it, and no live bill or statement counts it.
async function usableExpenses(
  db: Pick<Tx, "select">,
  by: { ids: string[] } | { from: string; to: string },
): Promise<Array<Pick<typeof expense.$inferSelect, "id" | "category" | "amount" | "incurredOn">>> {
  if ("ids" in by && !by.ids.length) return [];
  return db
    .select({
      id: expense.id,
      category: expense.category,
      amount: expense.amount,
      incurredOn: expense.incurredOn,
    })
    .from(expense)
    .where(
      and(
        "ids" in by
          ? inArray(expense.id, by.ids)
          : and(sql`${expense.incurredOn} between ${by.from}::date and ${by.to}::date`),
        eq(expense.paidBy, "company"),
        inArray(expense.status, ["approved", "rejected"]),
        sql`not exists (select 1 from bill_line b where b.expense_id = ${expense}.id and b.live)`,
        sql`not exists (select 1 from carrier_statement_expense c where c.expense_id = ${expense}.id and c.live)`,
      ),
    )
    .orderBy(asc(expense.incurredOn), asc(expense.id));
}

type Say = (code: CheckCode, blocks: boolean, more?: Partial<StatementCheck>) => void;

async function compareWithEarlier(db: Db, d: StatementRecord, say: Say) {
  const [last] = await rowsOf<{ closing: string }>(
    db,
    sql`select s.closing_balance::text as closing from carrier_statement s
      where ${sameAccount(d)} and s.status = 'recorded' and s.id <> ${d.id} and s.period_end < ${d.periodEnd}::date
      order by s.period_end desc, s.statement_number desc nulls last, s.id desc limit 1`,
  );
  if (last) {
    const differs = cents(d.openingBalance) - cents(last.closing);
    if (differs !== 0) say("opening_balance_differs", false, { amount: differs });
  }
  const running = d.lines.filter((l) => l.remainingBalance !== null);
  const dated = d.lines.filter((l) => l.occurredOn !== null);
  if (!running.length && !dated.length) return;
  const before = await rowsOf<{
    words: string;
    amount: string;
    remaining: string | null;
    occurred_on: string | null;
    freight_bill: string | null;
    account: boolean;
  }>(
    db,
    sql`select l.description as words, l.amount::text as amount, l.remaining_balance::text as remaining,
        l.occurred_on::text as occurred_on, l.freight_bill, (${sameAccount(d)}) as account
      from carrier_statement_line l join carrier_statement s on s.id = l.statement_id
      where s.customer_id = ${d.customerId} and s.status = 'recorded' and s.id <> ${d.id}
        and s.period_end <= ${d.periodEnd}::date and s.period_end > ${d.periodEnd}::date - 400
        and (l.remaining_balance is not null or l.occurred_on = any(${sql.param(dated.map((l) => l.occurredOn))}::date[]))
      order by s.period_end desc, s.id desc, l.position desc`,
  );
  for (const l of running) {
    const was = before.find(
      (b) => b.account && b.remaining !== null && sameWords(b.words) === sameWords(l.description),
    );
    if (!was) continue;
    const differs = cents(l.remainingBalance as string) - (cents(was.remaining as string) + cents(l.amount));
    if (differs !== 0) say("remaining_balance_differs", false, { lineId: l.id, amount: differs });
  }
  for (const l of dated) {
    const again = before.some(
      (b) =>
        b.occurred_on === l.occurredOn &&
        cents(b.amount) === cents(l.amount) &&
        sameWords(b.words) === sameWords(l.description) &&
        (b.freight_bill ?? "") === (l.freightBill ?? ""),
    );
    if (again) say("line_repeated", false, { lineId: l.id, amount: cents(l.amount) });
  }
}

// The statements of one running balance: the same carrier and account.
export const sameAccount = (d: Pick<StatementRow, "customerId" | "accountRef">) =>
  sql`s.customer_id = ${d.customerId} and lower(coalesce(s.account_ref, '')) = lower(${d.accountRef ?? ""})`;

// ---- what it all comes to ----

export type Effects = {
  // Put on invoices, waiting for one, written off, and income with no invoice.
  applied: number;
  onAccount: number;
  shortPaid: number;
  otherIncome: number;
  counted: number;
  expensesNamed: number;
  expensesMade: number;
  costsRefunded: number;
  escrow: number;
  advances: number;
  loans: number;
};

export function effectsOf(d: StatementRecord, plan: Plan): Effects {
  const held = (category: string) =>
    -sum(
      d.lines.filter((l) => l.kind === "deduction" && l.category === category).map((l) => cents(l.amount)),
    );
  const of = (key: "applied" | "onAccount" | "shortPaid" | "extra" | "counted") =>
    sum(plan.loads.map((l) => l[key]));
  const made = d.costs.filter((c) => c.made);
  return {
    applied: of("applied"),
    onAccount: of("onAccount"),
    shortPaid: of("shortPaid"),
    otherIncome:
      of("extra") + sum(d.lines.filter((l) => l.kind === "earning" && !l.loadId).map((l) => cents(l.amount))),
    counted: of("counted"),
    expensesNamed: sum(d.costs.filter((c) => !c.made).map((c) => cents(c.amount))),
    expensesMade: sum(
      d.status === "draft" ? plan.toMake.map((x) => x.amount) : made.map((c) => cents(c.amount)),
    ),
    costsRefunded: sum(
      d.lines
        .filter(
          (l) =>
            l.kind === "deduction" &&
            l.category !== null &&
            !HELD.includes(l.category) &&
            cents(l.amount) > 0,
        )
        .map((l) => cents(l.amount)),
    ),
    escrow: held("escrow"),
    advances: held("advance"),
    loans: held("loan"),
  };
}
