import type { HosCycle } from "../config.js";
import { parseAppointment } from "../loads/time.js";

// The US property-carrier limits the planner applies (49 CFR 395.3) and what a
// driver has left of them. A planning aid, never the record of duty status.
// Everything here is pure: no database, no clock of its own. Durations are
// milliseconds; the API speaks minutes.

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

export const DRIVE_LIMIT = 11 * HOUR;
export const WINDOW_LIMIT = 14 * HOUR;
export const DRIVE_BEFORE_BREAK = 8 * HOUR;
export const BREAK = 30 * MINUTE;
export const DAILY_REST = 10 * HOUR;
export const RESTART = 34 * HOUR;

export const CYCLES: Record<HosCycle, { limit: number; days: number }> = {
  "70_8": { limit: 70 * HOUR, days: 8 },
  "60_7": { limit: 60 * HOUR, days: 7 },
};

export const DUTY_STATUSES = ["off_duty", "sleeper", "driving", "on_duty"] as const;
export type DutyStatus = (typeof DUTY_STATUSES)[number];
export const isResting = (s: DutyStatus) => s === "off_duty" || s === "sleeper";

// What a driver had left at a moment, as the driver or the office entered it.
export type Statement = {
  asOf: number;
  status: DutyStatus;
  drive: number;
  window: number;
  cycle: number;
  // Driving time before a 30-minute break is due; null when not entered.
  breakIn: number | null;
  // When the rest under way began; null: at asOf.
  restingSince: number | null;
  // On-duty time that comes back at each coming midnight, the next one first.
  recap: number[];
};

// The start of each day in a zone, from the day holding `from`. The 60 and 70
// hour limits count whole days, so hours come back at these moments.
export function midnights(from: number, count: number, timeZone: string): number[] {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date(from));
  const base = Date.parse(`${day}T00:00:00Z`);
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const date = new Date(base + i * 24 * HOUR).toISOString().slice(0, 10);
    // A few zones change their clocks at midnight: that day starts at 1.
    const at = ["00:00", "01:00"]
      .map((time) => parseAppointment(`${date}T${time}`, timeZone))
      .find((p) => p.ok);
    out.push(at?.ok ? at.at.getTime() : base + i * 24 * HOUR);
  }
  return out;
}

// One driver's clocks, moved forward by resting and working.
export class Clocks {
  drive = DRIVE_LIMIT;
  // When the 14-hour window shuts; null while it has not opened.
  windowEnds: number | null = null;
  breakIn = DRIVE_BEFORE_BREAK;
  cycle: number;
  // Since when the driver has been off duty, and since when not driving.
  restSince: number | null = null;
  idleSince: number | null = null;
  // On-duty time coming back at the start of a day, by its index in `days`.
  private gains = new Map<number, number>();
  private day = 0;

  constructor(
    private readonly rule: { limit: number; days: number },
    private readonly days: readonly number[],
    at: number,
  ) {
    this.cycle = rule.limit;
    this.day = this.dayOf(at);
  }

  private dayOf(at: number) {
    let i = 0;
    while (i + 1 < this.days.length && (this.days[i + 1] as number) <= at) i++;
    return i;
  }

  copy(): Clocks {
    const c = new Clocks(this.rule, this.days, this.days[0] ?? 0);
    c.drive = this.drive;
    c.windowEnds = this.windowEnds;
    c.breakIn = this.breakIn;
    c.cycle = this.cycle;
    c.restSince = this.restSince;
    c.idleSince = this.idleSince;
    c.gains = new Map(this.gains);
    c.day = this.day;
    return c;
  }

  windowLeft(at: number) {
    return this.windowEnds === null ? WINDOW_LIMIT : this.windowEnds - at;
  }

  // The next day start after `at`, where hours may come back.
  nextDay(at: number): number {
    return this.days.find((d) => d > at) ?? Number.POSITIVE_INFINITY;
  }

  // The first day start before `until` at which at least `need` of the cycle
  // is back; null when waiting that long does not give it.
  recapAt(need: number, until: number): number | null {
    let cycle = this.cycle;
    for (let i = this.day + 1; i < this.days.length && (this.days[i] as number) < until; i++) {
      cycle += this.gains.get(i) ?? 0;
      if (cycle >= need) return this.days[i] as number;
    }
    return null;
  }

  // The cycle time left at a later moment, resting until then.
  cycleAt(at: number): number {
    let cycle = this.cycle;
    for (let i = this.day + 1; i < this.days.length && (this.days[i] as number) <= at; i++) {
      cycle = Math.min(this.rule.limit, cycle + (this.gains.get(i) ?? 0));
    }
    return cycle;
  }

  private passDays(to: number) {
    while (this.day + 1 < this.days.length && (this.days[this.day + 1] as number) <= to) {
      this.day++;
      const back = this.gains.get(this.day);
      if (back) this.cycle = Math.min(this.rule.limit, this.cycle + back);
      this.gains.delete(this.day);
    }
  }

  private idle(from: number, to: number) {
    this.idleSince ??= from;
    if (to - this.idleSince >= BREAK) this.breakIn = DRIVE_BEFORE_BREAK;
  }

