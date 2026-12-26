import { type SQL, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import type { Form1099Box } from "../db/schema/index.js";
import { fleetZone } from "../fleet/common.js";
import { dayEnd } from "../fleet/days.js";
import { cents } from "../loads/store.js";
import {
  AGING_BUCKETS,
  type AgingBasis,
  type AgingBucket,
  bucketOf,
  daysBetween,
} from "../receivables/reports.js";

// What is owed to vendors as of any day (AP3), by the rules receivables aging
// follows, and what was paid to each in a calendar year for Form 1099 (AP4).

type Db = Pick<Tx, "select" | "execute">;
type Buckets = Record<AgingBucket, number>;
const none = (): Buckets => ({ current: 0, days1to30: 0, days31to60: 0, days61to90: 0, over90: 0 });

export async function payablesAging(
  db: Db,
  q: { asOf: string; basis: AgingBasis; vendorId?: string | undefined; detail?: boolean | undefined },
) {
  const over = dayEnd(q.asOf, await fleetZone(db));
  const stands = (col: string): SQL => sql`(${sql.raw(col)} is null or ${sql.raw(col)} >= ${over})`;
  const res = await db.execute(sql`
    select * from (
      select b.id, b.bill_number, b.vendor_id, v.name, b.billed_on::text as billed_on, b.due_on::text as due_on,
        b.total::text as total,
        b.total - coalesce((select sum(a.amount) from bill_payment_application a
          join bill_payment p on p.id = a.payment_id
          where a.bill_id = b.id and p.paid_on <= ${q.asOf}::date and ${stands("p.voided_at")}), 0) as balance
      from bill b join vendor v on v.id = b.vendor_id
      where b.billed_on <= ${q.asOf}::date and ${stands("b.voided_at")}
        ${q.vendorId ? sql`and b.vendor_id = ${q.vendorId}::uuid` : sql``}) x
    where x.balance > 0 order by x.due_on, x.bill_number`);
  type Row = {
    vendorId: string;
    vendorName: string;
    buckets: Buckets;
    total: number;
    bills?: Array<{
      id: string;
      billNumber: string;
      billedOn: string;
      dueOn: string;
      total: number;
      balance: number;
      daysPast: number;
      bucket: AgingBucket;
    }>;
  };
  const rows = new Map<string, Row>();
  const totals = { ...none(), total: 0 };
  for (const r of res.rows as Array<Record<string, string>>) {
    const id = r.vendor_id as string;
    const n = cents(r.balance as string);
    const daysPast = daysBetween((q.basis === "due" ? r.due_on : r.billed_on) as string, q.asOf);
    const bucket = bucketOf(daysPast);
    const row: Row = rows.get(id) ?? {
      vendorId: id,
      vendorName: r.name as string,
      buckets: none(),
      total: 0,
      ...(q.detail ? { bills: [] } : {}),
    };
    rows.set(id, row);
    for (const t of [row.buckets, totals]) t[bucket] += n;
    row.total += n;
    totals.total += n;
    row.bills?.push({
      id: r.id as string,
      billNumber: r.bill_number as string,
      billedOn: r.billed_on as string,
      dueOn: r.due_on as string,
      total: cents(r.total as string) / 100,
      balance: n / 100,
      daysPast,
      bucket,
    });
  }
  // Summed in cents, shown in dollars.
  const shown = <T extends Buckets & { total?: number }>(t: T): T =>
    Object.fromEntries(Object.entries(t).map(([k, v]) => [k, (v as number) / 100])) as T;
  return {
    asOf: q.asOf,
    basis: q.basis,
    vendors: [...rows.values()]
      .map((r) => ({ ...r, buckets: shown(r.buckets), total: r.total / 100 }))
      .sort((a, b) => b.total - a.total || a.vendorName.localeCompare(b.vendorName)),
    totals: shown(totals),
  };
}
export { AGING_BUCKETS };

// Payments of this much or more in the year are reported (26 USC 6041(a)):
// $600 through 2025, $2,000 from 2026, and from 2027 adjusted for inflation,
// so a later year's figure is the last one known until it is entered here.
const THRESHOLDS: Array<[year: number, dollars: number]> = [
  [2026, 2000],
  [0, 600],
];
const LAST_KNOWN_YEAR = 2026;
export const threshold1099 = (year: number) => ({
  threshold: (THRESHOLDS.find(([from]) => year >= from) as [number, number])[1],
  thresholdFinal: year <= LAST_KNOWN_YEAR,
});

export type Payee1099 = {
  kind: string;
  id: string;
  name: string;
  box: Form1099Box;
  paid: number;
  // Paid by card: the card company reports it, on Form 1099-K.
  paidByCard: number;
  reportable: boolean;
  w9ReceivedOn: string | null;
  // Spent under the vendor's name with no bill: worth a look, not counted.
  notOnBills: number;
};

// `payee` names the drivers' kind: the caller has it from src/fleet/kinds.ts.
export async function totals1099(db: Db, year: number, payee: string) {
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;
  const { threshold, thresholdFinal } = threshold1099(year);
  const vendors = await db.execute(sql`
    select v.id, v.name, v.form_1099, v.w9_received_on::text as w9,
      coalesce((select sum(p.amount) from bill_payment p where p.vendor_id = v.id and p.voided_at is null
        and p.paid_on between ${from}::date and ${to}::date and p.method not in ('card', 'vendor_credit')), 0)::text as paid,
      coalesce((select sum(p.amount) from bill_payment p where p.vendor_id = v.id and p.voided_at is null
        and p.paid_on between ${from}::date and ${to}::date and p.method = 'card'), 0)::text as card,
      coalesce((select sum(e.amount) from expense e where e.paid_by = 'company' and e.status in ('approved', 'rejected')
        and e.incurred_on between ${from}::date and ${to}::date and lower(e.vendor) = lower(v.name)
        and v.archived_at is null
        and not exists (select 1 from bill_line l where l.expense_id = e.id and l.live)), 0)::text as loose
    from vendor v where v.form_1099 is not null`);
  // An owner-operator's gross pay on statements paid in the year, before what
  // was taken off it. Receipts paid back are not pay. What the payee was when
  // the statement was approved counts, as the books posted it: a company
  // driver's wages stay wages after they buy a truck.
  const drivers = await db.execute(sql`
    select d.id, d.name, sum(l.amount)::text as paid
    from settlement s join driver d on d.id = s.driver_id join settlement_line l on l.settlement_id = s.id
    where s.approved_at is not null and coalesce((
        select substr(x.rule_key, 12) from ledger_entry e join ledger_line x on x.entry_id = e.id
        where e.source_kind = 'settlement' and e.source_id = s.id and e.kind = 'posted' and e.movement = 'approve'
          and x.driver_id = s.driver_id and x.rule_key like 'driver_pay.%'
        order by e.number, x.position limit 1), d.classification) in ('owner_operator', 'lease_purchase')
      and coalesce(s.paid_on, case when s.net_pay = 0 then s.period_end end) between ${from}::date and ${to}::date
      and (l.kind in ('trip_pay', 'minimum_pay', 'minimum_pay_credit') or (l.kind = 'adjustment' and l.amount > 0
        and coalesce(l.detail ->> 'adjustmentKind', '') <> 'escrow_withdrawal'))
    group by d.id, d.name`);
  const payees: Payee1099[] = [
    ...(vendors.rows as Array<Record<string, string | null>>).map((r) => ({
      kind: "vendor",
      id: r.id as string,
      name: r.name as string,
      box: r.form_1099 as Form1099Box,
      paid: cents(r.paid ?? 0) / 100,
      paidByCard: cents(r.card ?? 0) / 100,
      w9ReceivedOn: r.w9 ?? null,
      notOnBills: cents(r.loose ?? 0) / 100,
    })),
    ...(drivers.rows as Array<Record<string, string>>).map((r) => ({
      kind: payee,
      id: r.id as string,
      name: r.name as string,
      box: "nonemployee_compensation" as const,
      paid: cents(r.paid ?? 0) / 100,
      paidByCard: 0,
      w9ReceivedOn: null,
      notOnBills: 0,
    })),
  ]
    .filter((p) => p.paid !== 0 || p.paidByCard !== 0 || p.notOnBills !== 0)
    .map((p) => ({ ...p, reportable: p.paid >= threshold }))
    .sort((a, b) => b.paid - a.paid || a.name.localeCompare(b.name));
  return { year, threshold, thresholdFinal, payees };
}
