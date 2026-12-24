import { haversineMiles } from "../ifta/distance.js";
import {
  type Activity,
  Clocks,
  DAILY_REST,
  DRIVE_LIMIT,
  HOUR,
  type HoursLeft,
  hoursLeft,
  isResting,
  MINUTE,
  ON_DUTY_USABLE,
  type Projection,
  project,
  RESTING_USABLE,
  type Statement,
  WINDOW_LIMIT,
} from "./rules.js";

// A driver's clocks carried on from the hours entered by what their truck was
// seen to do since (docs/design/parked-breaks.md). Pure: src/hos/track.ts reads
// the positions. Hours a person entered always stand as of their asOf; only
// what comes after is worked out, and whatever was not seen counts as driving,
// the worst case. A parked truck proves the driver was not driving it, which is
// all a 30-minute break needs. It does not prove they were off duty, which 10
// hours need: those are counted, marked as an estimate, and never at a pickup
// or delivery.

// How long two positions of a truck in the same place may lie apart for it to
// have stood there in between: a tablet off its charger sends one every 30
// minutes.
export const SEEN_EVERY = 35 * MINUTE;
// Within how far a truck counts as in the same place, GPS error included.
const SAME_PLACE_MILES = 0.25;
// Shorter halts are traffic, lights and queues.
const SHORTEST_STAY = 30 * MINUTE;
// A rest someone entered ends only when the truck really goes somewhere.
const WENT_MILES = 1;
// Leaving a stop and parking next door may be seen a little out of step.
const STOP_OVERLAP = 10 * MINUTE;

export type Box = { south: number; west: number; north: number; east: number };

// What consecutive positions say of the time between them. still: no faster
// than walking pace; moving: faster; silent: too long apart to say.
export type Chunk = Box & { from: number; to: number; kind: "still" | "moving" | "silent"; steps: number };

// A pickup or delivery on one of the driver's trips. arrived null: not recorded.
export type StopVisit = {
  arrived: number | null;
  departed: number | null;
  lat: number | null;
  lng: number | null;
};

export type Track = { chunks: Chunk[]; stops: StopVisit[] };

type Part = { from: number; to: number; seen: boolean };
type Stay = { kind: "stay"; from: number; to: number; box: Box; parts: Part[] };
type Span = { from: number; to: number; box: Box | null; steps: number };
type Piece = Stay | ({ kind: "moving" } & Span) | ({ kind: "unseen" } & Span);

const across = (b: Box) => haversineMiles(b.south, b.west, b.north, b.east);
const around = (a: Box, b: Box): Box => ({
  south: Math.min(a.south, b.south),
  west: Math.min(a.west, b.west),
  north: Math.max(a.north, b.north),
  east: Math.max(a.east, b.east),
});

// The time from `since` to now as stays in one place, moves and what was not seen.
export function piecesOf(chunks: readonly Chunk[], since: number, now: number): Piece[] {
  const out: Piece[] = [];
  let at = since;
  const push = (kind: "moving" | "unseen", from: number, to: number, box: Box | null, steps = 0) => {
    const last = out.at(-1);
    if (last?.kind === kind && last.to === from) {
      last.to = to;
      last.steps += steps;
      last.box = last.box && box ? around(last.box, box) : (last.box ?? box);
    } else out.push({ kind, from, to, box, steps });
  };
  const stand = (from: number, to: number, box: Box, seen: boolean) => {
    const last = out.at(-1);
    if (last?.kind === "stay" && last.to === from) {
      const whole = around(last.box, box);
      if (across(whole) <= SAME_PLACE_MILES) {
        const part = last.parts.at(-1) as Part;
        if (part.seen === seen) part.to = to;
        else last.parts.push({ from, to, seen });
        last.to = to;
        last.box = whole;
        return;
      }
    }
    out.push({ kind: "stay", from, to, box, parts: [{ from, to, seen }] });
  };
  for (const c of chunks) {
    const from = Math.max(c.from, at);
    const to = Math.min(c.to, now);
    if (to <= from) continue;
    if (from > at) push("unseen", at, from, null);
    if (c.kind === "moving") push("moving", from, to, c, c.steps);
    else if (across(c) <= SAME_PLACE_MILES) stand(from, to, c, c.kind === "still");
    else push(c.kind === "still" ? "moving" : "unseen", from, to, c, c.steps);
    at = to;
  }
  const last = out.at(-1);
  if (now > at) {
    const lately = now - at <= SEEN_EVERY;
    if (last?.kind === "stay" && last.to === at) stand(at, now, last.box, lately);
    else push(last?.kind === "moving" && lately ? "moving" : "unseen", at, now, null);
  }
  return out;
}

function atStop(stay: { from: number; to: number; box: Box }, stops: readonly StopVisit[]) {
  return stops.some((s) => {
    if (s.arrived !== null) {
      return Math.min(stay.to, s.departed ?? stay.to) - Math.max(stay.from, s.arrived) > STOP_OVERLAP;
    }
    // Its arrival may never be written: being beside it is enough.
    if (s.lat === null || s.lng === null) return false;
    const { south, west, north, east } = stay.box;
    return haversineMiles((south + north) / 2, (west + east) / 2, s.lat, s.lng) <= 2 * SAME_PLACE_MILES;
  });
}

// The clocks as somebody would enter them.
export type Clocked = {
  asOf: number;
  resting: number | null;
  left: HoursLeft;
  recap: number[];
};

// The latest time the truck stood for 30 minutes or more, and what became of it.
export type ParkedStay = {
  from: number;
  // Null: still there.
  to: number | null;
  atStop: boolean;
  // rest: 10 hours or more, counted as off duty; unconfirmed: as long, but
  // where or how it was seen leaves it to the driver; short: under 10 hours,
  // counted as on duty.
  counted: "rest" | "unconfirmed" | "short";
  // The hours at the end of it had the driver been off duty through it, or on duty.
  offDuty: Clocked;
  onDuty: Clocked;
};

