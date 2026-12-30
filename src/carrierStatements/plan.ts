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
  "settle_unclear",
  "load_of_another",
  "expenses_exceed_line",
  "expense_unavailable",
  "opening_balance_differs",
  "remaining_balance_differs",
  "share_differs",
  "load_not_found",
  "paid_short",
  "paid_over",
  "not_invoiced",
  "payment_maybe_counted",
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
  // On a draft, what someone chose, whatever comes of it.
  choice: CarrierLoadTreatment | null;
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

// The live invoices of these loads, the oldest first.
export async function invoicesOf(db: Pick<Tx, "select">, loadIds: string[]) {
  if (!loadIds.length) return [];
  return db
    .select({ loadId: invoiceLoad.loadId, id: invoice.id, balance: invoice.balance, total: invoice.total })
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
          customerId: load.customerId,
          total: sql<string>`coalesce(sum(${loadRateItem.amount}), 0)`,
        })
        .from(load)
        .leftJoin(loadRateItem, eq(loadRateItem.loadId, load.id))
        .where(inArray(load.id, loadIds))
        .groupBy(load.id)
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
  return { quoted, before };
}

type InvoiceFacts = {
  id: string;
  balance: number;
  // More than one load is on it.
  shared: boolean;
  // Less what statements put on it, by load.
  due: Map<string, number>;
  billed: Map<string, number>;
  // What lowered its balance is all from statements, so `due` is certain.
  certain: boolean;
};

// Of payment p, what is on no invoice and wasn't given back.
const UNAPPLIED = sql`case when p.voided_at is null then p.amount else 0 end
  - coalesce((select sum(a.amount) from payment_application a
      where a.payment_id = p.id and a.reversed_at is null), 0)
  - coalesce((select sum(r.amount) from payment_refund r
      where r.payment_id = p.id and r.reversed_at is null), 0)`;

