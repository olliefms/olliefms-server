import { DRIVE_LIMIT, HOUR, isResting, MINUTE, midnights, RESTART, SPLIT_PART } from "./rules.js";
import type { HoursInput, HoursRow, SplitInput } from "./store.js";

// What an entry that leaves out recapMinutes or split keeps of the driver's
// entry before it. A tablet that takes the four clocks off a log screen knows
// neither, and must not wipe out what the driver told their phone. Hours kept
// wrongly would plan a driver past the limit, so each is kept only when
// nothing between the two entries can have ended it.

export type Before = Pick<
  HoursRow,
  | "asOf"
  | "status"
  | "driveMinutes"
  | "windowMinutes"
  | "cycleMinutes"
  | "restingSince"
  | "recapMinutes"
  | "splitEndedAt"
  | "splitMinutes"
  | "splitSleeper"
  | "splitDrivenMinutes"
  | "splitCounted"
>;

// How many entries back the start of a rest is looked for.
export const CARRY_LOOKS_BACK = 20;
const SPLIT_KEPT_MS = 48 * HOUR;
// Entries are typed in by hand, some minutes after the clocks were read.
const LATE = 15 * MINUTE;

// before: the driver's entries up to asOf, the latest first. zones: the home
// terminal's; or, when it is not known, all those it may be.
export function carried(
  before: readonly Before[],
  input: HoursInput,
  asOf: Date,
  zones: readonly string[],
  cycleLimit: number,
): Pick<HoursInput, "recapMinutes" | "split"> {
  const last = before[0];
  if (!last) return { recapMinutes: input.recapMinutes, split: input.split };
  return {
    recapMinutes: input.recapMinutes ?? recapLeft(before, last, input, asOf, zones, cycleLimit),
    split: input.split === undefined ? splitLeft(before, last, input, asOf) : input.split,
  };
}

// The midnights gone by since have given theirs back already. A 34-hour
// restart gives all of it back, so none is kept unless the driver was on duty
// less than 34 hours ago.
function recapLeft(
  before: readonly Before[],
  last: Before,
  input: HoursInput,
  asOf: Date,
  zones: readonly string[],
  cycleLimit: number,
): number[] | undefined {
  if (!last.recapMinutes.length) return undefined;
  const from = lastWorked(before);
  if (!from) return undefined;
  const since = Math.min(from.at, input.restingSince?.getTime() ?? asOf.getTime());
  if (asOf.getTime() - since >= RESTART - LATE) return undefined;
  const counts = zones.map((zone) => midnightsSince(last, asOf, zone));
  const passed = counts[0];
  // Which days are over is not known: what comes back would be a day out.
  if (passed == null || counts.some((n) => n !== passed)) return undefined;
  const sum = (list: number[]) => list.reduce((total, m) => total + m, 0);
  // More left than those midnights gave: another one, or a restart, came between.
  const most = last.cycleMinutes + sum(last.recapMinutes.slice(0, passed)) + LATE / MINUTE;
  if (input.cycleMinutes > most) return undefined;
  const left = last.recapMinutes.slice(passed);
  // More than the hours used: the two entries do not agree.
  return sum(left) > cycleLimit / MINUTE - input.cycleMinutes ? undefined : left;
}

// Null when the entry before came so soon after midnight that its clocks may
// have been read the day before.
function midnightsSince(last: Before, asOf: Date, zone: string): number | null {
  const told = last.asOf.getTime();
  const days = midnights(told - LATE, last.recapMinutes.length + 2, zone);
  if (days.some((at) => at > told - LATE && at <= told)) return null;
  return days.filter((at) => at > told && at <= asOf.getTime()).length;
}

// The latest moment the entries say the driver had not begun the rest under
// way at the last of them, and that entry's driving time left. Only entries
// after `floor` are looked at. Null when they do not say.
function lastWorked(
  before: readonly Before[],
  floor = Number.NEGATIVE_INFINITY,
): { at: number; driveMinutes: number } | null {
  const last = before[0] as Before;
  let began: number | null = null;
  // An entry at rest that does not say since when: it may have been earlier.
  let unknown = false;
  for (const row of before) {
    if (row.asOf.getTime() <= floor) break;
    if (!isResting(row.status)) {
      if (began === null || unknown) return { at: row.asOf.getTime(), driveMinutes: row.driveMinutes };
      break;
    }
    if (row.restingSince) {
      began = Math.min(began ?? Number.POSITIVE_INFINITY, row.restingSince.getTime());
      unknown = false;
    } else unknown = true;
  }
  return began === null || unknown ? null : { at: began, driveMinutes: last.driveMinutes };
}

// Kept while no other rest of 2 hours can have been taken since: that one
// would be its pair, or stand in its place. The time not spent driving, by the
// two entries' driving time left, says so.
function splitLeft(
  before: readonly Before[],
  last: Before,
  input: HoursInput,
  asOf: Date,
): SplitInput | null {
  if (!last.splitEndedAt || last.splitMinutes === null) return null;
  const ended = last.splitEndedAt.getTime();
  const until = (input.restingSince ?? asOf).getTime();
  if (ended >= until || asOf.getTime() - ended > SPLIT_KEPT_MS) return null;
  const from = lastWorked(before, ended);
  if (!from) return null;
  const driven = from.driveMinutes - input.driveMinutes;
  const drivenSince = last.driveMinutes - input.driveMinutes;
  if (driven < 0 || drivenSince < 0 || until - from.at - driven * MINUTE >= SPLIT_PART - LATE) return null;
  // A window longer than the one before allows: a rest has been left out of
  // it, so this one may be used up.
  const elapsed = asOf.getTime() - last.asOf.getTime();
  if (input.windowMinutes * MINUTE > Math.max(0, last.windowMinutes * MINUTE - elapsed) + LATE) return null;
  const since = last.splitDrivenMinutes === null ? null : last.splitDrivenMinutes + drivenSince;
  const most = Math.min(DRIVE_LIMIT / MINUTE - input.driveMinutes, (until - ended) / MINUTE);
  return {
    endedAt: last.splitEndedAt,
    minutes: last.splitMinutes,
    sleeper: last.splitSleeper === true,
    drivenMinutes: since !== null && since <= most ? since : null,
    countedInWindow: last.splitCounted === true,
  };
}
