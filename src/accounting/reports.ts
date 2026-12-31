import { type SQL, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import {
  type AccountType,
  type BookBasis,
  carrierStatement,
  expense,
  factorEntry,
  loadStop,
  payAdjustment,
  payment,
  settlement,
  settlementLine,
  trip,
  tripStop,
} from "../db/schema/index.js";
import { payEffectOf } from "../expenses/store.js";
import { fleetZone } from "../fleet/common.js";
import { dayEnd, dayStart } from "../fleet/days.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { localDay } from "../ifta/distance.js";
import { cents } from "../loads/store.js";
import type { RuleKey } from "./chart.js";
import { prorate } from "./movements.js";
import type { BookRow } from "./post.js";

// Reports, worked out from the entries when asked (AC13). Amounts are in
// dollars. A balance is shown the way its kind of account normally runs:
// debits positive for assets and expenses, credits positive for the rest.
// Profit of the years before is added to retained earnings here and never
// posted (AC16), so a change to an old open year needs no closing entry redone.

type Db = Pick<Tx, "select" | "execute">;

const dollars = (n: number) => n / 100;
export const DEBIT_NORMAL: readonly AccountType[] = ["asset", "expense"];
const natural = (type: AccountType, n: number) => (DEBIT_NORMAL.includes(type) ? n : n === 0 ? 0 : -n);
const onBasis = (basis: BookBasis) => sql`l.basis in ('both', ${basis})`;
const total = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

// The first day of the fiscal year a day is in.
export function fiscalYearStart(day: string, startMonth: number): string {
  const year = Number(day.slice(0, 4)) - (Number(day.slice(5, 7)) < startMonth ? 1 : 0);
  return `${String(year).padStart(4, "0")}-${String(startMonth).padStart(2, "0")}-01`;
}

type AccountSum = { id: string; number: string; name: string; type: AccountType; cents: number };

async function sums(db: Db, where: SQL, basis: BookBasis): Promise<AccountSum[]> {
  const res = await db.execute(sql`
    select a.id, a.number, a.name, a.type, sum(l.amount)::text as amount
    from ledger_line l join ledger_entry e on e.id = l.entry_id join ledger_account a on a.id = l.account_id
    where ${onBasis(basis)} and ${where}
    group by a.id, a.number, a.name, a.type order by a.number`);
  return (res.rows as Array<Record<string, string>>).map((r) => ({
    id: r.id as string,
    number: r.number as string,
    name: r.name as string,
    type: r.type as AccountType,
    cents: cents(r.amount ?? 0),
  }));
}

async function retainedAccount(db: Db): Promise<AccountSum> {
  const res = await db.execute(sql`
    select a.id, a.number, a.name, a.type from posting_rule r join ledger_account a on a.id = r.account_id
    where r.key = 'retained_earnings' order by r.effective_from limit 1`);
  const r = res.rows[0] as Record<string, string> | undefined;
  if (!r) throw new Error("no retained earnings account");
  return { id: r.id as string, number: r.number as string, name: r.name as string, type: "equity", cents: 0 };
}

// Every account's balance at the end of a day: income and expenses since the
// fiscal year began, earlier years' in retained earnings.
async function balances(db: Db, book: BookRow, asOf: string, basis: BookBasis): Promise<AccountSum[]> {
  const year = fiscalYearStart(asOf, book.fiscalYearStartMonth);
  const isProfit = sql`a.type in ('income', 'expense')`;
  const out = await sums(
    db,
    sql`e.entry_on <= ${asOf}::date and (not ${isProfit} or e.entry_on >= ${year}::date)`,
    basis,
  );
  const prior = total(
    (await sums(db, sql`${isProfit} and e.entry_on < ${year}::date`, basis)).map((a) => a.cents),
  );
  if (prior !== 0) {
    const account = await retainedAccount(db);
    const has = out.find((a) => a.id === account.id);
    if (has) has.cents += prior;
    else out.push({ ...account, cents: prior });
  }
  return out.filter((a) => a.cents !== 0).sort((a, b) => a.number.localeCompare(b.number));
}

export async function trialBalance(db: Db, book: BookRow, asOf: string, basis: BookBasis) {
  const rows = await balances(db, book, asOf, basis);
  const debit = (n: number) => (n > 0 ? n : 0);
  return {
    asOf,
    basis,
    accounts: rows.map((a) => ({
      accountId: a.id,
      number: a.number,
      name: a.name,
      type: a.type,
      debit: dollars(debit(a.cents)),
      credit: dollars(debit(-a.cents)),
    })),
    totals: {
      debit: dollars(total(rows.map((a) => debit(a.cents)))),
      credit: dollars(total(rows.map((a) => debit(-a.cents)))),
    },
  };
}

export async function balanceSheet(db: Db, book: BookRow, asOf: string, basis: BookBasis) {
  const rows = await balances(db, book, asOf, basis);
  const section = (type: AccountType) => {
    const mine = rows.filter((a) => a.type === type);
    return {
      accounts: mine.map((a) => ({
        accountId: a.id,
        number: a.number,
        name: a.name,
        amount: dollars(natural(type, a.cents)),
      })),
      total: dollars(total(mine.map((a) => natural(type, a.cents)))),
    };
  };
  const earned = -total(rows.filter((a) => a.type === "income" || a.type === "expense").map((a) => a.cents));
  const assets = section("asset");
  const liabilities = section("liability");
  const equity = section("equity");
  const equityTotal = cents(equity.total) + earned;
  return {
    asOf,
    basis,
    assets,
    liabilities,
    equity: { ...equity, currentEarnings: dollars(earned || 0), total: dollars(equityTotal) },
    liabilitiesAndEquity: dollars(cents(liabilities.total) + equityTotal),
  };
}

// ---- profit and loss ----

export const PL_GROUPS = ["none", "month", "customer", "truck", DRIVER_KIND] as const;
export type PlGroup = (typeof PL_GROUPS)[number];

type PlLine = {
  accountId: string;
  number: string;
  name: string;
  type: "income" | "expense";
  month: string;
  customerId: string | null;
  driverId: string | null;
  truckId: string | null;
  tripId: string | null;
  loadId: string | null;
  cents: number;
};

type TripShare = { loadId: string; truckId: string | null; drivers: string[]; miles: number | null };

// The trips that carried each load, to give its revenue to trucks and drivers:
// the live ones, or for a load that never moved the ones sent for it.
async function carriersOf(db: Db, loadIds: string[]): Promise<Map<string, TripShare[]>> {
  const out = new Map<string, TripShare[]>();
  for (let i = 0; i < loadIds.length; i += 5000) {
    const ids = sql.join(
      loadIds.slice(i, i + 5000).map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    const res = await db.execute(sql`
      select distinct ls.load_id, t.id, t.truck_id, t.driver_id, t.co_driver_id, t.loaded_miles::text as miles,
        t.cancelled_at is not null as cancelled
      from ${tripStop} ts join ${loadStop} ls on ls.id = ts.load_stop_id join ${trip} t on t.id = ts.trip_id
      where ls.load_id in (${ids})
        and ((t.cancelled_at is null and ts.skipped_at is null) or t.cancel_reason = 'tonu')
      order by ls.load_id, t.id`);
    const rows = res.rows as Array<Record<string, string | null> & { cancelled: boolean }>;
    const moved = new Set(rows.filter((r) => !r.cancelled).map((r) => r.load_id));
    for (const r of rows) {
      const id = r.load_id as string;
      if (r.cancelled && moved.has(id)) continue;
      out.set(id, [
        ...(out.get(id) ?? []),
        {
          loadId: id,
          truckId: r.truck_id ?? null,
          drivers: [r.driver_id, r.co_driver_id].filter((d): d is string => !!d),
          miles: r.miles === null || r.miles === undefined ? null : Number(r.miles),
        },
      ]);
    }
  }
  return out;
}

// Splits an amount over the trips by loaded miles, evenly while one has none.
const shares = (n: number, trips: TripShare[]) => {
  const known = trips.every((t) => t.miles !== null) && trips.some((t) => (t.miles as number) > 0);
  const sign = n < 0 ? -1 : 1;
  return prorate(
    Math.abs(n),
    trips.map((t) => (known ? (t.miles as number) : 1)),
  ).map((x) => x * sign);
};
const evenly = (n: number, ways: number) => {
  const sign = n < 0 ? -1 : 1;
  return prorate(Math.abs(n), Array(ways).fill(1)).map((x) => x * sign);
};

// Miles of trips that ended in the period, loaded (of trips that ran) and
// empty, per truck or driver; a team's are split between the two.
async function milesBy(
  db: Db,
  group: PlGroup,
  from: string,
  to: string,
): Promise<Map<string | null, number>> {
  const zone = await fleetZone(db);
  const ended = sql`coalesce(t.cancelled_at, t.delivered_at, t.completed_at)`;
  const res = await db.execute(sql`
    select t.truck_id, t.driver_id, t.co_driver_id, extract(epoch from ${ended})::float8 as ended,
      (case when t.cancelled_at is null then coalesce(t.loaded_miles, 0) else 0 end + coalesce(t.deadhead_miles, 0))::text as miles
    from ${trip} t
    where (t.completed_at is not null or t.delivered_at is not null or (t.cancelled_at is not null and t.dispatched_at is not null))
      and ${ended} >= ${dayStart(from, zone)} and ${ended} < ${dayEnd(to, zone)}`);
  const out = new Map<string | null, number>();
  const add = (k: string | null, n: number) => out.set(k, (out.get(k) ?? 0) + n);
  for (const r of res.rows as Array<Record<string, string | null> & { ended: number }>) {
    const miles = Number(r.miles ?? 0);
    if (group === "none") add(null, miles);
    else if (group === "month") add(localDay(new Date(r.ended * 1000), zone).slice(0, 7), miles);
    else if (group === "truck") add(r.truck_id ?? null, miles);
    else if (group === DRIVER_KIND) {
      const crew = [r.driver_id, r.co_driver_id].filter((d): d is string => !!d);
      for (const d of crew) add(d, miles / crew.length);
    }
  }
  return out;
}

const NAMES: Partial<Record<PlGroup, SQL>> = {
  customer: sql`select id, name from customer`,
  truck: sql`select id, unit_number as name from truck`,
  driver: sql`select id, name from driver`,
};

export type PlColumn = {
  key: string | null;
  name: string | null;
  income: number;
  expenses: number;
  net: number;
  miles: number | null;
  incomePerMile: number | null;
  expensesPerMile: number | null;
  netPerMile: number | null;
};

export async function profitAndLoss(
  db: Db,
  q: { from: string; to: string; basis: BookBasis; groupBy: PlGroup },
) {
  const res = await db.execute(sql`
    select a.id, a.number, a.name, a.type, to_char(e.entry_on, 'YYYY-MM') as month,
      l.customer_id, l.driver_id, l.truck_id, l.trip_id, l.load_id, sum(l.amount)::text as amount
    from ledger_line l join ledger_entry e on e.id = l.entry_id join ledger_account a on a.id = l.account_id
    where ${onBasis(q.basis)} and a.type in ('income', 'expense')
      and e.entry_on between ${q.from}::date and ${q.to}::date
    group by a.id, a.number, a.name, a.type, month, l.customer_id, l.driver_id, l.truck_id, l.trip_id, l.load_id
    having sum(l.amount) <> 0`);
  const lines: PlLine[] = (res.rows as Array<Record<string, string | null>>).map((r) => ({
    accountId: r.id as string,
    number: r.number as string,
    name: r.name as string,
    type: r.type as "income" | "expense",
    month: r.month as string,
    customerId: r.customer_id ?? null,
    driverId: r.driver_id ?? null,
    truckId: r.truck_id ?? null,
    tripId: r.trip_id ?? null,
    loadId: r.load_id ?? null,
    cents: cents(r.amount ?? 0),
  }));
  const byUnit = q.groupBy === "truck" || q.groupBy === DRIVER_KIND;
  const field = q.groupBy === "truck" ? "truckId" : "driverId";
  const carriers = byUnit
    ? await carriersOf(db, [
        ...new Set(lines.filter((l) => l[field] === null && l.loadId).map((l) => l.loadId as string)),
      ])
    : new Map<string, TripShare[]>();
  // Where each line counts, and how much of it.
  const spread = (l: PlLine): Array<[string | null, number]> => {
    if (q.groupBy === "none") return [[null, l.cents]];
    if (q.groupBy === "month") return [[l.month, l.cents]];
    if (q.groupBy === "customer") return [[l.customerId, l.cents]];
    if (l[field] !== null) return [[l[field], l.cents]];
    const trips = l.loadId ? (carriers.get(l.loadId) ?? []) : [];
    if (!trips.length) return [[null, l.cents]];
    return shares(l.cents, trips).flatMap((n, i): Array<[string | null, number]> => {
      const t = trips[i] as TripShare;
      if (q.groupBy === "truck") return [[t.truckId, n]];
      if (!t.drivers.length) return [[null, n]];
      return evenly(n, t.drivers.length).map((x, j) => [t.drivers[j] as string, x]);
    });
  };
  type Row = {
    accountId: string;
    number: string;
    name: string;
    type: "income" | "expense";
    by: Map<string | null, number>;
  };
  const accounts = new Map<string, Row>();
  for (const l of lines) {
    const row = accounts.get(l.accountId) ?? {
      accountId: l.accountId,
      number: l.number,
      name: l.name,
      type: l.type,
      by: new Map(),
    };
    accounts.set(l.accountId, row);
    for (const [key, n] of spread(l)) row.by.set(key, (row.by.get(key) ?? 0) + natural(l.type, n));
  }
  const miles = q.groupBy === "customer" ? null : await milesBy(db, q.groupBy, q.from, q.to);
  const rows = [...accounts.values()].sort((a, b) => a.number.localeCompare(b.number));
  const keys = new Set<string | null>([
    ...rows.flatMap((r) => [...r.by.keys()]),
    ...(miles ? miles.keys() : []),
  ]);
  if (q.groupBy === "none") keys.add(null);
  const names = new Map<string, string>();
  const named = NAMES[q.groupBy];
  if (named) {
    for (const r of (await db.execute(named)).rows as Array<Record<string, string>>) {
      if (keys.has(r.id as string)) names.set(r.id as string, r.name as string);
    }
  }
  const nameOf = (k: string | null) => (k === null ? null : (names.get(k) ?? k));
  const order = [...keys].sort((a, b) =>
    a === null ? 1 : b === null ? -1 : (nameOf(a) as string).localeCompare(nameOf(b) as string),
  );
  const perMile = (n: number, m: number | null) =>
    m && m > 0 ? Math.round((n / 100 / m) * 1000) / 1000 : null;
  const columnOf = (key: string | null, pick: (r: Row) => number, m: number | null): PlColumn => {
    const of = (type: string) => total(rows.filter((r) => r.type === type).map(pick));
    const income = of("income");
    const expenses = of("expense");
    return {
      key,
      name: nameOf(key),
      income: dollars(income),
      expenses: dollars(expenses),
      net: dollars(income - expenses),
      miles: m === null ? null : Math.round(m * 10) / 10,
      incomePerMile: perMile(income, m),
      expensesPerMile: perMile(expenses, m),
      netPerMile: perMile(income - expenses, m),
    };
  };
  const whole = (r: Row) => total([...r.by.values()]);
  const section = (type: "income" | "expense") =>
    rows
      .filter((r) => r.type === type)
      .map((r) => ({
        accountId: r.accountId,
        number: r.number,
        name: r.name,
        amount: dollars(whole(r)),
        ...(q.groupBy === "none"
          ? {}
          : {
              by: order
                .filter((k) => (r.by.get(k) ?? 0) !== 0)
                .map((k) => ({ key: k, amount: dollars(r.by.get(k) as number) })),
            }),
      }));
  return {
    ...q,
    income: section("income"),
    expenses: section("expense"),
    groups:
      q.groupBy === "none"
        ? []
        : order.map((k) => columnOf(k, (r) => r.by.get(k) ?? 0, miles ? (miles.get(k) ?? 0) : null)),
    total: columnOf(null, whole, miles ? total([...miles.values()]) : null),
  };
}

// ---- one account ----

export type LedgerCursor = { on: string; number: number; position: number };

// An account's lines in date order with the balance after each. The balance
// runs from the first entry there is, except for income and expenses, which
// start again each fiscal year.
export async function accountLedger(
  db: Db,
  book: BookRow,
  account: { id: string; type: AccountType },
  q: { from: string; to: string; basis: BookBasis; limit: number; after?: LedgerCursor | undefined },
) {
  const profit = account.type === "income" || account.type === "expense";
  const year = profit
    ? sql`extract(year from e.entry_on - make_interval(months => ${book.fiscalYearStartMonth - 1}))`
    : sql`0`;
  const res = await db.execute(sql`
    with x as (
      select e.id as entry_id, e.number, e.entry_on, e.belongs_on, e.memo, e.kind, e.source_kind, e.source_id,
        l.position, l.amount, l.description, l.customer_id, l.driver_id, l.truck_id, l.trailer_id, l.trip_id,
        l.load_id, l.factor_id, l.vendor_id,
        sum(l.amount) over (partition by ${year} order by e.entry_on, e.number, l.position) as balance
      from ledger_line l join ledger_entry e on e.id = l.entry_id
      where l.account_id = ${account.id}::uuid and ${onBasis(q.basis)} and e.entry_on <= ${q.to}::date
    )
    select x.*, x.entry_on::text as entry_day, x.belongs_on::text as belongs_day from x
    where x.entry_on >= ${q.from}::date
      ${q.after ? sql`and (x.entry_on, x.number, x.position) > (${q.after.on}::date, ${q.after.number}::int, ${q.after.position}::int)` : sql``}
    order by x.entry_on, x.number, x.position limit ${q.limit + 1}`);
  const opening = await db.execute(sql`
    select coalesce(sum(l.amount), 0)::text as n from ledger_line l join ledger_entry e on e.id = l.entry_id
    where l.account_id = ${account.id}::uuid and ${onBasis(q.basis)} and e.entry_on < ${q.from}::date
      ${profit ? sql`and e.entry_on >= ${fiscalYearStart(q.from, book.fiscalYearStartMonth)}::date` : sql``}`);
  const show = (v: unknown) => dollars(natural(account.type, cents(String(v ?? 0))));
  return {
    openingBalance: show((opening.rows[0] as { n: string }).n),
    rows: (res.rows as Array<Record<string, unknown>>).map((r) => {
      const n = cents(String(r.amount));
      return {
        entryId: r.entry_id as string,
        number: Number(r.number),
        position: Number(r.position),
        entryOn: r.entry_day as string,
        belongsOn: r.belongs_day as string,
        kind: r.kind as string,
        memo: r.memo as string,
        description: (r.description as string | null) ?? null,
        source: r.source_kind ? { kind: r.source_kind as string, id: r.source_id as string } : null,
        debit: dollars(n > 0 ? n : 0),
        credit: dollars(n < 0 ? -n : 0),
        balance: show(r.balance),
        customerId: (r.customer_id as string | null) ?? null,
        driverId: (r.driver_id as string | null) ?? null,
        truckId: (r.truck_id as string | null) ?? null,
        trailerId: (r.trailer_id as string | null) ?? null,
        tripId: (r.trip_id as string | null) ?? null,
        loadId: (r.load_id as string | null) ?? null,
        factorId: (r.factor_id as string | null) ?? null,
        vendorId: (r.vendor_id as string | null) ?? null,
      };
    }),
  };
}

// ---- checks ----

// A control account against the records it stands for, worked out from those
// records without the ledger (AC13). `ledger` counts entries by the day they
// are about; `postedLater` is the part of it dated after `asOf`, because that
// month was closed by then.
export type Check = {
  rule: RuleKey;
  accountId: string;
  number: string;
  name: string;
  records: number;
  ledger: number;
  difference: number;
  postedLater: number;
};

export async function checks(db: Db, asOf: string): Promise<Check[]> {
  const over = dayEnd(asOf, await fleetZone(db));
  const one = async (q: SQL) =>
    cents(((await db.execute(q)).rows[0] as { n: string | null } | undefined)?.n ?? 0);
  const standsThen = (col: SQL) => sql`(${col} is null or ${col} >= ${over})`;

  // Money taken off is counted by its own day, even before its invoice's or
  // payment's, so these can go below zero where aging shows none.
  const applied = sql`coalesce((select sum(a.amount) from payment_application a
    where a.applied_on <= ${asOf}::date and ${standsThen(sql.raw("a.reversed_at"))}), 0)`;
  const ar = await one(sql`
    select (
      coalesce((select sum(i.total) from invoice i
        where i.invoiced_on <= ${asOf}::date and ${standsThen(sql.raw("i.voided_at"))}), 0)
      - ${applied}
      - coalesce((select sum(d.amount) from invoice_adjustment d
          where d.adjusted_on <= ${asOf}::date and ${standsThen(sql.raw("d.reversed_at"))}), 0)
    )::text as n`);
  const credit = await one(sql`
    select (
      coalesce((select sum(p.amount) from ${payment} p
        where p.received_on <= ${asOf}::date and ${standsThen(sql.raw("p.voided_at"))}), 0)
      - ${applied}
      - coalesce((select sum(r.amount) from payment_refund r
          where r.refunded_on <= ${asOf}::date and ${standsThen(sql.raw("r.reversed_at"))}), 0)
    )::text as n`);
  const escrow = await one(
    sql`select sum(amount)::text as n from escrow_entry where occurred_on <= ${asOf}::date`,
  );
  // Approved statements: what they came to, less what was paid, less what
  // drivers still owed and no later statement has taken.
  const payable = await one(sql`
    select (
      coalesce((select sum(net_pay) from ${settlement} where approved_at is not null and period_end <= ${asOf}::date), 0)
      - coalesce((select sum(net_pay) from ${settlement} where approved_at is not null and paid_on <= ${asOf}::date), 0)
      - coalesce((select sum(s.carried_out) from ${settlement} s where s.approved_at is not null
          and s.period_end <= ${asOf}::date and not exists (
            select 1 from ${settlementLine} l join ${settlement} n on n.id = l.settlement_id
            where l.carried_from_id = s.id and n.approved_at is not null and n.period_end <= ${asOf}::date)), 0)
    )::text as n`);
  const factor = await one(sql`
    select (
      coalesce((select sum((case when f.kind in ('advance', 'reserve_release', 'chargeback_fee') then f.amount
            when f.kind = 'other_fee' and f.schedule_id is null then f.amount
            when f.kind = 'repurchase' then -f.amount else 0 end)
          * (case when f.reverses_id is null then 1 else -1 end))
        from ${factorEntry} f where f.entry_on <= ${asOf}::date), 0)
      - coalesce((select sum(p.amount) from ${payment} p where p.method = 'paid_to_factor'
          and p.received_on <= ${asOf}::date and ${standsThen(sql.raw("p.voided_at"))}), 0)
    )::text as n`);
  const settledBy = (col: string, id: string) => sql`exists (
    select 1 from ${settlementLine} l join ${settlement} s on s.id = l.settlement_id
    where ${sql.raw(`l.${col} = ${id}`)} and s.approved_at is not null and s.period_end <= ${asOf}::date)`;
  // Made by the day, less counted by a statement by the day; a statement can
  // count one dated after it.
  const advances = await one(sql`
    select (
      coalesce(sum(a.amount) filter (where a.occurred_on <= ${asOf}::date), 0)
      - coalesce(sum(a.amount) filter (where ${settledBy("adjustment_id", "a.id")}), 0)
    )::text as n from ${payAdjustment} a where a.kind = 'advance' and a.voided_at is null`);
  // Paid back outside a statement, when that was recorded for the books.
  const paidOutside = sql`exists (
    select 1 from reimbursed_expense p join driver_reimbursement r on r.id = p.reimbursement_id
    where p.expense_id = x.id and p.live and r.in_books and r.paid_on <= ${asOf}::date)`;
  const open = await db.execute(sql`
    select * from (
      select x.status, x.paid_by, x.charge_to, x.amount::text as amount, x.approved_amount::text as approved_amount,
        (x.incurred_on <= ${asOf}::date)::int - (${settledBy("expense_id", "x.id")})::int
          - (${paidOutside})::int as times
      from ${expense} x where x.driver_id is not null and x.status in ('approved', 'rejected')) y
    where y.times <> 0`);
  const clearing = total(
    (open.rows as Array<Record<string, string | null>>).map((r) => {
      const effect = payEffectOf({
        status: r.status,
        paidBy: r.paid_by,
        chargeTo: r.charge_to,
        amount: r.amount,
        approvedAmount: r.approved_amount,
      } as Parameters<typeof payEffectOf>[0]);
      return effect ? cents(effect.amount) * (effect.kind === "deduct" ? 1 : -1) * Number(r.times) : 0;
    }),
  );
  const ap = await one(sql`
    select (
      coalesce((select sum(b.total) from bill b
        where b.billed_on <= ${asOf}::date and ${standsThen(sql.raw("b.voided_at"))}), 0)
      - coalesce((select sum(p.amount) from bill_payment p
          where p.paid_on <= ${asOf}::date and ${standsThen(sql.raw("p.voided_at"))}), 0)
    )::text as n`);
  // What carriers' statements came to (their lines and what they opened with
  // that no statement here had carried), less what the carriers sent.
  const statements = sql`select s.*, s.opening_adjustment
      + coalesce((select sum(l.amount) from carrier_statement_line l where l.statement_id = s.id), 0) as came_to
    from ${carrierStatement} s where s.recorded_at is not null and not s.history_only`;
  const carriers = await one(sql`
    select (
      coalesce(sum(s.came_to) filter (where s.period_end <= ${asOf}::date), 0)
      - coalesce(sum(s.net_pay) filter (where s.paid_on <= ${asOf}::date), 0)
    )::text as n from (${statements}) s where ${standsThen(sql.raw("s.voided_at"))}`);
  const records: Array<[RuleKey, number]> = [
    ["ar", ar],
    ["ap", ap],
    ["driver_clearing", clearing],
    ["driver_advances", advances],
    ["customer_credit", credit],
    ["driver_payable", payable],
    ["escrow", escrow],
    ["factor", factor],
    ["carrier_clearing", carriers],
  ];
  const res = await db.execute(sql`
    select a.id, a.control, a.number, a.name, a.type,
      coalesce(sum(l.amount), 0)::text as amount,
      coalesce(sum(l.amount) filter (where e.entry_on > ${asOf}::date), 0)::text as later
    from ledger_account a
      left join (ledger_line l join ledger_entry e on e.id = l.entry_id
        and e.belongs_on <= ${asOf}::date) on l.account_id = a.id and ${onBasis("accrual")}
    where a.control is not null group by a.id`);
  const rows = res.rows as Array<Record<string, string>>;
  // Books an older server opened while one still ran have no such account.
  const kept = records.filter(
    ([rule]) => rule !== "carrier_clearing" || rows.some((r) => r.control === rule),
  );
  return kept.map(([rule, n]) => {
    const a = rows.find((r) => r.control === rule);
    if (!a) throw new Error(`no control account for ${rule}`);
    const type = a.type as AccountType;
    const ledger = natural(type, cents(a.amount ?? 0));
    return {
      rule,
      accountId: a.id as string,
      number: a.number as string,
      name: a.name as string,
      records: dollars(n),
      ledger: dollars(ledger),
      difference: dollars(ledger - n),
      postedLater: dollars(natural(type, cents(a.later ?? 0))),
    };
  });
}
