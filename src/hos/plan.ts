import { servedFrom } from "../facilities/hours.js";
import {
  BREAK,
  type Clocks,
  DAILY_REST,
  HOUR,
  type HoursLeft,
  hoursLeft,
  MINUTE,
  RESTART,
  SPLIT_BERTH,
} from "./rules.js";

// Runs a truck and its driver, or team, through a list of stops under the
// limits in rules.ts: where the breaks and rests fall, when each stop is
// reached, and what is left on arrival. Pure, like rules.ts.

export type PlanStop = {
  // Miles still to drive to it from the stop before (or from where the truck is).
  miles: number;
  // On-duty time there.
  service: number;
  // Not worked before this.
  opens: number | null;
  // The end of its appointment.
  due: number | null;
  // Late only when it comes more than this after it (src/trips/lateness.ts).
  grace?: number;
  // The first time the place is open that ends after a moment; null: never
  // again. Left out when its hours are not known. What a booked time counts for
  // against them is servedFrom's to say (src/facilities/hours.ts).
  hours?: (at: number) => { start: number; end: number } | null;
};

export type PlanInput = {
  startAt: number;
  // One driver, or a team's two. Copied, never changed.
  crew: readonly Clocks[];
  stops: readonly PlanStop[];
  mph: number;
  // On-duty time before driving after a rest.
  preTrip: number;
  // The truck is already on the road: no pre-trip before the first stretch.
  rolling?: boolean;
  // The drivers rest in a sleeper berth, and may split their rest. plan then
  // looks for where to; `choices` are the ones found, to plan with again. A plan
  // found with none is one of full rests: plan again without `split`.
  split?: boolean;
  choices?: Choices;
};

// What to do at each point of a plan where a split rest could be taken, by its
// place in the plan. At a rest: the shortest that gives enough driving back, or
// all 10 hours. At a break, or when done at a stop: rest this many hours more.
export type Choices = { short: boolean; at: ReadonlyMap<number, "full" | "short" | 0 | 2 | 3 | 7> };

// drive: driving. pre_trip and service: on duty, not driving. wait: early for
// a stop, or it is closed, off duty. break: 30 minutes. rest: 10 hours. split_rest:
// one part of a split rest, in the berth. recap: waiting for
// hours to come back at midnight. restart: 34 hours.
export const PLAN_EVENTS = [
  "drive",
  "pre_trip",
  "service",
  "wait",
  "break",
  "rest",
  "split_rest",
  "recap",
  "restart",
] as const;
export type PlanEventType = (typeof PLAN_EVENTS)[number];
export type PlanEvent = {
  type: PlanEventType;
  from: number;
  to: number;
  // Who drives or works, by place in the crew; null when all rest.
  driver: number | null;
  // The stop driven toward or worked at, by place in the list.
  stop: number;
  miles: number;
  // Miles left to that stop when it ends.
  milesToStop: number;
};

export type StopResult = {
  arrive: number;
  // When work there began.
  begin: number;
  depart: number;
  lateBy: number;
  // After the appointment, a grace or not.
  past: number;
  // Each crew member's hours on arrival.
  left: HoursLeft[];
};

export type PlanResult = {
  startAt: number;
  finishAt: number;
  // How a used-up cycle was dealt with, when the plan ran into it.
  cycle: "recap" | "restart" | null;
  events: PlanEvent[];
  stops: StopResult[];
  // Each crew member's hours at the end.
  left: HoursLeft[];
  // And their clocks, to plan what they do next.
  crew: Clocks[];
  // A full rest was taken since the truck last moved: inspected before it does.
  inspect: boolean;
  driving: number;
  // The points where a split could have been taken, and what was chosen.
  points: Array<"rest" | "pause">;
  choices: Choices | null;
};

type Mode = "recap" | "restart";

// A stretch of driving shorter than this is not worth starting, unless it
// reaches the stop.
const MIN_STINT = 15 * MINUTE;
const MAX_STEPS = 20_000;
// A rest shorter than 10 hours that gives back less driving than this is not
// taken, unless it reaches the stop.
const SPLIT_GAIN = 2 * HOUR;
const FULL_ONLY: Choices = { short: false, at: new Map() };

