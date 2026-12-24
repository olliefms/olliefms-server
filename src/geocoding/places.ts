import { jurisdictionAt, US_STATES } from "../ifta/jurisdictions.js";
import { PLACES, US_AREAS } from "./places.data.js";

// The town a point is near ("Jackson, TN"), from public domain data bundled
// with the server (scripts/build-places.ts): no network. Towns of a thousand
// people and up in the United States and its territories, with their city
// limits, and the larger ones in Canada and Mexico, as circles.

// Farther than this from a town's edge, a point is not "near" it.
export const NEAR_KM = 80;

const KM_PER_DEGREE = 111.195;
// A point this close to the United States counts as in it: rounding moves a
// point by up to 0.7 km, and a truck in Laredo must not read as in Mexico.
const BORDER_KM = 1;

type Country = "US" | "CA" | "MX";
type Shape = { rings: Float64Array[]; minX: number; minY: number; maxX: number; maxY: number };
type Place = Shape & {
  label: string;
  country: Country;
  // How far a name carries: 1 for a town of a thousand, 4 for a city of a
  // million, so a city is named rather than a hamlet a little closer.
  weight: number;
};

const TERRITORIES = new Set(["AS", "GU", "MP", "PR", "VI"]);
// Mexico's states have three letters, Canada's provinces two.
const countryOf = (code: string): Country =>
  US_STATES.has(code) || TERRITORIES.has(code) ? "US" : code.length === 3 ? "MX" : "CA";

// Each ring as x, y, x, y in degrees.
function decodeShape(text: string): Shape {
  const s: Shape = { rings: [], minX: 180, minY: 90, maxX: -180, maxY: -90 };
  for (const raw of text.split("/")) {
    const ring = Float64Array.from(raw.split(" "), Number);
    let x = 0;
    let y = 0;
    for (let i = 0; i < ring.length; i += 2) {
      x += ring[i] as number;
      y += ring[i + 1] as number;
      const lng = x / 1000;
      const lat = y / 1000;
      ring[i] = lng;
      ring[i + 1] = lat;
      if (lng < s.minX) s.minX = lng;
      if (lng > s.maxX) s.maxX = lng;
      if (lat < s.minY) s.minY = lat;
      if (lat > s.maxY) s.maxY = lat;
    }
    s.rings.push(ring);
  }
  return s;
}

let data: { places: Place[]; us: Shape[] } | undefined;

function load() {
  if (data) return data;
  const places: Place[] = [];
  for (const line of PLACES.split("\n")) {
    const colon = line.indexOf(":");
    const code = line.slice(0, colon);
    const country = countryOf(code);
    for (const entry of line.slice(colon + 1).split(";")) {
      const [name, hundreds, shape] = entry.split(",") as [string, string, string];
      const weight = Math.max(Math.log10(Number(hundreds)), 1);
      places.push({ ...decodeShape(shape), label: `${name}, ${code}`, country, weight });
    }
  }
  data = { places, us: US_AREAS.split("\n").map(decodeShape) };
  return data;
}

// Km from the point to the nearest corner or side of the box around a shape,
// zero inside it: never more than the distance to the shape.
function kmToBox(s: Shape, lat: number, lng: number, perLng: number): number {
  const dx = Math.max(s.minX - lng, 0, lng - s.maxX) * perLng;
  const dy = Math.max(s.minY - lat, 0, lat - s.maxY) * KM_PER_DEGREE;
  return Math.hypot(dx, dy);
}

// Km from the point to a shape, zero inside it (even-odd over its rings, so
// holes and islands come out right).
function kmTo(s: Shape, lat: number, lng: number, perLng: number): number {
  let odd = false;
  let best = Number.POSITIVE_INFINITY;
  for (const r of s.rings) {
    for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
      const ax = ((r[j] as number) - lng) * perLng;
      const ay = ((r[j + 1] as number) - lat) * KM_PER_DEGREE;
      const bx = ((r[i] as number) - lng) * perLng;
      const by = ((r[i + 1] as number) - lat) * KM_PER_DEGREE;
      if (ay > 0 !== by > 0 && ax - (ay * (bx - ax)) / (by - ay) > 0) odd = !odd;
      const dx = bx - ax;
      const dy = by - ay;
      const len = dx * dx + dy * dy;
      const t = len ? Math.min(Math.max(-(ax * dx + ay * dy) / len, 0), 1) : 0;
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d < best) best = d;
    }
  }
  return odd ? 0 : best;
}

// The town the point lies in, else the nearest by distance from its limits,
// larger towns reaching farther. Never a town across the border from the
// point: the Census Bureau's own line says what is the United States. Null
// when no town is within NEAR_KM.
export function placeNear(lat: number, lng: number): string | null {
  const { places, us } = load();
  const perLng = KM_PER_DEGREE * Math.cos((lat * Math.PI) / 180);
  const within = (s: Shape, km: number) =>
    kmToBox(s, lat, lng, perLng) <= km && kmTo(s, lat, lng, perLng) <= km;
  const inUs = us.some((s) => within(s, BORDER_KM));
  const there = inUs ? null : jurisdictionAt(lat, lng);
  const abroad = there && countryOf(there);
  let best: Place | undefined;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const p of places) {
    if (inUs !== (p.country === "US")) continue;
    if (abroad && p.country !== abroad) continue;
    const atLeast = kmToBox(p, lat, lng, perLng);
    if (atLeast > NEAR_KM || atLeast / p.weight >= bestScore) continue;
    const km = kmTo(p, lat, lng, perLng);
    if (km <= NEAR_KM && km / p.weight < bestScore) {
      best = p;
      bestScore = km / p.weight;
    }
  }
  return best?.label ?? null;
}

// The same to within half a mile, for points asked about again and again, as by
// every map that polls: finding a town takes about a millisecond, and a fleet
// has hundreds of trucks.
const AGAIN_MAX = 20_000;
const again = new Map<string, string | null>();

export function placeNearAgain(lat: number, lng: number): string | null {
  const [y, x] = [Math.round(lat * 100) / 100, Math.round(lng * 100) / 100];
  const key = `${y},${x}`;
  let near = again.get(key);
  if (near === undefined) {
    near = placeNear(y, x);
    if (again.size >= AGAIN_MAX) again.clear();
    again.set(key, near);
  }
  return near;
}

// The middle of a town in the bundled data by its name and state ("jackson",
// "TN"), or null when it is not there: one of fewer than a thousand people.
export function townNamed(name: string, state: string): { label: string; lat: number; lng: number } | null {
  const wanted = `${name.trim()}, ${state.trim()}`.toLowerCase();
  const p = load().places.find((x) => x.country === "US" && x.label.toLowerCase() === wanted);
  if (!p) return null;
  const to5 = (v: number) => Math.round(v * 1e5) / 1e5;
  return { label: p.label, lat: to5((p.minY + p.maxY) / 2), lng: to5((p.minX + p.maxX) / 2) };
}
