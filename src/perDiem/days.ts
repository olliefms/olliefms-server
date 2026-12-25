import type { AwayKind } from "../db/schema/index.js";
import { midnight } from "../fleet/days.js";
import { haversineMiles, localDay } from "../ifta/distance.js";

// Which days a driver was away from home overnight, worked out from where
// their truck was (docs/design/per-diem.md). No database here: src/perDiem/
// count.ts reads what this needs and writes what it says.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// This long at home ends a time away; less is passing through.
export const HOME_STAY = 6 * HOUR;
// A night's rest: this long in one place.
export const REST = 7 * HOUR;
const SAME_PLACE_MILES = 1;
// How fast a truck gets somewhere, where nothing was heard on the way.
const MPH = 50;
// Not heard from for this long, with no trip under way, the driver was
// somewhere else.
const LOST = 3 * DAY;
// A silence longer than the drive by this much hides when it was made.
const LATE = HOUR;
// First heard from this far out, the truck had been driving unheard.
const FAR = HOUR;
// A trip that ended before reading began may be why a driver is still out.
const OUT_AT_MOST = 35 * DAY;

// Where a driver's truck was at a moment; stop: only a trip's stop says so.
export type Seen = { at: number; lat: number; lng: number; stop?: boolean };
export type Place = { lat: number; lng: number };
export type Span = { from: number; to: number };
// began: when it really started, at its first stop; null: not there yet. A trip
// is dispatched days ahead at times, which says nothing of where anyone is.
export type TripSpan = { id: string; began: number | null; to: number };

export type AwayDay = {
  day: string;
  found: AwayKind;
  unclear: boolean;
  from: number;
  to: number;
  place: Place | null;
  tripId: string | null;
};

export type Asked = {
  // By time.
  seen: Seen[];
  homes: Place[];
  homeMiles: number;
  trips: TripSpan[];
  // Times when it isn't sure that this was the driver's truck.
  doubts?: Span[];
  zone: string;
  // When reading began: a truck already away then left home before it.
  since: number;
  now: number;
};

type Away = {
  // Of `seen`: its first and last away from home.
  first: number;
  last: number;
  from: number;
  // Null: still away.
  to: number | null;
  // Began before anything was read.
  before: boolean;
  // Every day in these may have been another: a silence hides when the driver
  // left or got home.
  unsure: Span[];
};

const miles = (a: Place, b: Place) => haversineMiles(a.lat, a.lng, b.lat, b.lng);
const driving = (distance: number) => (distance / MPH) * HOUR;
const under = (trips: TripSpan[], from: number, to: number) =>
  trips.some((t) => t.began !== null && t.began < to && t.to > from);

function timesAway({ seen, homes, homeMiles, trips, zone, since, now }: Asked): Away[] {
  const day = (at: number) => localDay(new Date(at), zone);
  const fromHome = seen.map((s) => Math.min(...homes.map((h) => miles(h, s))));
  const home = fromHome.map((m) => m <= homeMiles);
  const drive = (i: number) => driving(fromHome[i] as number);
  const at = (i: number) => (seen[i] as Seen).at;
  const out: Away[] = [];
  let open: Away | null = null;
  // When the truck was first back home since it was last away.
  let back: number | null = null;
  const close = (a: Away, to: number) => {
    const soonest = at(a.last) + drive(a.last);
    const hidden = to - soonest > LATE && day(soonest) !== day(to);
    out.push({ ...a, to, unsure: hidden ? [...a.unsure, { from: soonest, to }] : a.unsure });
    open = null;
    back = null;
  };
  // Not heard from again: home, as far as anyone knows, once driven there.
  const lose = (a: Away) => {
    const to = Math.min(now, at(a.last) + drive(a.last));
    close({ ...a, unsure: [...a.unsure, { from: at(a.last), to }] }, to);
  };
  const lost = (a: number, b: number) => b - a > LOST && !under(trips, a + DAY, b - DAY);

  for (let i = 0; i < seen.length; i++) {
    if (open && back === null && i > 0 && lost(at(i - 1), at(i))) lose(open);
    if (home[i]) {
      if (open && back === null) back = at(i);
      continue;
    }
    if (open && back !== null && at(i) - back >= HOME_STAY) close(open, back);
    if (open) {
      const going: Away = open;
      going.last = i;
      back = null;
      continue;
    }
    const before = i === 0 && at(0) - since < DAY;
    // Left home no later than it takes to be here.
    const latest = before ? at(i) : at(i) - drive(i);
    let from = latest;
    const unsure: Span[] = [];
    if (i > 0 && home[i - 1]) {
      from = Math.max(latest, at(i - 1));
      const unheard = drive(i) - driving(homeMiles) > FAR && from - at(i - 1) > LATE;
      if (unheard && day(at(i - 1)) !== day(from)) unsure.push({ from: at(i - 1), to: from });
    } else if (!before) unsure.push({ from, to: from });
    open = { first: i, last: i, from, to: null, before, unsure };
  }
  if (open !== null) {
    const a = open as Away;
    if (back !== null) close(a, back);
    else if (lost(at(seen.length - 1), now)) lose(a);
    else out.push(a);
  }
  return out;
}

