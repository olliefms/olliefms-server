import { type SQL, sql } from "drizzle-orm";
import { instantOf } from "../loads/time.js";

// Which local day a stored moment falls on, asked in SQL. The database is
// given the moments a day begins and ends, worked out here, and never the
// zone's name: it refuses some of the names a terminal or stop may have
// (US/Central) and reads an offset backwards (-05:00). So no `at time zone`
// with a stored zone, anywhere.

const DAY_MS = 86_400_000;
// Dates before this are taken in UTC: no zone's clocks go back that far.
const FIRST = Date.parse("1000-01-01T00:00:00Z");

// The moment a day (YYYY-MM-DD), or the day so many after it, begins in a zone.
export function midnight(day: string, zone: string, plus = 0): number {
  const utc = Date.parse(`${day}T00:00:00Z`) + plus * DAY_MS;
  return utc < FIRST ? utc : instantOf(utc, zone);
}
const moment = (ms: number): SQL => sql`to_timestamp(${ms / 1000}::float8)`;
// The same in SQL: when a day begins, and when it is over.
export const dayStart = (day: string, zone: string): SQL => moment(midnight(day, zone));
export const dayEnd = (day: string, zone: string): SQL => moment(midnight(day, zone, 1));

// The hour (0 to 23) the clocks show in a zone.
export const hourIn = (at: Date, zone: string): number =>
  Number(new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "2-digit", hourCycle: "h23" }).format(at));
