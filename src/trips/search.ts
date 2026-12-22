import { type SQL, sql } from "drizzle-orm";
import {
  driver,
  facility,
  load,
  loadStop,
  trailer,
  trip,
  tripStop,
  tripTrailer,
  truck,
} from "../db/schema/index.js";
import { containing, instantSql, type TimeWindow, worthNarrowing } from "../http/listFilters.js";

// The trip list's window and text conditions, on a select from trip.

// Trips whose span, from their first stop time to their last, meets the window.
//
// A stop's own span. Reached: from its arrival to its departure, or while the
// truck is still there to its appointment if that is later (freight is not
// served before it). Not reached: from the earlier of its ETA and appointment
// to the later of them, so a late truck shows both on the day it was due and
// on the day it will come. A skipped stop has none. A trip under way
// (dispatched, not yet delivered) takes in now, however far off its stops are.
//
// ts is a trip stop, ls the load stop it serves, if any.
export function inWindow({ from, to }: TimeWindow, now: Date): SQL {
  const planStart = sql`coalesce(ts.appointment_start, ls.appointment_start)`;
  const planEnd = sql`coalesce(ts.appointment_end, ls.appointment_end)`;
  const start = sql`min(coalesce(ts.actual_arrival, least(ts.eta, ${planStart})))`;
  const end = sql`max(case
    when ts.actual_departure is not null then ts.actual_departure
    when ts.actual_arrival is not null then greatest(ts.actual_arrival, ${planStart})
    else greatest(ts.eta, ${planEnd}, ${planStart}) end)`;
  const underWay = sql`bool_or(t.status in ('dispatched', 'in_transit'))`;
  const having = [sql`${start} is not null`];
  if (to) having.push(sql`(${start} < ${instantSql(to)} or ${now < to ? underWay : sql`false`})`);
  if (from) having.push(sql`(${end} >= ${instantSql(from)} or ${from <= now ? underWay : sql`false`})`);
  return sql`${trip}.id in (
    select ts.trip_id from ${tripStop} ts
      join ${trip} t on t.id = ts.trip_id
      left join ${loadStop} ls on ls.id = ts.load_stop_id
    where ts.skipped_at is null and ${from && worthNarrowing(from, now) ? sql`ts.trip_id in (${maybeEndingFrom(from)})` : sql`true`}
    group by ts.trip_id having ${sql.join(having, sql` and `)})`;
}

// Every trip that could end at this instant or later, and some that don't:
// found from indexes, so a list of today's trips never reads the whole history.
function maybeEndingFrom(from: Date): SQL {
  const at = instantSql(from);
  return sql`select t.id from ${trip} t where t.status in ('dispatched', 'in_transit')
    union all select ts.trip_id from ${tripStop} ts where ts.actual_departure >= ${at}
      or ts.actual_arrival >= ${at} or ts.eta >= ${at} or ts.appointment_start >= ${at} or ts.appointment_end >= ${at}
    union all select ts.trip_id from ${loadStop} ls join ${tripStop} ts on ts.load_stop_id = ls.id
      where ls.appointment_start >= ${at} or ls.appointment_end >= ${at}`;
}

// Trips with this text in their number, their truck's or a trailer's unit
// number or a driver's name, and, only for a caller shown the stops, in a
// load's number or a stop's place: the name it goes by, its facility's name,
// or its city and state.
export function tripMatches(text: string, stops: boolean): SQL {
  const like = containing(text);
  const place = sql`select f.id from ${facility} f
    where f.name ilike ${like} or f.city || ', ' || f.state ilike ${like}`;
  const drivers = sql`select d.id from ${driver} d where d.name ilike ${like}`;
  const ids = [
    sql`select t.id from ${trip} t where t.trip_number ilike ${like}
      or t.truck_id in (select k.id from ${truck} k where k.unit_number ilike ${like})
      or t.driver_id in (${drivers}) or t.co_driver_id in (${drivers})`,
    sql`select tt.trip_id from ${tripTrailer} tt join ${trailer} r on r.id = tt.trailer_id
      where r.unit_number ilike ${like}`,
  ];
  if (stops) {
    ids.push(
      sql`select ts.trip_id from ${load} l join ${loadStop} ls on ls.load_id = l.id
        join ${tripStop} ts on ts.load_stop_id = ls.id where l.load_number ilike ${like}`,
      sql`select ts.trip_id from ${tripStop} ts where ts.facility_id in (${place}) or ts.label ilike ${like}`,
      // A load stop's own label shows only where the trip stop has none.
      sql`select ts.trip_id from ${tripStop} ts join ${loadStop} ls on ls.id = ts.load_stop_id
        where ls.facility_id in (${place}) or (ts.label is null and ls.label ilike ${like})`,
    );
  }
  return sql`${trip}.id in (${sql.join(ids, sql` union all `)})`;
}
