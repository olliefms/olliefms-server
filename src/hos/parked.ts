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
// How near a stop's coordinates is beside it, and how far a large site reaches.
const BESIDE_MILES = 0.5;
const SITE_MILES = 3;

export type Box = { south: number; west: number; north: number; east: number };

// What consecutive positions say of the time between them. still: no faster
// than walking pace; moving: faster; silent: too long apart to say.
export type Chunk = Box & {
  from: number;
  to: number;
  kind: "still" | "moving" | "silent";
  // What the odometer says it drove, wherever it ended up.
  miles?: number;
  // Begun before the time asked about: it may all have happened by then.
  spans?: boolean;
};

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
type Span = { from: number; to: number; box: Box | null };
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
  const push = (kind: "moving" | "unseen", from: number, to: number, box: Box | null) => {
    const last = out.at(-1);
    if (last?.kind === kind && last.to === from) {
      last.to = to;
      last.box = last.box && box ? around(last.box, box) : (last.box ?? box);
    } else out.push({ kind, from, to, box });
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
    if (c.kind === "moving") push("moving", from, to, c);
    else if (across(c) <= SAME_PLACE_MILES && !c.miles) stand(from, to, c, c.kind === "still");
    else push(c.kind === "still" ? "moving" : "unseen", from, to, c);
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

// Being beside a stop is enough, whatever times it has: they may be entered
// late, or never. Its times count only where the truck may have been there.
function atStop(stay: { from: number; to: number; box: Box }, stops: readonly StopVisit[]) {
  const { south, west, north, east } = stay.box;
  return stops.some((s) => {
    const away =
      s.lat === null || s.lng === null
        ? null
        : haversineMiles((south + north) / 2, (west + east) / 2, s.lat, s.lng);
    if (away !== null && away <= BESIDE_MILES) return true;
    if (s.arrived === null || (away !== null && away > SITE_MILES)) return false;
    return Math.min(stay.to, s.departed ?? stay.to) - Math.max(stay.from, s.arrived) > STOP_OVERLAP;
  });
}

// When a truck left where its driver was entered as at rest, going more than a
// mile from there however slowly or often it halted; null when it did not. It
// may be moved about within the mile: it left when it last stood 30 minutes.
// Gone from where it was not seen to rest, it is not known to have rested.
export function leftAt(chunks: readonly Chunk[], since: number): number | null {
  let rested: Box | null = null;
  let away: number | null = null;
  let spot: { from: number; box: Box } | null = null;
  const unseen = (chunks[0]?.from ?? since) - since > SEEN_EVERY;
  for (const c of chunks) {
    // Parked, and entered as at rest between two positions.
    if (c.spans && c.to - since <= SEEN_EVERY) continue;
    const whole: Box = rested ? around(rested, c) : c;
    if (across(whole) > WENT_MILES || (c.miles ?? 0) > WENT_MILES) {
      return unseen ? since : Math.max(since, away ?? c.from);
    }
    if (c.kind !== "still") spot = null;
    else if (spot && across(around(spot.box, c)) <= SAME_PLACE_MILES) spot.box = around(spot.box, c);
    else spot = { from: c.from, box: c };
    if (!rested) {
      if (c.kind !== "moving") rested = c;
      continue;
    }
    const settled = spot !== null && c.to - spot.from >= SHORTEST_STAY;
    if (settled || across(whole) <= SAME_PLACE_MILES) away = null;
    else away ??= c.from;
  }
  return null;
}

// The clocks as somebody would enter them.
export type Clocked = {
  asOf: number;
  resting: number | null;
  left: HoursLeft;
  recap: number[];
};

// The time parked to ask about: the latest of 10 hours or more, else the latest
// of 30 minutes or more.
export type ParkedStay = {
  from: number;
  // Null: still there.
  to: number | null;
  atStop: boolean;
  // rest: 10 hours or more, counted as off duty; unconfirmed: as long, but
  // where or how it was seen leaves it to the driver; short: under 10 hours,
  // counted as on duty.
  counted: "rest" | "unconfirmed" | "short";
  // The hours at the end of it had the driver been off duty through it and the
  // estimated rests before it, or on duty through them all: neither passes a
  // guess on as something somebody said.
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

// A split is left as it was entered, giving nothing back yet: recordHours keeps
// it with the entry (src/hos/carry.ts), and the clocks work it out again.
const clocked = (c: Clocks, at: number, resting: number | null): Clocked => {
  c.splitting(false);
  return { asOf: at, resting, left: hoursLeft(c, at), recap: c.recap() };
};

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
  const clocks = Clocks.from(s, rule, days);
  let since = s.asOf;
  if (isResting(s.status)) {
    const left = leftAt(seen, s.asOf);
    // A stop's times that say otherwise, sooner, are for project() to judge.
    if (left === null || (activity && activity.at < left - SHORTEST_STAY)) return asEntered();
    clocks.rest(s.asOf, left, s.status === "sleeper");
    if (!clocks.midSplit) clocks.splitting(false);
    since = left;
  }
  const pieces = piecesOf(seen, since, now);
  // The same with every estimated rest counted as on duty.
  const worst = clocks.copy();
  const seenAt = Math.min(now, Math.max(...seen.map((c) => c.to)));
  const estimate: Estimate = { seenAt, rests: [], stay: null };
  // Hours that may have been a full rest: nothing is known until one is sure.
  let doubt = false;
  // Such hours in which the truck was nowhere to be seen: no time parked to ask about.
  let lost = false;
  let unseenSince: number | null = null;
  const work = (from: number, to: number, how: "driving" | "standing" | "unseen") => {
    unseenSince = how === "unseen" ? (unseenSince ?? from) : null;
    for (const c of [clocks, worst]) c.work(from, to, how !== "standing");
  };
  const ask = (from: number, to: number, here: boolean, counted: ParkedStay["counted"], going: boolean) => {
    if (counted === "short" && (lost || (estimate.stay && estimate.stay.counted !== "short"))) return;
    const offDuty = clocks.copy();
    offDuty.rest(from, to);
    const onDuty = worst.copy();
    onDuty.work(from, to, false);
    estimate.stay = {
      from,
      to: going ? null : to,
      atStop: here,
      counted,
      // One that is over is entered as back on duty: nothing else would say when
      // it ended, and a rest entered goes on until the truck is a mile away.
      offDuty: clocked(offDuty, to, going ? from : null),
      onDuty: clocked(onDuty, to, null),
    };
  };
  for (const p of pieces) {
    if (p.kind !== "stay") {
      if (p.kind === "unseen" && p.to - p.from >= DAILY_REST) {
        doubt = true;
        lost = true;
        estimate.stay = null;
      }
      work(p.from, p.to, p.kind === "moving" ? "driving" : "unseen");
      continue;
    }
    const halt = p.to - p.from < SHORTEST_STAY;
    const here = !halt && atStop(p, track.stops);
    const sure = here ? [] : p.parts.filter((x) => x.seen && x.to - x.from >= DAILY_REST);
    if (!halt && !sure.length) {
      const long = p.to - p.from >= DAILY_REST;
      ask(p.from, p.to, here, long ? "unconfirmed" : "short", p.to === now);
      if (long) doubt = true;
    }
    for (const part of p.parts) {
      if (!sure.includes(part)) {
        work(part.from, part.to, !part.seen ? "unseen" : halt ? "driving" : "standing");
        continue;
      }
      // Still there, though not heard from for a while.
      ask(part.from, part.to, here, "rest", p.to === now);
      unseenSince = null;
      clocks.rest(part.from, part.to);
      if (!clocks.midSplit) clocks.splitting(false);
      worst.work(part.from, part.to, false);
      estimate.rests.push({ from: part.from, to: part.to });
      doubt = false;
      lost = false;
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
