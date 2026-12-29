import { type SQL, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { fleetZone } from "../fleet/common.js";
import { dayEnd, dayStart } from "../fleet/days.js";
import { containing } from "../http/listFilters.js";
import type { Listed, Paging } from "../http/pagination.js";
import { byInstant, naturally, type Place, type SortFields, sortedBy, sorting } from "../http/sorting.js";

// Each load hauled for a carrier that sends statements: what it was to pay,
// what recorded statements paid for it, and those no statement has. Worked out
// when asked.

type Db = Pick<Tx, "select" | "execute">;

export const LOAD_STATES = ["paid", "short", "over", "missing"] as const;
export type LoadState = (typeof LOAD_STATES)[number];
export const LOAD_SORTS = ["deliveredAt", "loadNumber", "difference"] as const;

// A carrier pays a leased owner-operator within 15 days of getting the papers
// (49 CFR 376.12(f)).
export const PAID_WITHIN_DAYS = 15;
// Delivered this long before the first statement's last day, a load may be on it.
const FIRST_PERIOD_DAYS = 7;

export type StatementLoad = {
  id: string;
  loadNumber: string;
  customerRef: string | null;
  customerId: string;
  customerName: string;
  // Delivered; for a TONU cancelled, for an administrative load entered.
  doneAt: Date | null;
  quoted: number;
  paid: number | null;
  state: LoadState;
  statementIds: string[];
};

// A load is done as src/trips/coverage.ts has it: every delivery stop left.
const DONE_AT = sql`case
  when l.status = 'cancelled' then (case when l.cancel_reason = 'tonu' then l.cancelled_at end)
  when l.kind <> 'freight' then l.created_at
  else (select case when bool_and(d.at is not null) then max(d.at) end from (
    select max(ts.actual_departure) filter (where t.id is not null) as at
    from load_stop ls
      left join trip_stop ts on ts.load_stop_id = ls.id and ts.skipped_at is null
      left join trip t on t.id = ts.trip_id and t.cancelled_at is null
    where ls.load_id = l.id and ls.type = 'delivery' group by ls.id) d) end`;

// Loads on a recorded statement, and those done since the carrier's
// statements here began that neither a statement nor anything else paid.
const loadsOf = (which: SQL) => sql`
  select x.*, case when x.paid is null then 'missing' when x.paid < x.quoted then 'short'
      when x.paid > x.quoted then 'over' else 'paid' end as state,
    x.paid - x.quoted as difference
  from (
    select l.id, l.load_number, l.customer_ref, l.customer_id, c.name as customer_name, (${DONE_AT}) as done_at,
      coalesce((select sum(r.amount) from load_rate_item r where r.load_id = l.id), 0) as quoted,
      p.paid, coalesce(p.statements, '{}') as statements, f.first_end
    from load l
      join (select customer_id, min(period_end) as first_end from carrier_statement
        where status = 'recorded' group by customer_id) f on f.customer_id = l.customer_id
      join customer c on c.id = l.customer_id
      left join lateral (
        select sum(e.amount) as paid, array_agg(distinct s.id::text) as statements
        from carrier_statement_line e join carrier_statement s on s.id = e.statement_id
        where e.load_id = l.id and e.kind = 'earning' and s.status = 'recorded') p on true
    where ${which} and (p.paid is not null or not exists (
      select 1 from invoice_load il join invoice i on i.id = il.invoice_id
      where il.load_id = l.id and i.voided_at is null and i.balance = 0))
  ) x
  where x.paid is not null
    or (x.done_at is not null and x.done_at >= to_timestamp(extract(epoch from (x.first_end - ${FIRST_PERIOD_DAYS}::int)::timestamp)))`;

type Raw = {
  id: string;
  load_number: string;
  customer_ref: string | null;
  customer_id: string;
  customer_name: string;
  done_at: string | Date | null;
  quoted: string;
  paid: string | null;
  state: LoadState;
  statements: string[];
};
const loadOf = (r: Raw): StatementLoad => ({
  id: r.id,
  loadNumber: r.load_number,
  customerRef: r.customer_ref,
  customerId: r.customer_id,
  customerName: r.customer_name,
  doneAt: r.done_at === null ? null : new Date(r.done_at),
  quoted: Number(r.quoted),
  paid: r.paid === null ? null : Number(r.paid),
  state: r.state,
  statementIds: r.statements,
});

const SORTS: SortFields<(typeof LOAD_SORTS)[number]> = {
  deliveredAt: [byInstant(sql`y.done_at`)],
  loadNumber: [naturally(sql`y.load_number`)],
  difference: [{ kind: "number", by: sql`y.difference` }],
};

export async function listLoads(
  db: Db,
  q: Paging &
    Place & {
      customerId?: string | undefined;
      state?: LoadState[] | undefined;
      doneFrom?: string | undefined;
      doneTo?: string | undefined;
      q?: string | undefined;
    },
): Promise<Listed<StatementLoad>> {
  const zone = await fleetZone(db);
  const inner = loadsOf(q.customerId ? sql`l.customer_id = ${q.customerId}` : sql`true`);
  const filters = sql.join(
    [
      sql`true`,
      ...(q.state?.length ? [sql`y.state = any(${sql.param(q.state)}::text[])`] : []),
      ...(q.doneFrom ? [sql`y.done_at >= ${dayStart(q.doneFrom, zone)}`] : []),
      ...(q.doneTo ? [sql`y.done_at < ${dayEnd(q.doneTo, zone)}`] : []),
      ...(q.q
        ? [sql`(y.load_number ilike ${containing(q.q)} or y.customer_ref ilike ${containing(q.q)})`]
        : []),
    ],
    sql` and `,
  );
  const { after, by, key } = sorting(sql`y.id`, SORTS, q);
  const res = await db.execute(sql`select y.*, ${key} as key from (${inner}) y
    where ${filters} ${after ? sql`and ${after}` : sql``}
    order by ${sql.join(by, sql`, `)} limit ${q.limit + 1} offset ${q.offset ?? 0}`);
  const rows = res.rows as Array<Raw & { key: Array<string | null> | null }>;
  const total = q.total
    ? Number(
        (
          (await db.execute(sql`select count(*)::int as n from (${inner}) y where ${filters}`)).rows[0] as {
            n: number;
          }
        ).n,
      )
    : undefined;
  return { rows: rows.map(loadOf), total, ...sortedBy(q, rows) };
}

// Those a carrier should have paid by now and has on no statement.
export async function missingLoads(
  db: Db,
  now: Date,
): Promise<Array<StatementLoad & { doneAt: Date; expectedBy: Date }>> {
  const inner = loadsOf(sql`not exists (select 1 from carrier_statement_line e
    join carrier_statement s on s.id = e.statement_id
    where e.load_id = l.id and e.kind = 'earning' and s.status = 'recorded')`);
  const before = new Date(now.getTime() - PAID_WITHIN_DAYS * 86_400_000).toISOString();
  const res = await db.execute(sql`select y.* from (${inner}) y
    where y.done_at < ${before}::timestamptz and y.quoted > 0 order by y.done_at, y.id`);
  return (res.rows as Raw[])
    .map(loadOf)
    .flatMap((l) => (l.doneAt ? [{ ...l, doneAt: l.doneAt, expectedBy: expectedBy(l.doneAt) }] : []));
}
export const expectedBy = (doneAt: Date) => new Date(doneAt.getTime() + PAID_WITHIN_DAYS * 86_400_000);
