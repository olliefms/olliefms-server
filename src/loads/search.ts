import { type SQL, sql } from "drizzle-orm";
import { customer, facility, load, loadStop, trip, tripStop } from "../db/schema/index.js";
import { containing, instantSql, type TimeWindow, worthNarrowing } from "../http/listFilters.js";

// The load list's window and text conditions, on a select from load.

// Loads whose span, from their first stop time to their last, meets the
// window, each stop's times read as for a trip (src/trips/search.ts) from the
// trip stop that works it: on a trip not cancelled and not skipped, as the load
// shows (coverageOf, src/trips/coverage.ts). The ETA is a trip's, which the
// load does not show, so it counts only for a caller who reads every trip's
// stops. A load under way (open, reached at a stop and not yet delivered: a
// delivery stop has no departure, as for its deliveredAt) takes in now;
// that too is read from what the load shows, never from its trip's status.
export function inWindow({ from, to }: TimeWindow, now: Date, etas: boolean): SQL {
  const eta = etas ? sql`ts.eta` : sql`null::timestamptz`;
  const start = sql`min(coalesce(ts.actual_arrival, least(${eta}, ls.appointment_start)))`;
  const end = sql`max(case
    when ts.actual_departure is not null then ts.actual_departure
    when ts.actual_arrival is not null then greatest(ts.actual_arrival, ls.appointment_start)
    else greatest(${eta}, ls.appointment_end, ls.appointment_start) end)`;
  const underWay = sql`(bool_or(l.status = 'open') and bool_or(ts.actual_arrival is not null)
    and bool_or(ls.type = 'delivery' and ts.actual_departure is null))`;
  const having = [sql`${start} is not null`];
  if (to) having.push(sql`(${start} < ${instantSql(to)} or ${now < to ? underWay : sql`false`})`);
  if (from) having.push(sql`(${end} >= ${instantSql(from)} or ${from <= now ? underWay : sql`false`})`);
  return sql`${load}.id in (
    select ls.load_id from ${loadStop} ls
      join ${load} l on l.id = ls.load_id
      left join (${tripStop} ts join ${trip} t on t.id = ts.trip_id)
        on ts.load_stop_id = ls.id and ts.skipped_at is null and t.cancelled_at is null
    where ${from && worthNarrowing(from, now) ? sql`ls.load_id in (${maybeEndingFrom(from, now)})` : sql`true`}
    group by ls.load_id having ${sql.join(having, sql` and `)})`;
}

// Every load that could end at this instant or later, and some that don't:
// found from indexes, so a list of today's loads need not read the whole history.
function maybeEndingFrom(from: Date, now: Date): SQL {
  const at = instantSql(from);
  // The open loads not delivered, for those under way: not every open load,
  // since a fleet that bills elsewhere leaves all of its loads open.
  const undelivered = sql`select ls.load_id from ${load} l join ${loadStop} ls on ls.load_id = l.id
    where l.status = 'open' and ls.type = 'delivery' and not exists (
      select 1 from ${tripStop} ts join ${trip} t on t.id = ts.trip_id
      where ts.load_stop_id = ls.id and ts.actual_departure is not null
        and ts.skipped_at is null and t.cancelled_at is null)
    union all `;
  return sql`${from <= now ? undelivered : sql``}select ls.load_id from ${loadStop} ls
      where ls.appointment_start >= ${at} or ls.appointment_end >= ${at}
    union all select ls.load_id from ${tripStop} ts join ${loadStop} ls on ls.id = ts.load_stop_id
      where ts.actual_departure >= ${at} or ts.actual_arrival >= ${at} or ts.eta >= ${at}`;
}

// Loads with this text in their number, the customer's reference or name, the
// number of a trip working one of their stops, or a stop's place (its label,
// its facility's name, or its city and state) or reference. All of it is shown
// with loads:read.
export function loadMatches(text: string): SQL {
  const like = containing(text);
  const ids = [
    sql`select l.id from ${load} l where l.load_number ilike ${like} or l.customer_ref ilike ${like}
      or l.customer_id in (select c.id from ${customer} c where c.name ilike ${like})`,
    sql`select ls.load_id from ${loadStop} ls where ls.label ilike ${like} or ls.reference ilike ${like}
      or ls.facility_id in (select f.id from ${facility} f
        where f.name ilike ${like} or f.city || ', ' || f.state ilike ${like})`,
    sql`select ls.load_id from ${trip} t join ${tripStop} ts on ts.trip_id = t.id
      join ${loadStop} ls on ls.id = ts.load_stop_id
      where t.trip_number ilike ${like} and t.cancelled_at is null and ts.skipped_at is null`,
  ];
  return sql`${load}.id in (${sql.join(ids, sql` union all `)})`;
}
