import type { HosCycle } from "../config.js";
import { parseAppointment } from "../loads/time.js";

// The US property-carrier limits the planner applies (49 CFR 395.3, and the
// split sleeper berth of 395.1(g)(1)) and what a driver has left of them. A planning aid, never the record of duty status.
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
// A split sleeper berth: two rests of at least 2 hours, one of them at least 7
// hours in the berth, 10 hours or more together. The 11 and the 14 hours are
// then counted from the end of the first, and neither rest counts in the 14.
export const SPLIT_PART = 2 * HOUR;
export const SPLIT_BERTH = 7 * HOUR;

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
  // The last rest of 2 hours or more before the one under way, when the
  // driver is splitting their rest.
  split: SplitRest | null;
};

export type SplitRest = {
  endedAt: number;
  length: number;
  // At least 7 hours of it in a row were in the sleeper berth.
  berth: boolean;
  // Driving since it ended; null: not entered, taken at its most.
  driven: number | null;
  // Whether `window` still counts it, as a log does until the split is done.
  counted: boolean;
};

// A rest that may be, or be paired with, one part of a split.
type Rest = {
  end: number;
  length: number;
  berth: boolean;
  // The driving done in all when it ended.
  mark: number;
  // What leaving it out gives back to the window.
  credit: number;
  // The window entered already leaves it out: all driving counts on it.
  paused?: boolean;
};
const pairs = (a: Rest, b: Rest) => a.length + b.length >= DAILY_REST && (a.berth || b.berth);

