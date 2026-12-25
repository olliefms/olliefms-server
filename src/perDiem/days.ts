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

// Where a driver's truck was at a moment; stop: only a trip's stop says so.
export type Seen = { at: number; lat: number; lng: number; stop?: boolean };
export type Place = { lat: number; lng: number };
export type TripSpan = { id: string; from: number; to: number };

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
  // Its beginning or end is a guess.
  fromGuessed: boolean;
  toGuessed: boolean;
  // Began before anything was read.
  before: boolean;
};

const miles = (a: Place, b: Place) => haversineMiles(a.lat, a.lng, b.lat, b.lng);
const driving = (a: Place, b: Place) => (miles(a, b) / MPH) * HOUR;
const under = (trips: TripSpan[], from: number, to: number) => trips.some((t) => t.from < to && t.to > from);

function timesAway({ seen, homes, homeMiles, trips, since, now }: Asked): Away[] {
  const home = seen.map((s) => homes.some((h) => miles(h, s) <= homeMiles));
  const nearest = (s: Seen) => Math.min(...homes.map((h) => driving(h, s)));
  const out: Away[] = [];
  let open: Away | null = null;
  // The first of the points at home since the last one away.
  let back: number | null = null;
  const close = (a: Away, to: number, guessed: boolean) => {
    out.push({ ...a, to, toGuessed: guessed });
    open = null;
    back = null;
  };
  // Not heard from again: home, as far as anyone knows, once driven there.
  const lose = (a: Away) => {
    const last = seen[a.last] as Seen;
    close(a, Math.min(now, last.at + nearest(last)), true);
  };
  const lost = (a: number, b: number) => b - a > LOST && !under(trips, a + DAY, b - DAY);

  for (let i = 0; i < seen.length; i++) {
    const s = seen[i] as Seen;
    const prev = seen[i - 1];
    if (open && back === null && prev && lost(prev.at, s.at)) lose(open);
    if (home[i]) {
      if (open && back === null) back = s.at;
      continue;
    }
    if (open && back !== null && s.at - back >= HOME_STAY) close(open, back, false);
    if (open) {
      const going: Away = open;
      going.last = i;
      back = null;
      continue;
    }
    // Left home no later than it takes to be here.
    const known = i > 0 && home[i - 1] === true;
    const before = !prev && s.at - since < DAY;
    const left = before ? s.at : s.at - nearest(s);
    open = {
      first: i,
      last: i,
      from: known ? Math.max(left, (prev as Seen).at) : left,
      to: null,
      fromGuessed: !known && !before,
      toGuessed: false,
      before,
    };
  }
  if (open !== null) {
    const a = open as Away;
    if (back !== null) close(a, back, false);
    else if (lost((seen.at(-1) as Seen).at, now)) lose(a);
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
    if (next && next.at - s.at - driving(s, next) >= REST) maybe = true;
  }
  // A whole day away has a night in it, wherever that was spent.
  if (until - a.from >= DAY && !a.fromGuessed && !a.toGuessed) return "yes";
  return maybe || a.before || until - a.from >= DAY ? "maybe" : "no";
}

const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + DAY).toISOString().slice(0, 10);

// The driver's days away, up to today and not including it.
export function awayDays(q: Asked): AwayDay[] {
  if (!q.homes.length || !q.seen.length) return [];
  const { seen, trips, zone, now } = q;
  const today = localDay(new Date(now), zone);
  const days = new Map<string, AwayDay>();
  for (const a of timesAway(q)) {
    const lastSeen = seen[a.last] as Seen;
    // Still away: as far as it was heard from, or a trip still says so.
    const running = Math.max(0, ...trips.filter((t) => t.from <= lastSeen.at + DAY).map((t) => t.to));
    const until = a.to ?? Math.min(now, Math.max(lastSeen.at, running));
    if (!under(trips, a.from, until + 1)) continue;
    const night = slept(seen, a, until);
    if (night === "no") continue;
    const first = localDay(new Date(a.from), zone);
    const last = localDay(new Date(until), zone);
    if (first === last) continue;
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
      // Parked all day between trips: resting on the road, or home by a way
      // nobody told the server of.
      const idle = found === "full" && !moved && !under(trips, start, end);
      const row: AwayDay = {
        day,
        found,
        unclear:
          !located ||
          idle ||
          night === "maybe" ||
          (found === "leaving" && a.fromGuessed) ||
          (found === "returning" && a.toGuessed),
        from,
        to,
        place: here ? { lat: here.lat, lng: here.lng } : null,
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
    const ms = Math.min(t.to, to) - Math.max(t.from, from);
    if (ms > 0 && ms > (best?.ms ?? 0)) best = { id: t.id, ms };
  }
  return best?.id ?? null;
}