// Thrown when the stops cannot be reached within the days given.
export class PlanTooLong extends Error {}

function run(input: PlanInput, mode: Mode, horizon: number): PlanResult {
  const split = input.split === true;
  const choices = input.choices ?? FULL_ONLY;
  const points: PlanResult["points"] = [];
  const crew = input.crew.map((c) => c.copy().splitting(split));
  const events: PlanEvent[] = [];
  const results: StopResult[] = [];
  let t = input.startAt;
  let active = 0;
  let inspect = !input.rolling && input.preTrip > 0;
  let usedCycle: Mode | null = null;
  let driving = 0;

  const pass = (type: PlanEventType, to: number, who: number | null, stop: number, miles = 0, left = 0) => {
    crew.forEach((c, i) => {
      if (i === who) c.work(t, to, type === "drive");
      else c.rest(t, to, split);
    });
    const last = events.at(-1);
    if (last && last.type === type && last.driver === who && last.stop === stop && last.to === t) {
      last.to = to;
      last.miles += miles;
      last.milesToStop = left;
    } else if (to > t) events.push({ type, from: t, to, driver: who, stop, miles, milesToStop: left });
    t = to;
    // After a full rest, or the long part of a split one, the truck is
    // inspected before it moves.
    const long = split ? SPLIT_BERTH : DAILY_REST;
    if (who === null && input.preTrip > 0 && crew.every((c) => t - (c.restSince ?? t) >= long)) {
      inspect = true;
    }
  };

  // How long this driver could drive from now, after any pre-trip.
  const couldDrive = (c: Clocks) => {
    const pre = inspect ? input.preTrip : 0;
    return Math.min(c.drive, c.breakIn, c.windowLeft(t) - pre, c.cycle - pre);
  };

  // When this driver, resting from now on, can next drive `short`, and why they wait.
  const ready = (
    c: Clocks,
    short: number,
    toGo: number,
    part: boolean,
  ): { at: number; why: PlanEventType } => {
    const since = c.restSince ?? t;
    const need = short + input.preTrip;
    let at = t;
    let why: PlanEventType = "break";
    if (c.breakIn < short) at = Math.max(at, (c.idleSince ?? t) + BREAK);
    // The first moment from `from` on that a rest, whole or part of a split,
    // leaves driving worth setting off for.
    const partly = (from: number) => {
      const want = Math.max(short, Math.min(SPLIT_GAIN, toGo));
      const times = c.splitTimes(t);
      const full = times.at(-1) as number;
      return (
        times.find((x) => {
          if (x < from) return false;
          const then = c.copy();
          then.rest(t, x, true);
          return Math.min(then.drive, then.windowLeft(x) - input.preTrip) >= want;
        }) ?? Math.max(from, full)
      );
    };
    const daily = () => {
      if (c.drive < short || c.windowLeft(at) < need) {
        const rested = part ? partly(at) : since + DAILY_REST;
        if (rested > at) {
          at = rested;
          if (why === "break") why = rested - since < DAILY_REST ? "split_rest" : "rest";
        }
      }
    };
    daily();
    if (c.cycleAt(at) < need) {
      const restarted = since + RESTART;
      const back = mode === "recap" ? c.recapAt(need, restarted) : null;
      why = back === null ? "restart" : "recap";
      at = Math.max(at, back ?? restarted);
      daily();
    }
    return { at, why };
  };

  const choose = (kind: "rest" | "pause") => {
    points.push(kind);
    return choices.at.get(points.length - 1);
  };
  // Rests in the berth here, as the choices say, until the rest makes that many
  // hours: a part of a split taken before the hours run out.
  const pause = (index: number, miles: number) => {
    const hours = split ? choose("pause") : 0;
    if (typeof hours !== "number" || !hours) return false;
    const since = Math.min(...crew.map((c) => c.restSince ?? t));
    if (since + hours * HOUR <= t) return false;
    pass("split_rest", since + hours * HOUR, null, index, 0, miles);
    return true;
  };

  input.stops.forEach((stop, index) => {
    let miles = stop.miles;
    // Done at the stop before, and going on.
    if (index > 0 && miles > 0) pause(index, miles);
    for (let steps = 0; miles > 1e-6; steps++) {
      if (t > horizon || steps > MAX_STEPS) throw new PlanTooLong();
      const toGo = Math.ceil((miles / input.mph) * HOUR);
      const short = Math.min(MIN_STINT, toGo);
      if (couldDrive(crew[active] as Clocks) < short) {
        // The other driver takes the wheel when they have hours.
        const best = crew.reduce(
          (b, c, i) => (couldDrive(c) > couldDrive(crew[b] as Clocks) ? i : b),
          active,
        );
        if (couldDrive(crew[best] as Clocks) >= short) active = best;
        else {
          const onBreak = crew.every((c) => ready(c, short, toGo, false).why === "break");
          if (onBreak && pause(index, miles)) continue;
          const chosen = split && !onBreak ? (choose("rest") ?? (choices.short ? "short" : "full")) : "full";
          const waits = crew.map((c) => ready(c, short, toGo, chosen === "short"));
          const first = waits.reduce((b, w) => (w.at < b.at ? w : b));
          if (first.why === "recap" || first.why === "restart") usedCycle ??= first.why;
          // Never stand still: a wait that ends now would loop.
          const until = Math.max(first.at, t + MINUTE);
          pass(first.why, until, null, index, 0, miles);
          continue;
        }
      }
      const c = crew[active] as Clocks;
      if (inspect) {
        inspect = false;
        pass("pre_trip", t + input.preTrip, active, index, 0, miles);
        continue;
      }
      const stint = Math.min(toGo, couldDrive(c), c.nextDay(t) - t);
      const covered = stint >= toGo ? miles : (stint / HOUR) * input.mph;
      miles -= covered;
      driving += stint;
      pass("drive", t + stint, active, index, covered, Math.max(0, miles));
    }
    const arrive = t;
    if (arrive > horizon) throw new PlanTooLong();
    const left = crew.map((c) => hoursLeft(c, arrive));
    const begin = stop.hours
      ? servedFrom(stop.hours, { start: stop.opens, due: stop.due }, arrive)
      : Math.max(arrive, stop.opens ?? arrive);
    if (begin === null || begin > horizon) throw new PlanTooLong();
    if (begin > t) pass("wait", begin, null, index);
    pass("service", t + stop.service, active, index);
    // Judged as src/trips/lateness.ts does, a gate found shut included.
    const past = stop.due === null ? 0 : Math.max(0, arrive - stop.due);
    const late = past > 0 && Math.max(arrive, begin) - (stop.due as number) > (stop.grace ?? 0);
    results.push({
      arrive,
      begin,
      depart: t,
      lateBy: late ? past : 0,
      past,
      left,
    });
  });
  return {
    startAt: input.startAt,
    finishAt: t,
    cycle: usedCycle,
    events,
    stops: results,
    left: crew.map((c) => hoursLeft(c, t)),
    crew,
    inspect,
    driving,
    points,
    choices: split ? choices : null,
  };
}

