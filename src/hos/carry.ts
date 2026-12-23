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
  | "restingSince"
  | "recapMinutes"
  | "splitEndedAt"
  | "splitMinutes"
  | "splitSleeper"
  | "splitDrivenMinutes"
  | "splitCounted"
>;

// How many entries back the last time on duty is looked for.
export const CARRY_LOOKS_BACK = 20;
const SPLIT_KEPT_MS = 48 * HOUR;
// Entries are typed in by hand, some minutes after the clock was read.
const WINDOW_SLACK = 15;

// before: the driver's entries up to asOf, the latest first.
export function carried(
  before: readonly Before[],
  input: HoursInput,
  asOf: Date,
  zone: string,
  cycleLimit: number,
): Pick<HoursInput, "recapMinutes" | "split"> {
  const last = before[0];
  if (!last) return { recapMinutes: input.recapMinutes, split: input.split };
  return {
    recapMinutes: input.recapMinutes ?? recapLeft(before, last, input, asOf, zone, cycleLimit),
    split: input.split === undefined ? splitLeft(last, input, asOf) : input.split,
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
  zone: string,
  cycleLimit: number,
): number[] | undefined {
  if (!last.recapMinutes.length) return undefined;
  const duty = lastOnDuty(before);
  const since = Math.min(duty ?? Number.NEGATIVE_INFINITY, input.restingSince?.getTime() ?? asOf.getTime());
  if (asOf.getTime() - since >= RESTART) return undefined;
  const passed = midnights(last.asOf.getTime(), last.recapMinutes.length + 1, zone).filter(
    (at) => at > last.asOf.getTime() && at <= asOf.getTime(),
  ).length;
  const left = last.recapMinutes.slice(passed);
  // More than the hours used: the two entries do not agree.
  const used = cycleLimit / MINUTE - input.cycleMinutes;
  return left.reduce((sum, m) => sum + m, 0) > used ? undefined : left;
}

// The latest moment the entries say the driver was not yet at rest.
function lastOnDuty(before: readonly Before[]): number | null {
  for (const row of before) {
    if (!isResting(row.status)) return row.asOf.getTime();
    if (row.restingSince) return row.restingSince.getTime();
  }
  return null;
}

// Kept while no other rest of 2 hours can have been taken since: that one
// would be its pair, or stand in its place. The time not spent driving, by the
// two entries' driving time left, says so.
function splitLeft(last: Before, input: HoursInput, asOf: Date): SplitInput | null {
  if (!last.splitEndedAt || last.splitMinutes === null) return null;
  const from = ((isResting(last.status) && last.restingSince) || last.asOf).getTime();
  const until = (input.restingSince ?? asOf).getTime();
  const driven = last.driveMinutes - input.driveMinutes;
  if (driven < 0 || until - from - driven * MINUTE >= SPLIT_PART) return null;
  if (last.splitEndedAt.getTime() >= until) return null;
  if (asOf.getTime() - last.splitEndedAt.getTime() > SPLIT_KEPT_MS) return null;
  const since = last.splitDrivenMinutes === null ? null : last.splitDrivenMinutes + driven;
  const most = Math.min(
    DRIVE_LIMIT / MINUTE - input.driveMinutes,
    (until - last.splitEndedAt.getTime()) / MINUTE,
  );
  const elapsed = (asOf.getTime() - last.asOf.getTime()) / MINUTE;
  return {
    endedAt: last.splitEndedAt,
    minutes: last.splitMinutes,
    sleeper: last.splitSleeper === true,
    drivenMinutes: since !== null && since <= most ? since : null,
    // A window longer than the one before allows leaves the rest out already.
    countedInWindow:
      last.splitCounted === true && input.windowMinutes <= last.windowMinutes - elapsed + WINDOW_SLACK,
  };
}
