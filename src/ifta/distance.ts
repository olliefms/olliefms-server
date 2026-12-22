import { jurisdictionAt } from "./jurisdictions.js";

// How a truck's positions become miles per jurisdiction (decisions IF4, IF5).
// Pure: src/ifta/job.ts reads the positions and writes what this returns.
//
// - Jitter is ignored: a fix less than MIN_MOVE_MILES from the last one
//   counted moves nothing, and the next one is measured from that last one.
// - A fix that would mean faster than MAX_MPH from the fix before it (counted
//   or not, gap or not) is held: if the next fix agrees with the old track it
//   was a glitch and is dropped; if the next fix agrees with it, the track
//   really moved there, and restarts from it without counting the jump (a
//   "jump", for review). One bad fix can never add miles.
// - Between two fixes the distance is the great-circle distance, or the
//   odometer difference when both fixes carry one that is plausible (at least
//   the straight line less a little, at most three times it, and no faster
//   than MAX_MPH): the odometer gives the total and GPS the split.
// - Fixes more than GAP_MS apart that moved more than MIN_GAP_MILES are a
//   gap: counted in a straight line (or by odometer), and marked estimated.
//   With odometer readings at both ends the total is exact, but the split
//   between jurisdictions is still a guess along the straight line, so the
//   per-jurisdiction miles count as estimated either way.
// - A stretch is split between jurisdictions by classifying points along it
//   every SAMPLE_MILES; a point in no jurisdiction (a border sliver, a
//   bridge over a bay) takes the one before it.
// - A stretch belongs to the local day its later fix falls on.

export const GAP_MS = 10 * 60_000;
export const MIN_MOVE_MILES = 0.1;
export const MIN_GAP_MILES = 0.5;
export const MAX_MPH = 90;
const SAMPLE_MILES = 0.25;
const EARTH_MILES = 3958.7613;

export type Fix = {
  at: Date;
  lat: number;
  lng: number;
  odometer: number | null;
};

export type Crossing = {
  at: Date;
  from: string;
  to: string;
  lat: number;
  lng: number;
  odometer: number | null;
  estimated: boolean;
};

export type DayMiles = {
  day: string;
  fixes: number;
  gaps: number;
  jumps: number;
  miles: number;
  estimatedMiles: number;
  odometerMiles: number;
  firstFixAt: Date | null;
  lastFixAt: Date | null;
  odometerStart: number | null;
  odometerEnd: number | null;
  // Miles and, of those, estimated miles per jurisdiction.
  byJurisdiction: Map<string, { miles: number; estimatedMiles: number }>;
  crossings: Crossing[];
};

// Slack for jitter in the speed test: a fix this close to the last one is
// never held, however little time passed.
const JUMP_SLACK_MILES = 0.5;

// Whether going from a to b is faster than a truck goes.
const tooFast = (a: Fix, b: Fix) => {
  const hours = Math.max(0, b.at.getTime() - a.at.getTime()) / 3600_000;
  return haversineMiles(a.lat, a.lng, b.lat, b.lng) > MAX_MPH * hours + JUMP_SLACK_MILES;
};

const rad = (d: number) => (d * Math.PI) / 180;

