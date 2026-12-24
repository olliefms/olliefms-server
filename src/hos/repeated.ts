import { DRIVE_LIMIT, hoursLeft, isResting, MINUTE, project, type Statement, WINDOW_LIMIT } from "./rules.js";
import type { HoursRow } from "./store.js";

// An entry whose rest began long ago may only repeat it from the entry before:
// an app that fills in what was entered last sends the old start back with the
// clocks somebody corrected, though the driver has driven in between. Counted
// as unbroken, that rest would hide the driving and give hours nobody has.

// Apps keep times to the second, people type them to the minute.
const SAME = MINUTE;
// Clocks are entered in whole minutes.
const ROUNDED = 2 * MINUTE;

export type Repeated = {
  driverId: string;
  // The time between the two entries, in which the rest must not have ended.
  since: Date;
  until: Date;
  // An entry in between said the driver was on duty.
  worked: boolean;
};

// The rest this entry goes on with, since the first entry that told of it, when
// its clocks are not what that rest would have left: a driver who enters the
// clocks of an unbroken rest is believed, whatever the truck did meanwhile.
// earlier: the driver's entries since it began, the latest first.
export function repeatedRest(
  row: HoursRow,
  earlier: readonly HoursRow[],
  statementOf: (row: HoursRow) => Statement,
  rule: { limit: number; days: number },
  days: readonly number[],
): Repeated | null {
  const began = row.restingSince?.getTime();
  const asOf = row.asOf.getTime();
  if (began === undefined || !isResting(row.status)) return null;
  const at = earlier.findLastIndex(
    (e) =>
      isResting(e.status) &&
      e.asOf < row.asOf &&
      Math.abs((e.restingSince ?? e.asOf).getTime() - began) <= SAME,
  );
  const first = earlier[at];
  if (!first) return null;
  // What an unbroken rest would have left. Past a week it has given all back.
  const rested = project(statementOf(first), null, asOf, rule, days);
  const left = rested.usable
    ? hoursLeft(rested.clocks, asOf)
    : { drive: DRIVE_LIMIT, window: WINDOW_LIMIT, cycle: rule.limit };
  const said = (minutes: number, whole: number) => Math.abs(minutes * MINUTE - whole) <= ROUNDED;
  if (
    said(row.driveMinutes, left.drive) &&
    said(row.windowMinutes, left.window) &&
    said(row.cycleMinutes, left.cycle)
  ) {
    return null;
  }
  return {
    driverId: row.driverId,
    since: first.asOf,
    until: row.asOf,
    worked: earlier.slice(0, at).some((e) => !isResting(e.status)),
  };
}