// Whether the driver slept away: "yes" with a rest in one place, "maybe" when
// only a silence long enough for one says so.
function slept(seen: Seen[], a: Away, until: number): "yes" | "maybe" | "no" {
  let anchor = seen[a.first] as Seen;
  let maybe = false;
  for (let i = a.first; i <= a.last; i++) {
    const s = seen[i] as Seen;
    if (miles(anchor, s) > SAME_PLACE_MILES) anchor = s;
    if (s.at - anchor.at >= REST) return "yes";
    const next = seen[i + 1];
    if (next && next.at - s.at - driving(miles(s, next)) >= REST) maybe = true;
  }
  // A whole day away has a night in it, wherever that was spent.
  if (until - a.from >= DAY) return a.unsure.length || a.before ? "maybe" : "yes";
  return maybe || a.before ? "maybe" : "no";
}

const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + DAY).toISOString().slice(0, 10);

// The driver's days away, up to today and not including it.
export function awayDays(q: Asked): AwayDay[] {
  if (!q.homes.length || !q.seen.length) return [];
  const { seen, trips, zone, now } = q;
  const dayOf = (at: number) => localDay(new Date(at), zone);
  const today = dayOf(now);
  const days = new Map<string, AwayDay>();
  for (const a of timesAway(q)) {
    const lastSeen = seen[a.last] as Seen;
    // Still away: as far as it was heard from, or a trip still says so.
    const running = Math.max(
      0,
      ...trips.filter((t) => t.began !== null && t.began <= lastSeen.at + DAY).map((t) => t.to),
    );
    const until = a.to ?? Math.min(now, Math.max(lastSeen.at, running));
    if (!under(trips, a.before ? a.from - OUT_AT_MOST : a.from, until + 1)) continue;
    const night = slept(seen, a, until);
    if (night === "no") continue;
    const [first, last] = [dayOf(a.from), dayOf(until)];
    if (first === last) continue;
    const unsure = [...a.unsure, ...(q.doubts ?? [])].map((s) => [dayOf(s.from), dayOf(s.to)] as const);
    let i = a.first;
    for (let day = first; day <= last && day < today; day = nextDay(day)) {
      const [start, end] = [midnight(day, zone), midnight(day, zone, 1)];
      const from = Math.max(a.from, start);
      const to = Math.min(until, end);
      while (i < a.last && (seen[i + 1] as Seen).at < end) i++;
      const here = seen[i] as Seen;
      const found: AwayKind =
        day === first && !a.before ? "leaving" : day === last && a.to !== null ? "returning" : "full";
      // The day's own points; one silent between two in the same place is as
      // good, the truck stood there with its tablet off.
      const heard = seen.filter((s) => s.at >= start && s.at < end);
      const [before, after] = [seen.findLast((s) => s.at < start), seen.find((s) => s.at >= end)];
      const stood =
        before && after && !before.stop && !after.stop && miles(before, after) <= SAME_PLACE_MILES;
      const located = heard.some((s) => !s.stop) || (!heard.length && stood);
      const moved = heard.some((s) => miles(s, heard[0] as Seen) > SAME_PLACE_MILES);
      // Parked all day between trips: resting on the road, or home in a place
      // nobody told the server of.
      const idle = found === "full" && !moved && !under(trips, start, end);
      // Last heard from that day with nothing left to do: maybe home by its end.
      const ending =
        a.to === null &&
        day === last &&
        lastSeen.at < end - LATE &&
        !trips.some((t) => t.began !== null && t.began < end && t.to >= end);
      const row: AwayDay = {
        day,
        found,
        unclear:
          !located || idle || ending || night === "maybe" || unsure.some(([x, y]) => x <= day && day <= y),
        from,
        to,
        place: { lat: here.lat, lng: here.lng },
        tripId: longest(trips, from, to),
      };
      // Back in the morning and off again at night: one day, and home for part of it.
      const had = days.get(day);
      if (!had) days.set(day, row);
      else had.unclear ||= row.unclear;
    }
  }
  return [...days.values()];
}

function longest(trips: TripSpan[], from: number, to: number): string | null {
  let best: { id: string; ms: number } | null = null;
  for (const t of trips) {
    const ms = t.began === null ? 0 : Math.min(t.to, to) - Math.max(t.began, from);
    if (ms > (best?.ms ?? 0)) best = { id: t.id, ms };
  }
  return best?.id ?? null;
}