export function haversineMiles(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const dLat = rad(bLat - aLat);
  const dLng = rad(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_MILES * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Kept per zone: making one costs far more than using it, and every fix asks.
const formats = new Map<string, Intl.DateTimeFormat>();

export function localDay(at: Date, zone: string): string {
  let format = formats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-CA", { timeZone: zone });
    formats.set(zone, format);
  }
  return format.format(at);
}

function emptyDay(day: string): DayMiles {
  return {
    day,
    fixes: 0,
    gaps: 0,
    jumps: 0,
    miles: 0,
    estimatedMiles: 0,
    odometerMiles: 0,
    firstFixAt: null,
    lastFixAt: null,
    odometerStart: null,
    odometerEnd: null,
    byJurisdiction: new Map(),
    crossings: [],
  };
}

const add = (d: DayMiles, code: string, miles: number, estimated: boolean) => {
  const row = d.byJurisdiction.get(code) ?? { miles: 0, estimatedMiles: 0 };
  row.miles += miles;
  if (estimated) row.estimatedMiles += miles;
  d.byJurisdiction.set(code, row);
};

// The odometer's distance between two fixes when it can be trusted.
function odometerMiles(a: Fix, b: Fix, straight: number): number | null {
  if (a.odometer === null || b.odometer === null) return null;
  const delta = b.odometer - a.odometer;
  const hours = (b.at.getTime() - a.at.getTime()) / 3600_000;
  if (delta < 0 || delta < straight * 0.95 - 0.2) return null;
  if (delta > Math.max(straight * 3, straight + 2)) return null;
  if (hours > 0 && delta / hours > MAX_MPH) return null;
  return delta;
}

// Splits a stretch from a to b between jurisdictions: the share of the
// stretch each one holds, and the points where it changes.
function split(
  a: Fix,
  b: Fix,
  straight: number,
  last: string | null,
): {
  shares: Array<[string, number]>;
  changes: Array<{ f: number; from: string; to: string }>;
  end: string | null;
} {
  const ja = jurisdictionAt(a.lat, a.lng) ?? last;
  const there = jurisdictionAt(b.lat, b.lng);
  const jb = there ?? ja;
  if (ja !== null && ja === jb && straight < 5) {
    return { shares: [[ja, 1]], changes: [], end: jb };
  }
  const n = Math.max(1, Math.ceil(straight / SAMPLE_MILES));
  const shares = new Map<string, number>();
  const changes: Array<{ f: number; from: string; to: string }> = [];
  let current = ja;
  for (let i = 0; i < n; i++) {
    const f = (i + 0.5) / n;
    const here = jurisdictionAt(a.lat + (b.lat - a.lat) * f, a.lng + (b.lng - a.lng) * f) ?? current;
    if (here !== null && current !== null && here !== current)
      changes.push({ f: i / n, from: current, to: here });
    if (here !== null) {
      shares.set(here, (shares.get(here) ?? 0) + 1 / n);
      current = here;
    }
  }
  // A line between the last point looked at and b: the next stretch starts
  // past it, so it is logged here or never.
  if (there !== null && current !== null && there !== current)
    changes.push({ f: 1, from: current, to: there });
  current = there ?? current;
  if (shares.size === 0) return { shares: [], changes: [], end: current };
  return { shares: [...shares], changes, end: current };
}

// Works out the days of `days` (local dates in `zone`) from a truck's fixes,
// oldest first. `before` is the last fix ahead of the first day, if any: the
// stretch from it to the day's first fix counts on that day.
export function milesByDay(fixes: Fix[], zone: string, days: ReadonlySet<string>, before?: Fix): DayMiles[] {
  const out = new Map<string, DayMiles>();
  const dayOf = (day: string) => {
    let d = out.get(day);
    if (!d) {
      d = emptyDay(day);
      out.set(day, d);
    }
    return d;
  };
  let anchor: Fix | undefined = before;
  let last: string | null = before ? jurisdictionAt(before.lat, before.lng) : null;
  // The fix before this one, counted or not: a gap is time with no fix at
  // all, not time spent standing still, and the speed test runs against it.
  let previous: Fix | undefined = before;
  // A fix too far from `previous` to be true, waiting for the next fix to
  // say whether it was a glitch or a real jump.
  let held: Fix | undefined;
  const take = (fix: Fix) => {
    const sincePrevious = previous === undefined ? 0 : fix.at.getTime() - previous.at.getTime();
    previous = fix;
    const day = localDay(fix.at, zone);
    const counted = days.has(day);
    if (counted) {
      const d = dayOf(day);
      d.fixes++;
      d.firstFixAt ??= fix.at;
      d.lastFixAt = fix.at;
      if (fix.odometer !== null) {
        d.odometerStart ??= fix.odometer;
        d.odometerEnd = fix.odometer;
      }
    }
    if (!anchor) {
      anchor = fix;
      last = jurisdictionAt(fix.lat, fix.lng) ?? last;
      return;
    }
    const dt = fix.at.getTime() - anchor.at.getTime();
    if (dt <= 0) return;
    const straight = haversineMiles(anchor.lat, anchor.lng, fix.lat, fix.lng);
    const isGap = sincePrevious > GAP_MS && straight >= MIN_GAP_MILES;
    if (straight < MIN_MOVE_MILES || (sincePrevious > GAP_MS && !isGap)) {
      // Not moved, or not enough to tell from jitter: measure the next fix
      // from the same place. After a long stop, from the stop's last moment.
      if (sincePrevious > GAP_MS)
        anchor = { ...anchor, at: fix.at, odometer: fix.odometer ?? anchor.odometer };
      return;
    }
    if (tooFast(anchor, fix)) {
      // Confirmed by a second fix, yet faster than a truck from where the
      // track was: restart from here and count nothing for the jump.
      if (counted) dayOf(day).jumps++;
      anchor = fix;
      last = jurisdictionAt(fix.lat, fix.lng) ?? last;
      return;
    }
    const odo = odometerMiles(anchor, fix, straight);
    const miles = odo ?? straight;
    const { shares, changes, end } = split(anchor, fix, straight, last);
    if (counted) {
      const d = dayOf(day);
      d.miles += miles;
      if (isGap) d.estimatedMiles += miles;
      if (odo !== null) d.odometerMiles += miles;
      if (isGap) d.gaps++;
      for (const [code, share] of shares) add(d, code, miles * share, isGap);
      for (const c of changes) {
        const odometer =
          anchor.odometer !== null && fix.odometer !== null
            ? anchor.odometer + (fix.odometer - anchor.odometer) * c.f
            : null;
        d.crossings.push({
          at: new Date(anchor.at.getTime() + dt * c.f),
          from: c.from,
          to: c.to,
          lat: anchor.lat + (fix.lat - anchor.lat) * c.f,
          lng: anchor.lng + (fix.lng - anchor.lng) * c.f,
          odometer,
          estimated: isGap,
        });
      }
    }
    anchor = fix;
    last = end;
  };
  for (const fix of fixes) {
    if (held) {
      // The next fix agrees with the held one: a real jump. Otherwise the
      // held fix was a glitch.
      const h = held;
      held = undefined;
      if (!tooFast(h, fix)) take(h);
    }
    if (previous !== undefined && tooFast(previous, fix)) {
      held = fix;
      continue;
    }
    take(fix);
  }
  // A held fix nothing came after to confirm is left out.
  for (const day of days) dayOf(day);
  return [...out.values()].filter((d) => days.has(d.day)).sort((a, b) => (a.day < b.day ? -1 : 1));
}
