import { type SQL, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import {
  customer,
  expense,
  invoice,
  load,
  loadRateItem,
  loadStop,
  trip,
  tripStop,
  truck,
} from "../db/schema/index.js";
import { fleetZone } from "../fleet/common.js";
import { midnight } from "../fleet/days.js";
import { cents } from "../loads/store.js";

// How the company did over some days, beside the same number of days before
// (docs/design/performance.md). Every figure is worked out from the records when
// asked, and the database adds it up: nothing here reads a record at a time.
// Days are the company's (fleetZone).
//
// - A trip and its miles count on the day it was delivered.
// - A stop counts on the day the truck arrived.
// - A load's revenue counts on the day the load was delivered; an
//   administrative load's and a TONU's on the day of its invoice, or without
//   one the day it was entered or cancelled. An invoiced load nobody recorded a
//   delivery of, such as one moved from another system, counts on its invoice's
//   day too.
// - An expense counts on the day it was incurred, once it is approved, and only
//   when the company carries it.

type Db = Pick<Tx, "select" | "execute">;

const DAY_MS = 86_400_000;
export const plusDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
export const daysIn = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;

export type Days = { from: string; to: string };

// The days asked for in pieces of `every` days, counted back from the last one,
// so only the first can be shorter.
export function piecesOf({ from, to }: Days, every: number): Days[] {
  const out: Days[] = [];
  for (let end = to; end >= from; end = plusDays(end, -every)) {
    const start = plusDays(end, 1 - every);
    out.unshift({ from: start < from ? from : start, to: end });
  }
  return out;
}

export type OnTime = { onTime: number; of: number };
export type Work = {
  trips: number;
  tripsWithoutMiles: number;
  loadedMiles: number;
  emptyMiles: number;
  pickups: OnTime;
  deliveries: OnTime;
};
export type Revenue = { loads: number; loadsWithoutRevenue: number; cents: number };
export type Spending = { cents: number; byCategory: Record<string, number> };

const noWork = (): Work => ({
  trips: 0,
  tripsWithoutMiles: 0,
  loadedMiles: 0,
  emptyMiles: 0,
  pickups: { onTime: 0, of: 0 },
  deliveries: { onTime: 0, of: 0 },
});
const tenths = (n: number) => Math.round(n * 10) / 10;
function addWork(a: Work, b: Work) {
  a.trips += b.trips;
  a.tripsWithoutMiles += b.tripsWithoutMiles;
  a.loadedMiles = tenths(a.loadedMiles + b.loadedMiles);
  a.emptyMiles = tenths(a.emptyMiles + b.emptyMiles);
  for (const what of ["pickups", "deliveries"] as const) {
    a[what].onTime += b[what].onTime;
    a[what].of += b[what].of;
  }
}

export type TruckWork = { id: string; unitNumber: string } & Work;
export type CustomerRevenue = { id: string; name: string } & Revenue;

export type Performance = {
  timeZone: string;
  previous: Days;
  pieces: Days[];
  // By piece, the days before first.
  work: Work[] | null;
  revenue: Revenue[] | null;
  spending: Spending[] | null;
  trucks: TruckWork[] | null;
  customers: CustomerRevenue[] | null;
};

export type Wanted = { work: boolean; revenue: boolean; spending: boolean; trucks: boolean };

const TOP_CUSTOMERS = 10;

export async function performanceOf(db: Db, days: Days, every: number, wanted: Wanted): Promise<Performance> {
  const timeZone = await fleetZone(db);
  const previous = { from: plusDays(days.from, -daysIn(days.from, days.to)), to: plusDays(days.from, -1) };
  const pieces = piecesOf(days, every);
  const all = [previous, ...pieces];
  const after = plusDays(days.to, 1);

  // Where each piece begins, and where the last one ends: once as moments and
  // once as dates. width_bucket then says which piece something is in, from 1.
  const starts = [...all.map((p) => p.from), after];
  const list = (each: SQL[]) => sql.join(each, sql`, `);
  const moment = (day: string) => sql`to_timestamp(${midnight(day, timeZone) / 1000}::float8)`;
  const first = moment(previous.from);
  const end = moment(after);
  const pieceAt = (at: SQL) => sql`width_bucket(${at}, array[${list(starts.map(moment))}])`;
  const pieceOn = (on: SQL) => sql`width_bucket(${on}, array[${list(starts.map((d) => sql`${d}::date`))}])`;
  const none = <T>(make: () => T) => all.map(make);
  type Row = Record<string, string | number | null>;
  const rowsOf = async (query: SQL) => (await db.execute(query)).rows as Row[];

  let work: Work[] | null = null;
  let trucks: TruckWork[] | null = null;
  if (wanted.work) {
    work = none(noWork);
    const byTruck = new Map<string, Work>();
    const count = (row: Row, one: Work) => {
      const piece = Number(row.piece) - 1;
      const into = work?.[piece];
      if (into) addWork(into, one);
      if (piece < 1 || !row.truck) return;
      const id = String(row.truck);
      const own = byTruck.get(id) ?? noWork();
      byTruck.set(id, own);
      addWork(own, one);
    };
    const trips = await rowsOf(sql`
      select ${pieceAt(sql`t.delivered_at`)} as piece, t.truck_id as truck, count(*)::int as trips,
        (count(*) filter (where t.loaded_miles is null or t.deadhead_miles is null))::int as bare,
        coalesce(sum(t.loaded_miles), 0)::float8 as loaded, coalesce(sum(t.deadhead_miles), 0)::float8 as empty
      from ${trip} t
      where t.cancelled_at is null and t.delivered_at >= ${first} and t.delivered_at < ${end}
      group by 1, 2`);
    for (const r of trips)
      count(r, {
        ...noWork(),
        trips: Number(r.trips),
        tripsWithoutMiles: Number(r.bare),
        loadedMiles: Number(r.loaded),
        emptyMiles: Number(r.empty),
      });
    // On time as src/trips/lateness.ts has it: by the end of the appointment and
    // the stop's grace, to the minute. A stop with no booked time, or whose
    // arrival nobody saw, is neither.
    const stops = await rowsOf(sql`
      select ${pieceAt(sql`s.actual_arrival`)} as piece, t.truck_id as truck, l.type, count(*)::int as "of",
        (count(*) filter (where s.actual_arrival
          < coalesce(l.appointment_end, l.appointment_start) + interval '30 seconds'
            + coalesce(l.arrival_grace_minutes, o.arrival_grace_minutes, c.arrival_grace_minutes, 0) * interval '1 minute'))::int as on_time
      from ${tripStop} s
      join ${trip} t on t.id = s.trip_id
      join ${loadStop} l on l.id = s.load_stop_id
      join ${load} o on o.id = l.load_id
      join ${customer} c on c.id = o.customer_id
      where t.cancelled_at is null and s.skipped_at is null and l.appointment_start is not null
        and s.actual_departure is distinct from s.actual_arrival
        and s.actual_arrival >= ${first} and s.actual_arrival < ${end}
      group by 1, 2, 3`);
    for (const r of stops)
      count(r, {
        ...noWork(),
        [r.type === "pickup" ? "pickups" : "deliveries"]: { onTime: Number(r.on_time), of: Number(r.of) },
      });
    if (wanted.trucks) {
      // Every truck in the fleet, so that one that did nothing shows, and any
      // archived since that did something.
      const fleet = await db
        .select({ id: truck.id, unitNumber: truck.unitNumber, archivedAt: truck.archivedAt })
        .from(truck);
      trucks = fleet
        .filter(({ id, archivedAt }) => archivedAt === null || byTruck.has(id))
        .map(({ id, unitNumber }) => ({ id, unitNumber, ...(byTruck.get(id) ?? noWork()) }))
        .sort(
          (a, b) =>
            b.loadedMiles + b.emptyMiles - (a.loadedMiles + a.emptyMiles) ||
            b.trips - a.trips ||
            a.unitNumber.localeCompare(b.unitNumber, "en", { numeric: true }),
        );
    }
  }

  let revenue: Revenue[] | null = null;
  let customers: CustomerRevenue[] | null = null;
  if (wanted.revenue) {
    revenue = none(() => ({ loads: 0, loadsWithoutRevenue: 0, cents: 0 }));
    // Delivered as in src/trips/coverage.ts: every delivery stop left, on a trip
    // not cancelled. The loads left at some delivery in these days are few, so
    // only theirs are looked at.
    const rows = await rowsOf(sql`
      with near as (
        select distinct l.load_id from ${tripStop} s join ${loadStop} l on l.id = s.load_stop_id
        where l.type = 'delivery' and s.actual_departure >= ${first} and s.actual_departure < ${end}
      ),
      left_at as (
        select l.load_id, l.id, max(s.actual_departure) filter (where t.id is not null) as at
        from near n
        join ${loadStop} l on l.load_id = n.load_id and l.type = 'delivery'
        left join ${tripStop} s on s.load_stop_id = l.id and s.skipped_at is null
        left join ${trip} t on t.id = s.trip_id and t.cancelled_at is null
        group by l.load_id, l.id
      ),
      delivered as (
        select load_id, max(at) as at from left_at group by load_id having bool_and(at is not null)
      ),
      counted as (
        select o.id, o.customer_id, ${pieceAt(sql`d.at`)} as piece, false as fee_only
        from delivered d join ${load} o on o.id = d.load_id
        where o.cancelled_at is null and o.kind = 'freight' and d.at >= ${first} and d.at < ${end}
        union all
        select o.id, o.customer_id,
          case when i.id is null then ${pieceAt(sql`coalesce(o.cancelled_at, o.created_at)`)}
            else ${pieceOn(sql`i.invoiced_on`)} end,
          -- The lines booked stay on a TONU until the fee takes their place.
          o.cancelled_at is not null and i.id is null
        from ${load} o left join ${invoice} i on i.id = o.invoice_id
        where ((o.kind = 'administrative' and o.cancelled_at is null) or o.cancel_reason = 'tonu')
          and case when i.id is null
            then coalesce(o.cancelled_at, o.created_at) >= ${first} and coalesce(o.cancelled_at, o.created_at) < ${end}
            else i.invoiced_on >= ${previous.from}::date and i.invoiced_on < ${after}::date end
        union all
        select o.id, o.customer_id, ${pieceOn(sql`i.invoiced_on`)}, false
        from ${invoice} i join ${load} o on o.invoice_id = i.id
        where o.kind = 'freight' and o.cancelled_at is null
          and i.invoiced_on >= ${previous.from}::date and i.invoiced_on < ${after}::date
          and coalesce((
            select bool_or(not exists (
              select 1 from ${tripStop} s join ${trip} t on t.id = s.trip_id and t.cancelled_at is null
              where s.load_stop_id = l.id and s.skipped_at is null and s.actual_departure is not null))
            from ${loadStop} l where l.load_id = o.id and l.type = 'delivery'), true)
      )
      select c.piece, c.customer_id as customer, count(*)::int as loads,
        (count(*) filter (where r.total is null))::int as bare, coalesce(sum(r.total), 0)::text as total
      from counted c
      left join lateral (
        select sum(amount) as total from ${loadRateItem}
        where load_id = c.id and (not c.fee_only or type = 'tonu')) r on true
      group by 1, 2`);
    const byCustomer = new Map<string, Revenue>();
    for (const r of rows) {
      const piece = Number(r.piece) - 1;
      const own = byCustomer.get(String(r.customer)) ?? { loads: 0, loadsWithoutRevenue: 0, cents: 0 };
      if (piece > 0) byCustomer.set(String(r.customer), own);
      for (const into of piece > 0 ? [revenue[piece], own] : [revenue[piece]]) {
        if (!into) continue;
        into.loads += Number(r.loads);
        into.loadsWithoutRevenue += Number(r.bare);
        into.cents += cents(String(r.total));
      }
    }
    const top = [...byCustomer].sort(([, a], [, b]) => b.cents - a.cents || b.loads - a.loads);
    const most = top.slice(0, TOP_CUSTOMERS);
    const names = new Map(
      most.length
        ? (
            await rowsOf(
              sql`select id, name from ${customer} where id in (${list(most.map(([id]) => sql`${id}::uuid`))})`,
            )
          ).map((r) => [String(r.id), String(r.name)])
        : [],
    );
    customers = most.map(([id, own]) => ({ id, name: names.get(id) ?? "", ...own }));
  }

  let spending: Spending[] | null = null;
  if (wanted.spending) {
    spending = none(() => ({ cents: 0, byCategory: {} }));
    const rows = await rowsOf(sql`
      select ${pieceOn(sql`e.incurred_on`)} as piece, e.category, sum(e.approved_amount)::text as total
      from ${expense} e
      where e.status = 'approved' and e.charge_to = 'fleet'
        and e.incurred_on >= ${previous.from}::date and e.incurred_on < ${after}::date
      group by 1, 2`);
    for (const r of rows) {
      const into = spending[Number(r.piece) - 1];
      if (!into) continue;
      const amount = cents(String(r.total));
      into.cents += amount;
      into.byCategory[String(r.category)] = amount;
    }
  }

  return { timeZone, previous, pieces, work, revenue, spending, trucks, customers };
}

// Several pieces as one.
export function sumWork(all: Work[]): Work {
  const out = noWork();
  for (const one of all) addWork(out, one);
  return out;
}
export const sumRevenue = (all: Revenue[]): Revenue =>
  all.reduce(
    (a, b) => ({
      loads: a.loads + b.loads,
      loadsWithoutRevenue: a.loadsWithoutRevenue + b.loadsWithoutRevenue,
      cents: a.cents + b.cents,
    }),
    { loads: 0, loadsWithoutRevenue: 0, cents: 0 },
  );
export function sumSpending(all: Spending[]): Spending {
  const out: Spending = { cents: 0, byCategory: {} };
  for (const one of all) {
    out.cents += one.cents;
    for (const [category, amount] of Object.entries(one.byCategory))
      out.byCategory[category] = (out.byCategory[category] ?? 0) + amount;
  }
  return out;
}