export type Estimate = {
  // The last moment the truck was seen.
  seenAt: number;
  // Rests of 10 hours or more counted as off duty since the hours were entered.
  rests: Array<{ from: number; to: number }>;
  stay: ParkedStay | null;
};

const clocked = (c: Clocks, at: number, resting: number | null): Clocked => ({
  asOf: at,
  resting,
  left: hoursLeft(c, at),
  recap: c.recap(),
});

export type Estimated = { projection: Projection; estimate: Estimate | null };

export function projectSeen(
  s: Statement | null,
  activity: Activity | null,
  track: Track | null,
  now: number,
  rule: { limit: number; days: number },
  days: readonly number[],
): Estimated {
  const asEntered = () => ({ projection: project(s, activity, now, rule, days), estimate: null });
  const seen = track?.chunks.filter((c) => s && c.to > s.asOf && c.from < now) ?? [];
  if (!s || !track || !seen.length || now - s.asOf > RESTING_USABLE) return asEntered();
  let pieces = piecesOf(seen, s.asOf, now);
  const clocks = Clocks.from(s, rule, days);
  if (isResting(s.status)) {
    // Rested, as entered, until the truck went somewhere: there and back in one
    // odd position is the GPS.
    const went = pieces.findIndex(
      (p) => p.kind !== "stay" && p.box && across(p.box) > WENT_MILES && (p.kind === "unseen" || p.steps > 2),
    );
    const first = pieces[went];
    // A stop's times that say otherwise, sooner, are for project() to judge.
    if (!first || (activity && activity.at < first.from - SHORTEST_STAY)) return asEntered();
    clocks.rest(s.asOf, first.from, s.status === "sleeper");
    if (!clocks.midSplit) clocks.splitting(false);
    pieces = pieces.slice(went);
  }
  const seenAt = Math.min(now, Math.max(...seen.map((c) => c.to)));
  const estimate: Estimate = { seenAt, rests: [], stay: null };
  // Hours that may have been a full rest: nothing is known until one is sure.
  let doubt = false;
  let unseenSince: number | null = null;
  const unseen = (from: number, to: number) => {
    unseenSince ??= from;
    clocks.work(from, to, true);
  };
  for (const p of pieces) {
    if (p.kind === "moving") {
      unseenSince = null;
      clocks.work(p.from, p.to, true);
      continue;
    }
    if (p.kind === "unseen") {
      if (p.to - p.from >= DAILY_REST) doubt = true;
      unseen(p.from, p.to);
      continue;
    }
    if (p.to - p.from < SHORTEST_STAY) {
      for (const part of p.parts) {
        if (part.seen) {
          unseenSince = null;
          clocks.work(part.from, part.to, true);
        } else unseen(part.from, part.to);
      }
      continue;
    }
    const here = atStop(p, track.stops);
    const sure = here ? [] : p.parts.filter((x) => x.seen && x.to - x.from >= DAILY_REST);
    const long = p.to - p.from >= DAILY_REST;
    const as = (work: (c: Clocks) => void) => {
      const c = clocks.copy();
      work(c);
      return c;
    };
    const rested = sure.at(-1) ?? p;
    estimate.stay = {
      from: rested.from,
      to: rested.to === now ? null : rested.to,
      atStop: here,
      counted: sure.length ? "rest" : long ? "unconfirmed" : "short",
      offDuty: clocked(
        as((c) => c.rest(rested.from, rested.to)),
        rested.to,
        rested.from,
      ),
      onDuty: clocked(
        as((c) => c.work(rested.from, rested.to, false)),
        rested.to,
        null,
      ),
    };
    if (long && !sure.length) doubt = true;
    for (const part of p.parts) {
      if (!part.seen) {
        unseen(part.from, part.to);
        continue;
      }
      unseenSince = null;
      if (!sure.includes(part)) {
        clocks.work(part.from, part.to, false);
        continue;
      }
      clocks.rest(part.from, part.to);
      if (!clocks.midSplit) clocks.splitting(false);
      estimate.rests.push({ from: part.from, to: part.to });
      doubt = false;
    }
  }
  if (doubt) return { projection: { usable: false, reason: "may_have_rested" }, estimate };
  if (unseenSince !== null && now - unseenSince > ON_DUTY_USABLE) {
    return { projection: { usable: false, reason: "too_old" }, estimate };
  }
  return { projection: { usable: true, clocks, assumedWorkedSince: unseenSince }, estimate };
}

// Hours as they are entered: whole minutes, never more than was left, nor more
// than the limits take.
export function asEntry(c: Clocked, cycleLimit: number) {
  const whole = (ms: number, most: number) => Math.floor(Math.min(ms, most) / MINUTE);
  const cycleMinutes = whole(c.left.cycle, cycleLimit);
  let used = cycleLimit / MINUTE - cycleMinutes;
  const recapMinutes = c.recap.map((ms) => {
    const back = Math.min(used, whole(ms, 24 * HOUR));
    used -= back;
    return back;
  });
  while (recapMinutes.at(-1) === 0) recapMinutes.pop();
  return {
    asOf: new Date(c.asOf).toISOString(),
    status: c.resting === null ? ("on_duty" as const) : ("off_duty" as const),
    driveMinutes: whole(c.left.drive, DRIVE_LIMIT),
    windowMinutes: whole(c.left.window, WINDOW_LIMIT),
    cycleMinutes,
    breakMinutes: whole(c.left.breakIn, 8 * HOUR),
    restingSince: c.resting === null ? null : new Date(c.resting).toISOString(),
    recapMinutes,
  };
}
