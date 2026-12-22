import { BOUNDARIES } from "./boundaries.data.js";

// Which state, province or Mexican state a point is in (decision IF3, and BL1
// to BL8 in docs/design/ifta-border-lines.md), from public domain boundaries
// bundled with the server: the Census Bureau's state lines, and Natural
// Earth's rougher ones for Canada and Mexico. No PostGIS and no outside
// service. Built by scripts/build-jurisdictions.ts.

// IFTA's member jurisdictions: the 48 contiguous states and the 10 provinces.
// Miles anywhere else (Alaska, Hawaii, the District of Columbia, the
// territories, Mexico) count toward fleet miles per gallon but carry no tax.
export const IFTA_MEMBERS: ReadonlySet<string> = new Set([
  ..."AL AZ AR CA CO CT DE FL GA ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY".split(
    " ",
  ),
  ..."AB BC MB NB NL NS ON PE QC SK".split(" "),
]);

export const US_STATES: ReadonlySet<string> = new Set(
  "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY".split(
    " ",
  ),
);

export const isIftaMember = (code: string) => IFTA_MEMBERS.has(code);

type Ring = { xs: Float64Array; ys: Float64Array; minX: number; minY: number; maxX: number; maxY: number };
type Area = {
  code: string;
  country: string;
  rings: Ring[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
};

const CELL = 0.5; // degrees
const KM_PER_DEGREE = 111.195;
// How far past Natural Earth's line, or shore, a point still counts as in the
// Canadian province or Mexican state it is nearest to.
const NEIGHBOUR_KM = 10;
let areas: Area[] | undefined;
let grid: Map<string, Area[]> | undefined;
let known: Set<string> | undefined;

function decode(): Area[] {
  const out: Area[] = [];
  for (const line of BOUNDARIES.split("\n")) {
    const [country, code, body] = line.split(":") as [string, string, string];
    const rings: Ring[] = [];
    for (const raw of body.split(";")) {
      const nums = raw.split(",").map(Number);
      const n = nums.length / 2;
      const xs = new Float64Array(n);
      const ys = new Float64Array(n);
      let x = 0;
      let y = 0;
      let minX = 180;
      let minY = 90;
      let maxX = -180;
      let maxY = -90;
      for (let i = 0; i < n; i++) {
        x += nums[2 * i] as number;
        y += nums[2 * i + 1] as number;
        const fx = x / 1e4;
        const fy = y / 1e4;
        xs[i] = fx;
        ys[i] = fy;
        if (fx < minX) minX = fx;
        if (fx > maxX) maxX = fx;
        if (fy < minY) minY = fy;
        if (fy > maxY) maxY = fy;
      }
      rings.push({ xs, ys, minX, minY, maxX, maxY });
    }
    out.push({
      code,
      country,
      rings,
      minX: Math.min(...rings.map((r) => r.minX)),
      minY: Math.min(...rings.map((r) => r.minY)),
      maxX: Math.max(...rings.map((r) => r.maxX)),
      maxY: Math.max(...rings.map((r) => r.maxY)),
    });
  }
  // The state lines are exact and the neighbours' are not, so they are asked first.
  return out.sort((a, b) => Number(b.country === "US") - Number(a.country === "US"));
}

const cellKey = (cx: number, cy: number) => `${cx}:${cy}`;

function load() {
  if (areas && grid) return { areas, grid };
  areas = decode();
  grid = new Map();
  known = new Set(areas.map((a) => a.code));
  for (const a of areas) {
    // Index each ring's box, so a state's far-off islands do not fill the grid.
    const cells = new Set<string>();
    for (const r of a.rings) {
      for (let cx = Math.floor(r.minX / CELL); cx <= Math.floor(r.maxX / CELL); cx++)
        for (let cy = Math.floor(r.minY / CELL); cy <= Math.floor(r.maxY / CELL); cy++)
          cells.add(cellKey(cx, cy));
    }
    for (const k of cells) {
      const list = grid.get(k);
      if (list) list.push(a);
      else grid.set(k, [a]);
    }
  }
  return { areas, grid };
}

// Even-odd over every ring of the area: holes and islands come out right.
function inside(a: Area, x: number, y: number): boolean {
  let odd = false;
  for (const r of a.rings) {
    if (x < r.minX || x > r.maxX || y < r.minY || y > r.maxY) continue;
    const { xs, ys } = r;
    const n = xs.length;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const yi = ys[i] as number;
      const yj = ys[j] as number;
      if (yi > y !== yj > y) {
        const xi = xs[i] as number;
        const xj = xs[j] as number;
        if (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) odd = !odd;
      }
    }
  }
  return odd;
}

// Km from the point to the nearest line of the area, or `limit` if none is
// nearer.
function kmTo(a: Area, lat: number, lng: number, limit: number): number {
  const perLng = KM_PER_DEGREE * Math.cos((lat * Math.PI) / 180);
  let best = limit;
  for (const { xs, ys, minX, maxX, minY, maxY } of a.rings) {
    const boxX = Math.max(minX - lng, 0, lng - maxX) * perLng;
    const boxY = Math.max(minY - lat, 0, lat - maxY) * KM_PER_DEGREE;
    if (Math.hypot(boxX, boxY) >= best) continue;
    for (let i = 0, j = xs.length - 1; i < xs.length; j = i++) {
      const ax = ((xs[j] as number) - lng) * perLng;
      const ay = ((ys[j] as number) - lat) * KM_PER_DEGREE;
      const dx = ((xs[i] as number) - lng) * perLng - ax;
      const dy = ((ys[i] as number) - lat) * KM_PER_DEGREE - ay;
      const len = dx * dx + dy * dy;
      const t = len ? Math.min(Math.max(-(ax * dx + ay * dy) / len, 0), 1) : 0;
      const km = Math.hypot(ax + t * dx, ay + t * dy);
      if (km < best) best = km;
    }
  }
  return best;
}

// The jurisdiction code (TN, ON, SON) a point lies in, or null when it lies
// in none: at sea, or outside North America. Past the state lines a point is
// abroad whatever Natural Earth says, so where its lines leave a strip that is
// in no country, or put a harbour in the sea, the nearest province or Mexican
// state takes it.
export function jurisdictionAt(lat: number, lng: number): string | null {
  const { grid } = load();
  const cx = Math.floor(lng / CELL);
  const cy = Math.floor(lat / CELL);
  for (const a of grid.get(cellKey(cx, cy)) ?? []) {
    if (lng < a.minX || lng > a.maxX || lat < a.minY || lat > a.maxY) continue;
    if (inside(a, lng, lat)) return a.code;
  }
  const near = new Set<Area>();
  for (let x = cx - 1; x <= cx + 1; x++)
    for (let y = cy - 1; y <= cy + 1; y++)
      for (const a of grid.get(cellKey(x, y)) ?? []) if (a.country !== "US") near.add(a);
  let best: string | null = null;
  let bestKm = NEIGHBOUR_KM;
  for (const a of near) {
    const km = kmTo(a, lat, lng, bestKm);
    if (km < bestKm) {
      best = a.code;
      bestKm = km;
    }
  }
  return best;
}

// A code the bundled boundaries know: a US state or DC, a province or
// territory, or a Mexican state.
export function knownJurisdiction(code: string): boolean {
  load();
  return (known as Set<string>).has(code);
}