// What a rest under way changes, kept as it was when the rest began.
type Daily = {
  drive: number;
  windowEnds: number | null;
  rests: readonly Rest[];
  claim: Rest | null;
  owed: Rest | null;
  unpaired: Rest | null;
  excluded: boolean;
  slept: boolean;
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
  // The split sleeper berth. Off, rests short of 10 hours give nothing back.
  split = false;
  // Rests that a later one may be paired with, oldest first.
  private rests: readonly Rest[] = [];
  // The rest the window leaves out though its other part is still to come,
  // and the same once the driver has driven on the strength of it.
  private claim: Rest | null = null;
  private owed: Rest | null = null;
  // One owed its other part when a full rest came that could not be it.
  private unpaired: Rest | null = null;
  // The window leaves out a rest already paired: it leaves out no other.
  private excluded = false;
  // The last full rest had 7 hours in the berth.
  private slept = false;
  private driven = 0;
  // The rest under way: how things stood before it, since when it has been in
  // the berth, whether that made 7 hours, from when it gives time back, its end.
  private before: Daily | null = null;
  private berthSince: number | null = null;
  private berth = false;
  private creditFrom = 0;
  private current: Rest | null = null;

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
    c.split = this.split;
    c.rests = this.rests;
    c.claim = this.claim;
    c.owed = this.owed;
    c.unpaired = this.unpaired;
    c.excluded = this.excluded;
    c.slept = this.slept;
    c.driven = this.driven;
    c.before = this.before;
    c.berthSince = this.berthSince;
    c.berth = this.berth;
    c.creditFrom = this.creditFrom;
    c.current = this.current;
    return c;
  }

  windowLeft(at: number) {
    return this.windowEnds === null ? WINDOW_LIMIT : this.windowEnds + (this.claim?.credit ?? 0) - at;
  }

  // Whether split rests count from now on, the one under way included. When
  // not, a first part not driven on yet gives nothing back.
  splitting(on = true): this {
    this.split = on;
    if (!on) {
      const drop = (claim: Rest | null) => (claim?.paused ? claim : null);
      this.claim = drop(this.claim);
      if (this.before) this.before = { ...this.before, claim: drop(this.before.claim) };
    }
    if (this.current) this.settle(this.current.end);
    return this;
  }

  // In the middle of a day a split has a part in.
  get midSplit() {
    return this.split && this.windowEnds !== null;
  }

  get inBerth() {
    return this.berthSince !== null;
  }

  // The rest a split still needs, for driving already done on the strength of
  // its first part: how long, and whether in the berth.
  get owes(): { length: number; berth: boolean } | null {
    const owed = this.owed ?? this.unpaired;
    if (!owed) return null;
    const rest = Math.max(SPLIT_PART, DAILY_REST - owed.length);
    return owed.berth ? { length: rest, berth: false } : { length: Math.max(rest, SPLIT_BERTH), berth: true };
  }

  // When the rest under way, or one begun at `at` and spent in the berth,
  // reaches a length that may give time back, soonest first; the last is a
  // full rest.
  splitTimes(at: number): number[] {
    const since = this.restSince ?? at;
    const berth = (this.berthSince ?? at) + SPLIT_BERTH;
    const rests = this.before?.rests ?? this.rests;
    const full = since + DAILY_REST;
    const times = [since + SPLIT_PART, berth];
    for (const r of rests) {
      const enough = since + Math.max(SPLIT_PART, DAILY_REST - r.length);
      times.push(enough, Math.max(enough, berth));
    }
    return [...new Set(times.filter((x) => x < full)), full].sort((a, b) => a - b);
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

  // What comes back at each coming midnight, the next one first, as it is entered.
  recap(): number[] {
    return Array.from({ length: 8 }, (_, i) => this.gains.get(this.day + 1 + i) ?? 0);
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

  rest(from: number, to: number, berth = false) {
    if (to < from) return;
    if (this.restSince === null || !this.before) this.lieDown(this.restSince ?? from, from);
    this.idle(from, to);
    this.passDays(to);
    if (berth) {
      this.berthSince ??= from;
      if (to - this.berthSince >= SPLIT_BERTH) this.berth = true;
    } else this.berthSince = null;
    this.settle(to);
    if (to - (this.restSince as number) >= RESTART) {
      this.cycle = this.rule.limit;
      this.gains.clear();
    }
  }

  private lieDown(since: number, creditFrom: number) {
    this.restSince = since;
    this.creditFrom = creditFrom;
    this.berthSince = null;
    this.berth = false;
    this.before = {
      drive: this.drive,
      windowEnds: this.windowEnds,
      rests: this.rests,
      claim: this.claim,
      owed: this.owed,
      unpaired: this.unpaired,
      excluded: this.excluded,
      slept: this.slept,
    };
  }

  // What the rest under way gives back if it ends at `to`.
  private settle(to: number) {
    const was = this.before as Daily;
    const since = this.restSince as number;
    const length = to - since;
    const rest: Rest = {
      end: to,
      length,
      berth: this.berth,
      mark: this.driven,
      credit: to - Math.max(since, Math.min(this.creditFrom, to)),
    };
    this.current = rest;
    Object.assign(this, was);
    if (length >= DAILY_REST) {
      this.drive = DRIVE_LIMIT;
      this.windowEnds = null;
      this.breakIn = DRIVE_BEFORE_BREAK;
      this.rests = [];
      this.claim = null;
      this.unpaired = was.owed && !pairs(was.owed, rest) ? was.owed : was.unpaired;
      this.owed = null;
      this.excluded = false;
      this.slept = this.berth;
      return;
    }
    if (was.windowEnds === null) {
      this.slept = was.slept || this.berth;
      return;
    }
    if (!this.split || length < SPLIT_PART) return;
    // The latest rest it makes a pair with, unless one owed a pair is left without.
    const first =
      was.owed && !pairs(was.owed, rest) ? undefined : was.rests.filter((r) => pairs(r, rest)).at(-1);
    if (first) {
      this.drive = DRIVE_LIMIT - (this.driven - first.mark);
      this.windowEnds = first.end + WINDOW_LIMIT + length;
      this.rests = was.rests.filter((r) => r.end > first.end);
      this.claim = null;
      this.owed = null;
      this.excluded = true;
    } else if (!was.excluded && !was.owed && rest.credit > (was.claim?.credit ?? 0)) this.claim = rest;
  }

  work(from: number, to: number, driving: boolean) {
    if (to <= from) return;
    if (this.windowEnds === null) {
      // Out of a full rest, which a later part of a split may be paired with.
      this.windowEnds = from + WINDOW_LIMIT;
      this.rests = [{ end: from, length: DAILY_REST, berth: this.slept, mark: this.driven, credit: 0 }];
    } else if (this.current && this.current.length >= SPLIT_PART) this.rests = [...this.rests, this.current];
    this.restSince = null;
    this.before = null;
    this.current = null;
    this.berthSince = null;
    if (driving) {
      this.idleSince = null;
      this.drive -= to - from;
      this.driven += to - from;
      this.breakIn -= to - from;
      if (this.claim && (this.claim.paused || to > this.windowEnds)) this.owed = this.claim;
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
    if (s.split) c.fromSplit(s.split, s.asOf, s.window);
    if (resting) {
      c.restSince = s.restingSince ?? s.asOf;
      c.idleSince = c.restSince;
      // Time already rested may be out of the window entered: only what comes
      // after it is given back.
      c.lieDown(c.restSince, s.asOf);
      if (s.status === "sleeper") {
        c.berthSince = c.restSince;
        c.berth = s.asOf - c.restSince >= SPLIT_BERTH;
      }
      c.rest(s.asOf, s.asOf, s.status === "sleeper");
    }
    return c;
  }

  private fromSplit(s: SplitRest, asOf: number, window: number) {
    this.split = true;
    const most = Math.min(DRIVE_LIMIT - this.drive, Math.max(0, asOf - s.endedAt));
    this.driven = Math.min(s.driven ?? most, most);
    const rest: Rest = { end: s.endedAt, length: s.length, berth: s.berth, mark: 0, credit: 0 };
    this.rests = [rest];
    // After a full rest the window opened when it ended: there is nothing to
    // leave out.
    if (s.length >= DAILY_REST) return;
    if (!s.counted) {
      this.claim = { ...rest, paused: true };
      this.excluded = true;
      // A log shows no less than 0: how long ago the window shut is not known,
      // nor so what leaving the rest out would give.
    } else if (window > 0) this.claim = { ...rest, credit: s.length };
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
  | { usable: false; reason: "none" | "too_old" | "moved_since" | "may_have_rested" };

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
  const inBerth = s.status === "sleeper";
  const slack = activity?.departed ? 0 : ACTIVITY_SLACK;
  if (activity && activity.at > s.asOf + slack && activity.at <= now) {
    if (activity.at - from > RESTING_USABLE) return { usable: false, reason: "too_old" };
    if (!activity.departed) return { usable: false, reason: "moved_since" };
    if (now - activity.at > ON_DUTY_USABLE) return { usable: false, reason: "too_old" };
    clocks.rest(from, activity.at, inBerth);
    // A full rest ends a split entered before it.
    if (!clocks.midSplit) clocks.splitting(false);
    drivenSince(clocks, activity.at, now);
    return { usable: true, clocks, assumedWorkedSince: activity.at };
  }
  if (now - from > RESTING_USABLE) return { usable: false, reason: "too_old" };
  clocks.rest(from, now, inBerth);
  if (!clocks.midSplit) clocks.splitting(false);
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
