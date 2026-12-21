import { sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import {
  customer,
  invoice,
  invoiceAdjustment,
  invoiceLoad,
  load,
  loadStop,
  payment,
  paymentApplication,
  paymentRefund,
  terminal,
} from "../db/schema/index.js";
import { exposureOf } from "../invoices/store.js";
import { cents } from "../loads/store.js";

// Read-only receivables reports (RC8, RC9, RC12, RC13): aging as of any day,
// a customer's account, remittance matching and short pays. Each is worked
// out from the money rows when asked, never stored. "As of" a day counts
// what had happened by the end of that day in the fleet's time zone (the
// default terminal's): an invoice dated by then and not voided by then, and
// payments, adjustments and refunds dated by then and not reversed by then.
// So an aging run for last month's end gives the same answer next month.

type Db = Pick<Tx, "execute">;

export const AGING_BUCKETS = ["current", "days1to30", "days31to60", "days61to90", "over90"] as const;
export type AgingBucket = (typeof AGING_BUCKETS)[number];
export type Buckets = Record<AgingBucket, number>;
export type AgingBasis = "due" | "invoice";

const emptyBuckets = (): Buckets => ({ current: 0, days1to30: 0, days31to60: 0, days61to90: 0, over90: 0 });

export function bucketOf(daysPast: number): AgingBucket {
  if (daysPast <= 0) return "current";
  if (daysPast <= 30) return "days1to30";
  if (daysPast <= 60) return "days31to60";
  if (daysPast <= 90) return "days61to90";
  return "over90";
}

const zoneSql = sql`coalesce((select ${terminal.timezone} from ${terminal} where ${terminal.isDefault} limit 1), 'UTC')`;
// A timestamp's day where the fleet is.
const dayOf = (col: string) => sql.raw(`(${col} at time zone z.tz)::date`);

export type OpenInvoice = {
  id: string;
  invoiceNumber: string;
  customerId: string;
  invoicedOn: string;
  dueOn: string;
  total: number;
  balance: number;
  daysPast: number;
  bucket: AgingBucket;
};

// Every invoice with something owed as of the day, and what it owed then.
export async function openInvoicesAsOf(
  db: Db,
  asOf: string,
  basis: AgingBasis,
  customerId?: string,
): Promise<OpenInvoice[]> {
  const res = await db.execute(sql`
    with z as (select ${zoneSql} as tz)
    select i.id, i.invoice_number, i.customer_id, i.invoiced_on::text as invoiced_on, i.due_on::text as due_on,
      i.total::text as total,
      (i.total
        - coalesce((select sum(a.amount) from ${paymentApplication} a
            where a.invoice_id = i.id and a.applied_on <= ${asOf}::date
              and (a.reversed_at is null or ${dayOf("a.reversed_at")} > ${asOf}::date)), 0)
        - coalesce((select sum(d.amount) from ${invoiceAdjustment} d
            where d.invoice_id = i.id and d.adjusted_on <= ${asOf}::date
              and (d.reversed_at is null or ${dayOf("d.reversed_at")} > ${asOf}::date)), 0)
      )::text as balance
    from ${invoice} i, z
    where i.invoiced_on <= ${asOf}::date
      and (i.voided_at is null or ${dayOf("i.voided_at")} > ${asOf}::date)
      ${customerId ? sql`and i.customer_id = ${customerId}` : sql``}
    order by i.due_on, i.invoice_number`);
  const out: OpenInvoice[] = [];
  for (const r of res.rows as Array<Record<string, string>>) {
    const balance = cents(r.balance ?? 0);
    if (balance <= 0) continue;
    const from = basis === "due" ? (r.due_on as string) : (r.invoiced_on as string);
    const daysPast = daysBetween(from, asOf);
    out.push({
      id: r.id as string,
      invoiceNumber: r.invoice_number as string,
      customerId: r.customer_id as string,
      invoicedOn: r.invoiced_on as string,
      dueOn: r.due_on as string,
      total: cents(r.total ?? 0) / 100,
      balance: balance / 100,
      daysPast,
      bucket: bucketOf(daysPast),
    });
  }
  return out;
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

// Each customer's money received and not applied or refunded as of the day.
export async function creditAsOf(db: Db, asOf: string, customerId?: string): Promise<Map<string, number>> {
  const res = await db.execute(sql`
    with z as (select ${zoneSql} as tz)
    select p.customer_id,
      sum(p.amount
        - coalesce((select sum(a.amount) from ${paymentApplication} a
            where a.payment_id = p.id and a.applied_on <= ${asOf}::date
              and (a.reversed_at is null or ${dayOf("a.reversed_at")} > ${asOf}::date)), 0)
        - coalesce((select sum(r.amount) from ${paymentRefund} r
            where r.payment_id = p.id and r.refunded_on <= ${asOf}::date
              and (r.reversed_at is null or ${dayOf("r.reversed_at")} > ${asOf}::date)), 0)
      )::text as credit
    from ${payment} p, z
    where p.received_on <= ${asOf}::date
      and (p.voided_at is null or ${dayOf("p.voided_at")} > ${asOf}::date)
      ${customerId ? sql`and p.customer_id = ${customerId}` : sql``}
    group by p.customer_id`);
  const out = new Map<string, number>();
  for (const r of res.rows as Array<Record<string, string>>) {
    const c = cents(r.credit ?? 0);
    if (c > 0) out.set(r.customer_id as string, c / 100);
  }
  return out;
}

export type AgingRow = {
  customerId: string;
  customerName: string;
  buckets: Buckets;
  total: number;
  credit: number;
  invoices?: OpenInvoice[];
};

export async function aging(
  db: Db,
  q: { asOf: string; basis: AgingBasis; customerId?: string | undefined; detail?: boolean | undefined },
): Promise<{
  asOf: string;
  basis: AgingBasis;
  customers: AgingRow[];
  totals: Buckets & { total: number; credit: number };
}> {
  const open = await openInvoicesAsOf(db, q.asOf, q.basis, q.customerId);
  const credit = await creditAsOf(db, q.asOf, q.customerId);
  const ids = [...new Set([...open.map((o) => o.customerId), ...credit.keys()])];
  const names = new Map<string, string>();
  if (ids.length) {
    const res = await db.execute(
      sql`select id, name from ${customer} where id in (${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`,
    );
    for (const r of res.rows as Array<Record<string, string>>) names.set(r.id as string, r.name as string);
  }
  const rows = new Map<string, AgingRow & { cents: Buckets }>();
  for (const id of ids) {
    rows.set(id, {
      customerId: id,
      customerName: names.get(id) ?? "",
      buckets: emptyBuckets(),
      cents: emptyBuckets(),
      total: 0,
      credit: credit.get(id) ?? 0,
      ...(q.detail ? { invoices: [] } : {}),
    });
  }
  const totals = { ...emptyBuckets(), total: 0, credit: 0 };
  for (const o of open) {
    const r = rows.get(o.customerId);
    if (!r) continue;
    r.cents[o.bucket] += Math.round(o.balance * 100);
    r.invoices?.push(o);
  }
  const out: AgingRow[] = [];
  for (const r of rows.values()) {
    let sum = 0;
    for (const b of AGING_BUCKETS) {
      r.buckets[b] = r.cents[b] / 100;
      sum += r.cents[b];
      totals[b] = Math.round((totals[b] + r.cents[b] / 100) * 100) / 100;
    }
    r.total = sum / 100;
    totals.total = Math.round((totals.total + r.total) * 100) / 100;
    totals.credit = Math.round((totals.credit + r.credit) * 100) / 100;
    const { cents: _c, ...row } = r;
    out.push(row);
  }
  out.sort((a, b) => b.total - a.total || a.customerName.localeCompare(b.customerName));
  return { asOf: q.asOf, basis: q.basis, customers: out, totals };
}

// ---- a customer's account ----

export const PAY_HISTORY_DAYS = 90;

export async function account(db: Db & Pick<Tx, "select">, customerId: string, today: string) {
  const open = await openInvoicesAsOf(db, today, "due", customerId);
  const credit = (await creditAsOf(db, today, customerId)).get(customerId) ?? 0;
  const exposure = (await exposureOf(db, [customerId], today)).get(customerId);
  const since = addDaysTo(today, -PAY_HISTORY_DAYS);
  const res = await db.execute(sql`
    select count(*)::int as paid,
      coalesce(avg(i.paid_on - i.invoiced_on), 0)::float as avg_days,
      coalesce(avg(greatest(i.paid_on - i.due_on, 0)), 0)::float as avg_late
    from ${invoice} i
    where i.customer_id = ${customerId} and i.voided_at is null and i.paid_on >= ${since}::date`);
  const pay = (res.rows as Array<Record<string, number>>)[0] ?? { paid: 0, avg_days: 0, avg_late: 0 };
  const sp = await db.execute(sql`
    select count(*)::int as n, coalesce(sum(d.amount), 0)::text as amount
    from ${invoiceAdjustment} d join ${invoice} i on i.id = d.invoice_id
    where i.customer_id = ${customerId} and d.kind = 'short_pay' and d.reversed_at is null
      and d.adjusted_on >= ${since}::date`);
  const short = (sp.rows as Array<Record<string, string | number>>)[0] ?? { n: 0, amount: "0" };
  const buckets = emptyBuckets();
  for (const o of open) buckets[o.bucket] = Math.round((buckets[o.bucket] + o.balance) * 100) / 100;
  const openBalance = open.reduce((s, o) => s + Math.round(o.balance * 100), 0) / 100;
  return {
    customerId,
    asOf: today,
    openBalance,
    overdue: open.filter((o) => o.daysPast > 0).reduce((s, o) => s + Math.round(o.balance * 100), 0) / 100,
    credit,
    buckets,
    exposure: exposure
      ? {
          overdue: exposure.overdue / 100,
          invoiced: exposure.invoiced / 100,
          uninvoiced: exposure.uninvoiced / 100,
        }
      : { overdue: 0, invoiced: 0, uninvoiced: 0 },
    payHistory: {
      days: PAY_HISTORY_DAYS,
      invoicesPaid: Number(pay.paid ?? 0),
      averageDaysToPay: pay.paid ? Math.round(Number(pay.avg_days) * 10) / 10 : null,
      averageDaysLate: pay.paid ? Math.round(Number(pay.avg_late) * 10) / 10 : null,
      shortPays: Number(short.n ?? 0),
      shortPaid: cents(short.amount ?? 0) / 100,
    },
    openInvoices: open,
  };
}

export function addDaysTo(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ---- short pays ----

export async function shortPays(
  db: Db,
  q: { from: string; to: string; customerId?: string | undefined },
): Promise<{
  from: string;
  to: string;
  byReason: Array<{ reason: string; count: number; amount: number }>;
  byCustomer: Array<{ customerId: string; customerName: string; count: number; amount: number }>;
  total: { count: number; amount: number };
}> {
  const where = sql`d.kind = 'short_pay' and d.reversed_at is null
    and d.adjusted_on between ${q.from}::date and ${q.to}::date
    ${q.customerId ? sql`and i.customer_id = ${q.customerId}` : sql``}`;
  const reasons = await db.execute(sql`
    select d.reason, count(*)::int as n, sum(d.amount)::text as amount
    from ${invoiceAdjustment} d join ${invoice} i on i.id = d.invoice_id
    where ${where} group by d.reason order by sum(d.amount) desc, d.reason`);
  const customers = await db.execute(sql`
    select i.customer_id, c.name, count(*)::int as n, sum(d.amount)::text as amount
    from ${invoiceAdjustment} d join ${invoice} i on i.id = d.invoice_id join ${customer} c on c.id = i.customer_id
    where ${where} group by i.customer_id, c.name order by sum(d.amount) desc, c.name`);
  const byReason = (reasons.rows as Array<Record<string, string | number>>).map((r) => ({
    reason: String(r.reason),
    count: Number(r.n),
    amount: cents(r.amount ?? 0) / 100,
  }));
  const byCustomer = (customers.rows as Array<Record<string, string | number>>).map((r) => ({
    customerId: String(r.customer_id),
    customerName: String(r.name),
    count: Number(r.n),
    amount: cents(r.amount ?? 0) / 100,
  }));
  return {
    from: q.from,
    to: q.to,
    byReason,
    byCustomer,
    total: {
      count: byReason.reduce((s, r) => s + r.count, 0),
      amount: byReason.reduce((s, r) => s + Math.round(r.amount * 100), 0) / 100,
    },
  };
}

// ---- remittance matching (RC9) ----

// A reference as people write it: letters and digits only, upper case, so
// "INV-2026-0042", "inv 2026 0042" and "INV20260042" are the same.
export const normalizeRef = (text: string) => text.toUpperCase().replace(/[^A-Z0-9]/g, "");

export type MatchedOn = "invoiceNumber" | "loadNumber" | "customerRef" | "stopReference";
export type RemittanceLine = { reference: string; amount?: number | undefined };
export type Match = {
  invoiceId: string;
  invoiceNumber: string;
  customerId: string;
  customerName: string;
  balance: number;
  matchedOn: MatchedOn;
};
export type MatchResult = RemittanceLine & {
  matches: Match[];
  suggestion:
    | { kind: "pay"; invoiceId: string; amount: number }
    | { kind: "short_pay"; invoiceId: string; amount: number; shortBy: number }
    | { kind: "overpay"; invoiceId: string; amount: number; overBy: number }
    | { kind: "ambiguous" }
    | { kind: "none" };
};

const RANK: Record<MatchedOn, number> = { invoiceNumber: 0, loadNumber: 1, customerRef: 2, stopReference: 3 };

// What each remittance line most likely pays, among invoices still owed.
// Nothing is written: the caller posts the payment it accepts.
export async function matchRemittance(
  db: Db,
  lines: RemittanceLine[],
  customerId?: string,
): Promise<MatchResult[]> {
  const refs = [...new Set(lines.map((l) => normalizeRef(l.reference)).filter((r) => r.length >= 3))];
  const found = new Map<string, Match[]>();
  if (refs.length) {
    const arr = sql`${`{${refs.join(",")}}`}::text[]`;
    const norm = (col: string) => sql.raw(`upper(regexp_replace(${col}, '[^A-Za-z0-9]', '', 'g'))`);
    const res = await db.execute(sql`
      with owed as (
        select i.id, i.invoice_number, i.customer_id, i.balance::text as balance, c.name as customer_name
        from ${invoice} i join ${customer} c on c.id = i.customer_id
        where i.voided_at is null and i.balance > 0
          ${customerId ? sql`and i.customer_id = ${customerId}` : sql``}
      )
      select o.*, ${norm("o.invoice_number")} as ref, 'invoiceNumber' as matched_on from owed o
        where ${norm("o.invoice_number")} = any(${arr})
      union all
      select o.*, ${norm("l.load_number")}, 'loadNumber' from owed o
        join ${invoiceLoad} il on il.invoice_id = o.id join ${load} l on l.id = il.load_id
        where ${norm("l.load_number")} = any(${arr})
      union all
      select o.*, ${norm("l.customer_ref")}, 'customerRef' from owed o
        join ${invoiceLoad} il on il.invoice_id = o.id join ${load} l on l.id = il.load_id
        where l.customer_ref is not null and ${norm("l.customer_ref")} = any(${arr})
      union all
      select o.*, ${norm("s.reference")}, 'stopReference' from owed o
        join ${invoiceLoad} il on il.invoice_id = o.id join ${loadStop} s on s.load_id = il.load_id
        where s.reference is not null and ${norm("s.reference")} = any(${arr})`);
    for (const r of res.rows as Array<Record<string, string>>) {
      const key = r.ref as string;
      const list = found.get(key) ?? [];
      const m: Match = {
        invoiceId: r.id as string,
        invoiceNumber: r.invoice_number as string,
        customerId: r.customer_id as string,
        customerName: r.customer_name as string,
        balance: cents(r.balance ?? 0) / 100,
        matchedOn: r.matched_on as MatchedOn,
      };
      const same = list.find((x) => x.invoiceId === m.invoiceId);
      if (!same) list.push(m);
      else if (RANK[m.matchedOn] < RANK[same.matchedOn]) same.matchedOn = m.matchedOn;
      found.set(key, list);
    }
  }
  return lines.map((line) => {
    const matches = (found.get(normalizeRef(line.reference)) ?? []).sort(
      (a, b) => RANK[a.matchedOn] - RANK[b.matchedOn] || a.invoiceNumber.localeCompare(b.invoiceNumber),
    );
    return { ...line, matches, suggestion: suggest(line, matches) };
  });
}

function suggest(line: RemittanceLine, matches: Match[]): MatchResult["suggestion"] {
  if (!matches.length) return { kind: "none" };
  // An exact invoice number wins over a load or stop reference.
  const best = matches.filter((m) => m.matchedOn === matches[0]?.matchedOn);
  if (best.length !== 1) return { kind: "ambiguous" };
  const m = best[0] as Match;
  if (line.amount === undefined) return { kind: "pay", invoiceId: m.invoiceId, amount: m.balance };
  const paid = Math.round(line.amount * 100);
  const owed = Math.round(m.balance * 100);
  if (paid === owed) return { kind: "pay", invoiceId: m.invoiceId, amount: m.balance };
  if (paid < owed) {
    return { kind: "short_pay", invoiceId: m.invoiceId, amount: paid / 100, shortBy: (owed - paid) / 100 };
  }
  return { kind: "overpay", invoiceId: m.invoiceId, amount: m.balance, overBy: (paid - owed) / 100 };
}

// A remittance as CSV: a reference and an optional amount on each line; a
// first line naming columns is skipped. Quoted fields may hold commas.
export function parseRemittanceCsv(text: string): RemittanceLine[] {
  const out: RemittanceLine[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const cells = splitCsv(raw);
    const reference = (cells[0] ?? "").trim();
    const amountText = (cells[1] ?? "").trim().replace(/[$,\s]/g, "");
    if (!reference) continue;
    if (out.length === 0 && /^[a-z #_.-]+$/i.test(reference) && /ref|invoice|number|load/i.test(reference)) {
      if (!amountText || Number.isNaN(Number(amountText))) continue;
    }
    const amount = amountText && !Number.isNaN(Number(amountText)) ? Number(amountText) : undefined;
    out.push(amount === undefined ? { reference } : { reference, amount });
  }
  return out;
}

function splitCsv(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      cells.push(cur);
      cur = "";
    } else cur += ch;
  }
  cells.push(cur);
  return cells;
}