  rest(from: number, to: number) {
    if (to < from) return;
    this.restSince ??= from;
    this.idle(from, to);
    this.passDays(to);
    if (to - this.restSince >= DAILY_REST) {
      this.drive = DRIVE_LIMIT;
      this.windowEnds = null;
      this.breakIn = DRIVE_BEFORE_BREAK;
    }
    if (to - this.restSince >= RESTART) {
      this.cycle = this.rule.limit;
      this.gains.clear();
    }
  }

  work(from: number, to: number, driving: boolean) {
    if (to <= from) return;
    this.restSince = null;
    this.windowEnds ??= from + WINDOW_LIMIT;
    if (driving) {
      this.idleSince = null;
      this.drive -= to - from;
      this.breakIn -= to - from;
    } else this.idle(from, to);
    let at = from;
    while (at < to) {
      this.passDays(at);
      const until = Math.min(to, this.nextDay(at));
      this.cycle -= until - at;
      // Counted against this day and the ones after it, then back.
      const back = this.day + this.rule.days;
      this.gains.set(back, (this.gains.get(back) ?? 0) + until - at);
      at = until;
    }
    this.passDays(to);
  }

  // Sets the clocks to what was entered, at its asOf.
  static from(s: Statement, rule: { limit: number; days: number }, days: readonly number[]): Clocks {
    const c = new Clocks(rule, days, s.asOf);
    c.drive = Math.min(s.drive, DRIVE_LIMIT);
    c.cycle = Math.min(s.cycle, rule.limit);
    // Not entered: what the driving already done since the last rest leaves,
    // had none of it been broken up.
    c.breakIn = s.breakIn ?? Math.max(0, DRIVE_BEFORE_BREAK - (DRIVE_LIMIT - c.drive));
    s.recap.forEach((back, i) => {
      c.gains.set(c.day + 1 + i, back);
    });
    const resting = isResting(s.status);
    c.windowEnds = resting && s.window >= WINDOW_LIMIT ? null : s.asOf + s.window;
    if (resting) {
      c.restSince = s.restingSince ?? s.asOf;
      c.idleSince = c.restSince;
      c.rest(s.asOf, s.asOf);
    }
    return c;
  }
}

// How long hours entered on duty stay usable, and hours entered at rest.
export const ON_DUTY_USABLE = 14 * HOUR;
export const RESTING_USABLE = 7 * 24 * HOUR;
// An arrival this soon after the statement does not contradict a rest: the
// driver parked and then said so. Leaving a stop always ends one.
export const ACTIVITY_SLACK = 30 * MINUTE;

// The first stop time recorded for the driver after the statement.
export type Activity = { at: number; departed: boolean };

export type Projection =
  | { usable: true; clocks: Clocks; assumedWorkedSince: number | null }
  | { usable: false; reason: "none" | "too_old" | "moved_since" };

// Whole minutes only, as hours are entered: a few seconds must not make a
// driver who just has the time for a run stop for a break short of its end.
const drivenSince = (c: Clocks, from: number, now: number) =>
  c.work(from, from + Math.floor((now - from) / MINUTE) * MINUTE, true);

// The clocks now, from what was entered. A driver at rest is taken to have
// rested ever since, until a trip stop they left says otherwise; one on duty
// to have driven ever since, the worst case. Hours too old for that, or that
// a trip contradicts, are not used.
export function project(
  s: Statement | null,
  activity: Activity | null,
  now: number,
  rule: { limit: number; days: number },
  days: readonly number[],
): Projection {
  if (!s) return { usable: false, reason: "none" };
  const clocks = Clocks.from(s, rule, days);
  const from = Math.min(s.asOf, now);
  if (!isResting(s.status)) {
    if (now - from > ON_DUTY_USABLE) return { usable: false, reason: "too_old" };
    drivenSince(clocks, from, now);
    return { usable: true, clocks, assumedWorkedSince: from };
  }
  const slack = activity?.departed ? 0 : ACTIVITY_SLACK;
  if (activity && activity.at > s.asOf + slack && activity.at <= now) {
    if (activity.at - from > RESTING_USABLE) return { usable: false, reason: "too_old" };
    if (!activity.departed) return { usable: false, reason: "moved_since" };
    if (now - activity.at > ON_DUTY_USABLE) return { usable: false, reason: "too_old" };
    clocks.rest(from, activity.at);
    drivenSince(clocks, activity.at, now);
    return { usable: true, clocks, assumedWorkedSince: activity.at };
  }
  if (now - from > RESTING_USABLE) return { usable: false, reason: "too_old" };
  clocks.rest(from, now);
  return { usable: true, clocks, assumedWorkedSince: null };
}

export type HoursLeft = {
  drive: number;
  window: number;
  cycle: number;
  breakIn: number;
  // The least of the four: how long the driver may drive from here without stopping.
  drivable: number;
};

export function hoursLeft(c: Clocks, at: number): HoursLeft {
  const left = (v: number) => Math.max(0, v);
  const drive = left(c.drive);
  const window = left(c.windowLeft(at));
  const cycle = left(c.cycle);
  const breakIn = left(c.breakIn);
  return { drive, window, cycle, breakIn, drivable: Math.min(drive, window, cycle, breakIn) };
}