const total = (r: PlanResult, of: "lateBy" | "past") => r.stops.reduce((sum, s) => sum + s[of], 0);

// Less than 0 when `a` is the better plan: less late, then nearer its
// appointments, then done sooner. To the
// second: driving times are fractions, and add up a hair apart.
const seconds = (ms: number) => Math.round(ms / 1000);
const compare = (a: PlanResult, b: PlanResult) =>
  seconds(total(a, "lateBy")) - seconds(total(b, "lateBy")) ||
  seconds(total(a, "past")) - seconds(total(b, "past")) ||
  seconds(a.finishAt) - seconds(b.finishAt);

// How many points of a plan are looked at for a split: some days' worth.
const MAX_POINTS = 24;

// The plan. With a split allowed, the best found by going through the points
// where one could be taken in turn, first to last, keeping each change that
// makes it less late or done sooner; full rests win a tie. Not every
// combination is tried, so a better one may exist: the one given works, and is
// never worse than resting 10 hours each time.
export function plan(input: PlanInput, horizon: number): PlanResult {
  if (!input.split || input.choices) return planWith(input, horizon);
  const attempt = (choices: Choices | null) => {
    try {
      return planWith(choices ? { ...input, choices } : { ...input, split: false }, horizon);
    } catch (err) {
      if (err instanceof PlanTooLong) return null;
      throw err;
    }
  };
  let best = attempt(FULL_ONLY);
  for (const start of [FULL_ONLY, { short: true, at: new Map() } satisfies Choices]) {
    let found = attempt(start);
    if (!found) continue;
    for (let i = 0; i < Math.min(found.points.length, MAX_POINTS); i++) {
      const held = found.choices as Choices;
      const options =
        found.points[i] === "rest" ? ([held.short ? "full" : "short"] as const) : ([2, 3, 7] as const);
      for (const option of options) {
        const tried = attempt({ short: held.short, at: new Map(held.at).set(i, option) });
        if (tried && compare(tried, found) < 0) found = tried;
      }
    }
    if (!best || compare(found, best) < 0) best = found;
  }
  const whole = attempt(null);
  if (whole && (!best || compare(whole, best) < 0)) best = whole;
  if (!best) throw new PlanTooLong();
  return best;
}