// Where these loads' invoices stand: what each load still owes on each, as far
// as statements tell, and money recorded some other way.
async function moneyFacts(db: Db, d: StatementRecord, loadIds: string[]) {
  const ours = await invoicesOf(db, loadIds);
  // The other loads on those invoices, and their invoices.
  const all = new Set(loadIds);
  if (ours.length) {
    const on = await db
      .select({ loadId: invoiceLoad.loadId })
      .from(invoiceLoad)
      .where(inArray(invoiceLoad.invoiceId, [...new Set(ours.map((i) => i.id))]));
    for (const l of on) all.add(l.loadId);
  }
  const ids = [...all];
  const invoices = await invoicesOf(db, ids);
  const invoiceIds = [...new Set(invoices.map((i) => i.id))];
  const billed = await db
    .select({
      loadId: invoiceLine.loadId,
      invoiceId: invoiceLine.invoiceId,
      amount: sql<string>`sum(${invoiceLine.amount})`,
    })
    .from(invoiceLine)
    .where(inArray(invoiceLine.loadId, ids))
    .groupBy(invoiceLine.loadId, invoiceLine.invoiceId);
  // Money on them that came some other way, and when it was entered.
  const hand = await rowsOf<{ invoice_id: string; amount: string; at: string }>(
    db,
    sql`select a.invoice_id, a.amount::text as amount, extract(epoch from a.created_at)::text as at
      from payment_application a join payment p on p.id = a.payment_id
      where a.invoice_id = any(${sql.param(invoiceIds)}::uuid[]) and a.reversed_at is null
        and p.voided_at is null and p.carrier_statement_id is null`,
  );
  const earlier = sql`s.period_end <= ${d.periodEnd}::date`;
  const statements = new Map(
    (
      await rowsOf<{
        load_id: string;
        put: string;
        seen: string;
        covered: boolean;
        covered_at: string | null;
        waiting: boolean;
      }>(
        db,
        sql`select x.load_id, sum(x.put)::text as put, sum(x.seen)::text as seen,
            bool_or(x.covered) as covered, bool_or(x.waiting) as waiting,
            extract(epoch from max(x.at) filter (where x.covered))::text as covered_at
          from (
            select c.load_id, s.recorded_at as at, c.applied + c.on_account + c.short_paid as put,
              case when ${earlier} then c.counted else 0 end as seen,
              ${earlier} and c.applied + c.on_account + c.counted > 0 as covered,
              c.applied + c.on_account > 0 and exists (select 1 from payment p
                where p.carrier_statement_id = s.id and ${UNAPPLIED}
                  -- More than was left for loads with no invoice: some was taken off one.
                  > case when c.on_account > 0 then 0 else
                    (select sum(o.on_account) from carrier_statement_load o where o.statement_id = s.id) end) as waiting
            from carrier_statement_load c join carrier_statement s on s.id = c.statement_id
            where c.load_id = any(${sql.param(ids)}::uuid[]) and s.status = 'recorded'
              and not s.history_only and s.id <> ${d.id}
            union all
            select l.load_id, max(s.recorded_at), 0, sum(l.amount), sum(l.amount) > 0, false
            from carrier_statement_line l join carrier_statement s on s.id = l.statement_id
            where l.load_id = any(${sql.param(ids)}::uuid[]) and l.kind = 'earning'
              and s.status = 'recorded' and s.history_only and s.id <> ${d.id} and ${earlier}
            group by l.load_id
          ) x group by x.load_id`,
      )
    ).map((r) => [
      r.load_id,
      {
        put: cents(r.put),
        seen: cents(r.seen),
        covered: r.covered,
        coveredAt: Number(r.covered_at ?? 0),
        waiting: r.waiting,
      },
    ]),
  );

  const facts = new Map<string, InvoiceFacts>();
  const downBy = new Map(invoices.map((i) => [i.id, cents(i.total) - cents(i.balance)]));
  const from = new Map<string, number>();
  for (const loadId of ids) {
    const mine = invoices.filter((i) => i.loadId === loadId);
    const shares = mine.map((i) =>
      cents(billed.find((b) => b.loadId === loadId && b.invoiceId === i.id)?.amount ?? 0),
    );
    // First where money came in, then the oldest: a statement's credit may
    // still wait to be applied.
    let left = statements.get(loadId)?.put ?? 0;
    const put = mine.map((i, k) => {
      const n = Math.max(0, Math.min(left, shares[k] as number, downBy.get(i.id) as number));
      left -= n;
      return n;
    });
    for (const [k, i] of mine.entries()) {
      const more = Math.max(0, Math.min(left, (shares[k] as number) - (put[k] as number)));
      left -= more;
      const n = (put[k] as number) + more;
      const f = facts.get(i.id) ?? {
        id: i.id,
        balance: cents(i.balance),
        shared: false,
        due: new Map<string, number>(),
        billed: new Map<string, number>(),
        certain: false,
      };
      f.shared = f.due.size > 0;
      f.due.set(loadId, (shares[k] as number) - n);
      f.billed.set(loadId, shares[k] as number);
      facts.set(i.id, f);
      from.set(i.id, (from.get(i.id) ?? 0) + n);
    }
  }
  for (const f of facts.values()) f.certain = from.get(f.id) === downBy.get(f.id);
  const of = (loadId: string) =>
    invoices.filter((i) => i.loadId === loadId).map((i) => facts.get(i.id) as InvoiceFacts);
  return {
    invoicesOf: of,
    // An earlier statement paid for the load: more money is a correction.
    covered: (loadId: string) => statements.get(loadId)?.covered ?? false,
    // A statement's money for the load is still on account.
    waiting: (loadId: string) => statements.get(loadId)?.waiting ?? false,
    // Its invoices took money recorded some other way that no earlier
    // statement has spoken of: this one may be the same money.
    maybeTwice: (loadId: string) => {
      const mine = of(loadId);
      const others = new Set(mine.flatMap((f) => [...f.due.keys()]));
      const came = hand.filter((h) => mine.some((f) => f.id === h.invoice_id));
      // What was there when an earlier statement paid the load was asked about then.
      const since = statements.get(loadId)?.coveredAt ?? 0;
      return (
        came.some((h) => Number(h.at) > since) &&
        sum(came.map((h) => cents(h.amount))) > sum([...others].map((id) => statements.get(id)?.seen ?? 0))
      );
    },
  };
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
    const { quoted, before } = await loadFacts(db, loadIds, d.id);
    const books = draft && money ? await moneyFacts(db, d, loadIds) : null;
    // A summary invoice's balance is shared by its loads.
    const owed = new Map(
      loadIds.flatMap((id) => (books?.invoicesOf(id) ?? []).map((f) => [f.id, f.balance] as const)),
    );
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
        choice: draft ? (kept?.treatment ?? null) : null,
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
      if (draft && facts && facts.customerId !== d.customerId) say("load_of_another", true, { loadId });
      if (books) {
        const mine = books.invoicesOf(loadId);
        const open = mine.filter((f) => (owed.get(f.id) ?? 0) > 0);
        const choice = kept?.treatment;
        const ask = (code: "treatment_needed" | "settle_unclear") => {
          out.treatment = null;
          say(code, true, { loadId, amount: paid });
        };
        if (choice === "counted") out.counted = paid;
        else if (choice === "extra" || paid <= 0) {
          out.extra = paid;
          out.treatment = "extra";
        } else if (!mine.length) {
          out.onAccount = paid;
          out.treatment = choice ?? "apply";
          say("not_invoiced", false, { loadId, amount: paid });
        } else if (books.maybeTwice(loadId) && (!choice || !open.length)) ask("treatment_needed");
        else if (!open.length) {
          // Paid already. By an earlier statement, this is a later correction;
          // by anything else, it may be the same money again.
          if (books.covered(loadId)) {
            out.extra = paid;
            out.treatment = "extra";
          } else ask("treatment_needed");
        } else if (
          choice === "settle" &&
          (books.waiting(loadId) || open.some((f) => f.shared && !f.certain))
        ) {
          // What is short would be a guess, and another load's money may go.
          ask("settle_unclear");
        } else if (!choice && books.waiting(loadId)) {
          // Its own money may be what the invoice waits for, and this a correction.
          ask("treatment_needed");
        } else {
          let left = paid;
          const parts: LoadOutcome["invoices"] = [];
          for (const f of open) {
            const balance = owed.get(f.id) as number;
            // Someone who says apply knows better than an uncertain sum.
            const mine = f.certain || !choice ? f.due.get(loadId) : f.billed.get(loadId);
            const due = f.shared ? Math.max(0, Math.min(balance, mine ?? 0)) : balance;
            const applied = Math.min(left, due);
            const shortPaid = choice === "settle" ? due - applied : 0;
            left -= applied;
            if (applied || shortPaid) parts.push({ invoiceId: f.id, applied, shortPaid });
          }
          if (!choice && (left > 0 || books.covered(loadId)) && open.some((f) => f.shared && !f.certain)) {
            ask("treatment_needed");
          } else {
            for (const x of parts) {
              owed.set(x.invoiceId, (owed.get(x.invoiceId) as number) - x.applied - x.shortPaid);
            }
            out.invoices = parts;
            out.applied = paid - left;
            out.extra = left;
            out.shortPaid = sum(parts.map((x) => x.shortPaid));
            out.treatment = choice ?? "apply";
          }
        }
      }
      loads.push(out);
      const difference = out.paidInAll - out.quoted;
      if (difference !== 0) {
        say(difference < 0 ? "paid_short" : "paid_over", false, { loadId, amount: difference });
      }
    }
  }

  // A payment entered by hand, on no invoice, for just this money.
  if (draft && money && loads.some((l) => l.applied + l.onAccount > 0)) {
    const amounts = [cents(d.netPay), ...loads.map((l) => l.paid)].filter((n) => n > 0);
    const [alike] = await rowsOf<{ n: string }>(
      db,
      sql`select p.amount::text as n from payment p
        where p.customer_id = ${d.customerId} and p.voided_at is null and p.carrier_statement_id is null
          and p.received_on between ${d.periodEnd}::date - 30 and ${d.periodEnd}::date + 30
          and p.amount = any(${sql.param(amounts.map((n) => (n / 100).toFixed(2)))}::numeric[])
          and ${UNAPPLIED} > 0 limit 1`,
    );
    if (alike) say("payment_maybe_counted", false, { amount: cents(alike.n) });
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
  // The words are read once each: there may be tens of thousands of lines.
  const left = new Map<string, number>();
  const seen = new Set<string>();
  const key = (on: string | null, n: number, words: string, bill: string | null) =>
    JSON.stringify([on, n, words, bill ?? ""]);
  for (const b of before) {
    const words = sameWords(b.words);
    if (b.account && b.remaining !== null && !left.has(words)) left.set(words, cents(b.remaining));
    if (b.occurred_on !== null) seen.add(key(b.occurred_on, cents(b.amount), words, b.freight_bill));
  }
  for (const l of running) {
    const was = left.get(sameWords(l.description));
    if (was === undefined) continue;
    const differs = cents(l.remainingBalance as string) - (was + cents(l.amount));
    if (differs !== 0) say("remaining_balance_differs", false, { lineId: l.id, amount: differs });
  }
  for (const l of dated) {
    if (seen.has(key(l.occurredOn, cents(l.amount), sameWords(l.description), l.freightBill))) {
      say("line_repeated", false, { lineId: l.id, amount: cents(l.amount) });
    }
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

const NOTHING: Effects = {
  applied: 0,
  onAccount: 0,
  shortPaid: 0,
  otherIncome: 0,
  counted: 0,
  expensesNamed: 0,
  expensesMade: 0,
  costsRefunded: 0,
  escrow: 0,
  advances: 0,
  loans: 0,
};

export function effectsOf(d: StatementRecord, plan: Plan): Effects {
  if (d.historyOnly) return NOTHING;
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
