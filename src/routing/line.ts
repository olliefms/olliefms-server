import type { Point } from "./legs.js";
import { unreadable } from "./router.js";

// The line a route draws on a map. Pure: no database, no network.
//
// Kept and carried as an encoded polyline of five decimals (about a metre),
// thinned to what a map shows.

// How far a thinned line may stray from the road, in metres, doubled until the
// line is short enough to send: a run across town keeps every bend, one across
// the country is a few thousand points instead of fifty thousand.
const STRAY_METERS = 10;
export const MAX_LINE_POINTS = 2_000;

const METERS_PER_DEGREE = 111_195;

export function encodeLine(points: readonly Point[], decimals = 5): string {
  const scale = 10 ** decimals;
  let out = "";
  let last = [0, 0] as [number, number];
  const put = (delta: number) => {
    let n = delta < 0 ? -delta * 2 - 1 : delta * 2;
    while (n >= 32) {
      out += String.fromCharCode((n % 32) + 32 + 63);
      n = Math.floor(n / 32);
    }
    out += String.fromCharCode(n + 63);
  };
  for (const p of points) {
    const now: [number, number] = [Math.round(p.lat * scale), Math.round(p.lng * scale)];
    put(now[0] - last[0]);
    put(now[1] - last[1]);
    last = now;
  }
  return out;
}

// Null when it is not an encoded polyline of places on earth.
export function decodeLine(text: string, decimals = 5): Point[] | null {
  const scale = 10 ** decimals;
  const out: Point[] = [];
  let at = 0;
  let lat = 0;
  let lng = 0;
  const take = (): number | null => {
    let n = 0;
    let unit = 1;
    for (;;) {
      const c = text.charCodeAt(at++) - 63;
      if (!(c >= 0 && c < 64) || unit > 2 ** 40) return null;
      n += (c % 32) * unit;
      if (c < 32) return n % 2 ? -(n + 1) / 2 : n / 2;
      unit *= 32;
    }
  };
  while (at < text.length) {
    const dLat = take();
    const dLng = dLat === null ? null : take();
    if (dLat === null || dLng === null) return null;
    lat += dLat;
    lng += dLng;
    const p = { lat: lat / scale, lng: lng / scale };
    if (Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180) return null;
    out.push(p);
  }
  return out;
}

// Metres on a flat map around a latitude: near enough between two points of one
// route.
const flat = (lat: number) => {
  const across = Math.cos((lat * Math.PI) / 180) * METERS_PER_DEGREE;
  return (p: Point) => ({ x: p.lng * across, y: p.lat * METERS_PER_DEGREE });
};

// Where along a to b (0 to 1) p is nearest, and how far from it.
function nearest(p: Point, a: Point, b: Point): { t: number; meters: number } {
  const on = flat(p.lat);
  const [o, s, e] = [on(p), on(a), on(b)];
  const [dx, dy] = [e.x - s.x, e.y - s.y];
  const long = dx * dx + dy * dy;
  const t = long === 0 ? 0 : Math.min(1, Math.max(0, ((o.x - s.x) * dx + (o.y - s.y) * dy) / long));
  return { t, meters: Math.hypot(o.x - s.x - t * dx, o.y - s.y - t * dy) };
}

// Worked out this many points at a time, so a long line costs no more for each
// of its points than a short one.
const STRETCH = 200;

// The points that matter to a line's shape (Douglas and Peucker's way), ends
// kept.
function thinned(points: readonly Point[], stray: number): Point[] {
  const last = points.length - 1;
  const keep = new Uint8Array(points.length);
  keep[last] = 1;
  const spans: Array<[number, number]> = [];
  for (let i = 0; i < last; i += STRETCH) {
    keep[i] = 1;
    spans.push([i, Math.min(last, i + STRETCH)]);
  }
  for (let span = spans.pop(); span; span = spans.pop()) {
    const [from, to] = span;
    let far = 0;
    let at = -1;
    for (let i = from + 1; i < to; i++) {
      const { meters } = nearest(points[i] as Point, points[from] as Point, points[to] as Point);
      if (meters > far) {
        far = meters;
        at = i;
      }
    }
    if (far > stray) {
      keep[at] = 1;
      spans.push([from, at], [at, to]);
    }
  }
  return points.filter((_, i) => keep[i] === 1);
}

export function thinLine(points: readonly Point[]): Point[] {
  let out = [...points];
  for (let stray = STRAY_METERS; ; stray *= 2) {
    out = thinned(out, stray);
    if (out.length <= MAX_LINE_POINTS) return out;
  }
}

// A service's encoded line, thinned. One it left out or garbled is no answer.
export function lineOf(shape: unknown, decimals: number): Point[] {
  const points = typeof shape === "string" ? decodeLine(shape, decimals) : null;
  if (!points?.length) throw unreadable();
  return thinLine(points.length === 1 ? [points[0] as Point, points[0] as Point] : points);
}

const metersBetween = (a: Point, b: Point) => nearest(a, b, b).meters;

export type Split = {
  driven: Point[];
  ahead: Point[];
  // The part of the line ahead, 0 to 1, and how far the place is from the line.
  left: number;
  metersOff: number;
};

// A line cut where it comes nearest to a place.
export function splitLine(line: readonly Point[], at: Point): Split {
  let best = { i: 0, t: 0, meters: Number.POSITIVE_INFINITY };
  const lengths: number[] = [];
  for (let i = 0; i + 1 < line.length; i++) {
    const [a, b] = [line[i] as Point, line[i + 1] as Point];
    lengths.push(metersBetween(a, b));
    const n = nearest(at, a, b);
    if (n.meters < best.meters) best = { i, ...n };
  }
  const [a, b] = [line[best.i] as Point, line[best.i + 1] as Point];
  const cut = {
    lat: Math.round((a.lat + (b.lat - a.lat) * best.t) * 1e5) / 1e5,
    lng: Math.round((a.lng + (b.lng - a.lng) * best.t) * 1e5) / 1e5,
  };
  const total = lengths.reduce((sum, n) => sum + n, 0);
  const done = lengths.slice(0, best.i).reduce((sum, n) => sum + n, 0) + (lengths[best.i] as number) * best.t;
  return {
    driven: [...line.slice(0, best.i + 1), cut],
    ahead: [cut, ...line.slice(best.i + 1)],
    left: total === 0 ? 0 : 1 - done / total,
    metersOff: best.meters,
  };
}