// The plan for given choices, with whichever answer to a used-up cycle is less
// late, then done sooner: waiting for hours to come back at midnight, or a
// 34-hour restart.
function planWith(input: PlanInput, horizon: number): PlanResult {
  const attempt = (mode: Mode) => {
    try {
      return run(input, mode, horizon);
    } catch (err) {
      if (err instanceof PlanTooLong) return null;
      throw err;
    }
  };
  const recap = attempt("recap");
  if (recap && recap.cycle === null) return recap;
  const restart = attempt("restart");
  if (!recap || !restart) {
    const only = recap ?? restart;
    if (!only) throw new PlanTooLong();
    return only;
  }
  return compare(restart, recap) < 0 ? restart : recap;
}

const owes = (r: PlanResult) => r.crew.some((c) => c.owes);

const COARSE = HOUR;
const FINE = 15 * MINUTE;
const LOOK_AHEAD = 14 * 24 * HOUR;

// A late start, to a quarter of an hour, that still makes every appointment,
// the crew resting until then. Looked for an hour at a time from the latest
// down, so a window shorter than that can be missed: it may be early, never
// too late. Null when leaving at startAt is
// late already, or nothing is due. It aims for the appointments themselves:
// a grace is for what goes wrong on the way. Nor does it count on the rest of a split
// that leaving at startAt does not.
export function leaveBy(input: PlanInput, horizon: number): PlanResult | null {
  let owing = true;
  const startingAt = (at: number) => {
    const crew = input.crew.map((c) => {
      const rested = c.copy();
      rested.rest(input.startAt, at, rested.inBerth);
      return rested;
    });
    try {
      const result = plan({ ...input, startAt: at, crew }, horizon);
      return total(result, "past") === 0 && (owing || !owes(result)) ? result : null;
    } catch (err) {
      if (err instanceof PlanTooLong) return null;
      throw err;
    }
  };
  // No start after this makes some stop even with no rest on the way.
  let latest = Number.POSITIVE_INFINITY;
  let ahead = 0;
  for (const s of input.stops) {
    ahead += (s.miles / input.mph) * HOUR;
    if (s.due !== null) latest = Math.min(latest, s.due - ahead);
    ahead += s.service;
  }
  if (!Number.isFinite(latest)) return null;
  latest = Math.min(latest, input.startAt + LOOK_AHEAD);
  const now = startingAt(input.startAt);
  if (!now) return null;
  owing = owes(now);
  const top = input.startAt + Math.floor((latest - input.startAt) / FINE) * FINE;
  for (let at = top; at > input.startAt; at -= COARSE) {
    if (!startingAt(at)) continue;
    for (let later = Math.min(top, at + COARSE - FINE); later > at; later -= FINE) {
      const found = startingAt(later);
      if (found) return found;
    }
    return startingAt(at);
  }
  return now;
}
