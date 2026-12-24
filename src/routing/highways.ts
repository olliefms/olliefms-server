import { readFile } from "node:fs/promises";
import { setImmediate as breathe } from "node:timers/promises";
import { promisify } from "node:util";
import { brotliDecompress } from "node:zlib";
import { jurisdictionAt, US_STATES } from "../ifta/jurisdictions.js";
import type { Point } from "./legs.js";
import { thinLine } from "./line.js";
import { paceOf, STREETS_MPH, type Step } from "./pace.js";
import { type RoadRoute, RouterUnavailable, type TruckRouter } from "./router.js";

// The router the server has of its own: the main roads of the United States
// (highways.bin, made by scripts/build-highways.ts from public domain data) and
// the shortest way over them. Nobody is asked and nothing leaves the server. It
// knows freeways, highways, state roads and ramps; not streets, one-way roads,
// low bridges, weight limits or where hazardous freight may not go.

// Kinds of road, and how much longer a mile of each counts, so a truck keeps to
// the freeway as a driver would.
export const FREEWAY = 0;
export const HIGHWAY = 1;
export const ROAD = 2;
export const RAMP = 3;
const COST = [1, 1.25, 1.5, 1.3];
// About what a truck averages on each, in miles an hour, and on the streets this
// map leaves out. A little low, as it knows no town or light on the way.
const MPH = [58, 48, 40, 30];

// Coordinates are kept in units of 0.00001 degree, about a metre.
export const UNITS = 100_000;

// From a place to the main roads: streets it doesn't know, taken as this much
// longer than a straight line and counted as slow.
const STREETS = 1.3;
const STREETS_COST = 2;
// A place farther than this from every main road is off the map, and so is one
// abroad, however near the border.
const REACH_MILES = 10;
// How many ways onto the main roads are tried, no farther than this beyond the
// nearest.
const WAYS_ON = 24;
const WAYS_ON_MILES = 4;
// Two places this near each other are taken to have a street between them, unless
// the road between is so much longer that water or the like must be.
const NEXT_DOOR_MILES = 1;
const NEXT_DOOR_ROAD_MILES = 3;
// Junctions, and edges, looked at before others get a turn at the processor.
const TURN = 4_096;
const EDGES_TURN = 200_000;

const RAD = Math.PI / 180;
const MILES_PER_UNIT = (3958.8 * RAD) / UNITS;

export type MapEdge = {
  a: number;
  b: number;
  cls: number;
  miles: number;
  // x, y, x, y…, its two junctions among them.
  pts: number[];
  // For a ramp: whether a street meets it at a, and at b.
  streets?: [boolean, boolean];
};

// The file, before compression: whole numbers of seven bits a byte, signed ones
// folded. Counts, then junctions, edges and the points between, each as its
// difference from the one before.
export function encodeHighways(edges: MapEdge[], at: (node: number) => [number, number]): Buffer {
  const used = [...new Set(edges.flatMap((e) => [e.a, e.b]))].map((n) => ({ n, xy: at(n) }));
  const band = (x: number) => Math.floor(x / (UNITS / 10));
  used.sort((p, q) => band(p.xy[0]) - band(q.xy[0]) || p.xy[1] - q.xy[1] || p.xy[0] - q.xy[0]);
  const id = new Map(used.map((u, i) => [u.n, i]));
  const idOf = (n: number) => id.get(n) as number;
  const list = edges
    .map((e) => {
      if (idOf(e.a) <= idOf(e.b)) return { ...e, a: idOf(e.a), b: idOf(e.b) };
      const pts: number[] = [];
      for (let i = e.pts.length - 2; i >= 0; i -= 2) pts.push(e.pts[i] ?? 0, e.pts[i + 1] ?? 0);
      const [atA, atB] = e.streets ?? [false, false];
      return { ...e, a: idOf(e.b), b: idOf(e.a), pts, streets: [atB, atA] as [boolean, boolean] };
    })
    .sort((p, q) => p.a - q.a || p.b - q.b || p.miles - q.miles);
  const out: number[] = [];
  const put = (v: number) => {
    let u = v < 0 ? -v * 2 - 1 : v * 2;
    while (u > 127) {
      out.push((u % 128) | 128);
      u = Math.floor(u / 128);
    }
    out.push(u);
  };
  put(used.length);
  put(list.length);
  put(list.reduce((n, e) => n + e.pts.length / 2 - 2, 0));
  for (const axis of [0, 1] as const) {
    let last = 0;
    for (const { xy } of used) {
      put(xy[axis] - last);
      last = xy[axis];
    }
  }
  let last = 0;
  for (const e of list) {
    put(e.a - last);
    last = e.a;
  }
  for (const e of list) put(e.b - e.a);
  for (const e of list) out.push(e.cls + (e.streets?.[0] ? 4 : 0) + (e.streets?.[1] ? 8 : 0));
  for (const e of list) put(Math.round(e.miles * 1000));
  for (const e of list) put(e.pts.length / 2 - 2);
  for (const axis of [0, 1]) {
    for (const e of list) {
      let from = e.pts[axis] ?? 0;
      for (let i = 2 + axis; i < e.pts.length - 2; i += 2) {
        put((e.pts[i] ?? 0) - from);
        from = e.pts[i] ?? 0;
      }
    }
  }
  return Buffer.from(out);
}

export type Highways = {
  nodes: number;
  x: Int32Array;
  y: Int32Array;
  edges: number;
  a: Int32Array;
  b: Int32Array;
  cls: Uint8Array;
  // 1 when a street meets the edge at a, 2 at b, 3 at both. Ramps only.
  streets: Uint8Array;
  miles: Float32Array;
  // Edge e's points between its junctions: px[from[e]] up to px[from[e + 1]].
  from: Int32Array;
  px: Int32Array;
  py: Int32Array;
  // Node n's edges: near[first[n]] up to near[first[n + 1]].
  first: Int32Array;
  near: Int32Array;
};

export async function decodeHighways(raw: Uint8Array): Promise<Highways> {
  let o = 0;
  const get = () => {
    let [v, unit, byte] = [0, 1, 128];
    while (byte > 127) {
      if (o >= raw.length) throw new Error("the highway map ends early");
      byte = raw[o++] as number;
      v += (byte & 127) * unit;
      unit *= 128;
    }
    return v % 2 ? -(v + 1) / 2 : v / 2;
  };
  const [nodes, edges, points] = [get(), get(), get()];
  const running = (n: number) => {
    const out = new Int32Array(n);
    for (let i = 0, v = 0; i < n; i++) out[i] = v += get();
    return out;
  };
  const [x, y] = [running(nodes), running(nodes)];
  await breathe();
  const a = running(edges);
  const b = new Int32Array(edges);
  for (let e = 0; e < edges; e++) b[e] = (a[e] as number) + get();
  const kinds = raw.subarray(o, o + edges);
  const cls = Uint8Array.from(kinds, (v) => v & 3);
  const streets = Uint8Array.from(kinds, (v) => v >> 2);
  o += edges;
  const miles = new Float32Array(edges);
  for (let e = 0; e < edges; e++) miles[e] = get() / 1000;
  await breathe();
  const from = new Int32Array(edges + 1);
  for (let e = 0; e < edges; e++) from[e + 1] = (from[e] as number) + get();
  const axis = (own: Int32Array) => {
    const out = new Int32Array(points);
    for (let e = 0; e < edges; e++) {
      let v = own[a[e] as number] as number;
      for (let i = from[e] as number; i < (from[e + 1] as number); i++) out[i] = v += get();
    }
    return out;
  };
  const [px, py] = [axis(x), axis(y)];
  await breathe();
  const first = new Int32Array(nodes + 1);
  for (const ends of [a, b]) for (const n of ends) first[n + 1] = (first[n + 1] as number) + 1;
  for (let n = 0; n < nodes; n++) first[n + 1] = (first[n + 1] as number) + (first[n] as number);
  const near = new Int32Array(2 * edges);
  const next = first.slice();
  for (const ends of [a, b]) {
    for (let e = 0; e < edges; e++) {
      const n = ends[e] as number;
      near[next[n] as number] = e;
      next[n] = (next[n] as number) + 1;
    }
  }
  return { nodes, x, y, edges, a, b, cls, streets, miles, from, px, py, first, near };
}

// A way onto the main roads: a point on edge e, share of the way along it.
type WayOn = { e: number; share: number; x: number; y: number; miles: number };

const milesBetween = (ax: number, ay: number, bx: number, by: number) =>
  Math.hypot((ax - bx) * Math.cos(((ay + by) / 2 / UNITS) * RAD), ay - by) * MILES_PER_UNIT;

// The points of edge e, a to b.
function pointsOf(m: Highways, e: number): Array<[number, number]> {
  const out: Array<[number, number]> = [[m.x[m.a[e] as number] as number, m.y[m.a[e] as number] as number]];
  for (let i = m.from[e] as number; i < (m.from[e + 1] as number); i++)
    out.push([m.px[i] as number, m.py[i] as number]);
  out.push([m.x[m.b[e] as number] as number, m.y[m.b[e] as number] as number]);
  return out;
}

// Trucks join a road anywhere along it, but a freeway only by a ramp: where one
// meets a street, which this map leaves out, is a way on too.
async function waysOn(m: Highways, x: number, y: number): Promise<WayOn[]> {
  const found: WayOn[] = [];
  const k = Math.cos((y / UNITS) * RAD);
  let limit = REACH_MILES;
  const add = (w: WayOn) => {
    if (w.miles > limit) return;
    limit = Math.min(limit, w.miles + WAYS_ON_MILES);
    found.push(w);
  };
  for (let e = 0; e < m.edges; e++) {
    if (e % EDGES_TURN === EDGES_TURN - 1) await breathe();
    const [a, b] = [m.a[e] as number, m.b[e] as number];
    const cls = m.cls[e] as number;
    if (cls === FREEWAY) continue;
    // Too far for any of it to matter.
    const [ax, ay] = [m.x[a] as number, m.y[a] as number];
    const reach = (limit + (m.miles[e] as number)) / MILES_PER_UNIT;
    if (Math.abs(ay - y) > reach || Math.abs(ax - x) * k > reach * 1.05) continue;
    if (cls === RAMP) {
      for (const [n, share] of [
        [a, 0],
        [b, 1],
      ] as const) {
        if (!((m.streets[e] as number) & (1 << share))) continue;
        const [nx, ny] = [m.x[n] as number, m.y[n] as number];
        add({ e, share, x: nx, y: ny, miles: milesBetween(x, y, nx, ny) });
      }
      continue;
    }
    let [best, bx, by, done, at] = [Number.POSITIVE_INFINITY, 0, 0, 0, 0];
    let [ux, uy] = [ax, ay];
    const [i0, i1] = [m.from[e] as number, m.from[e + 1] as number];
    for (let i = i0; i <= i1; i++) {
      const vx = i < i1 ? (m.px[i] as number) : (m.x[b] as number);
      const vy = i < i1 ? (m.py[i] as number) : (m.y[b] as number);
      const [dx, dy] = [(vx - ux) * k, vy - uy];
      const long = dx * dx + dy * dy;
      const t = long ? Math.max(0, Math.min(1, ((x - ux) * k * dx + (y - uy) * dy) / long)) : 0;
      const [qx, qy] = [ux + t * (vx - ux), uy + t * (vy - uy)];
      const d = ((qx - x) * k) ** 2 + (qy - y) ** 2;
      const step = Math.sqrt(long);
      if (d < best) [best, bx, by, at] = [d, qx, qy, done + t * step];
      done += step;
      [ux, uy] = [vx, vy];
    }
    add({ e, share: done ? at / done : 0, x: bx, y: by, miles: milesBetween(x, y, bx, by) });
  }
  return found
    .filter((w) => w.miles <= limit)
    .sort((p, q) => p.miles - q.miles || p.e - q.e)
    .slice(0, WAYS_ON);
}

// Part of edge e's line, from one share of its length to another.
function part(m: Highways, e: number, from: number, to: number): Array<[number, number]> {
  let pts = pointsOf(m, e);
  let [s, t] = [from, to];
  if (s > t) {
    pts = pts.reverse();
    [s, t] = [1 - s, 1 - t];
  }
  const k = Math.cos(((pts[0]?.[1] ?? 0) / UNITS) * RAD);
  const steps = pts
    .slice(1)
    .map(([x, y], i) => Math.hypot((x - (pts[i]?.[0] ?? 0)) * k, y - (pts[i]?.[1] ?? 0)));
  const total = steps.reduce((n, v) => n + v, 0);
  const at = (share: number): [number, number] => {
    let left = share * total;
    for (const [i, step] of steps.entries()) {
      const [p, q] = [pts[i], pts[i + 1]] as [[number, number], [number, number]];
      if (left <= step) {
        const f = step ? left / step : 0;
        return [p[0] + f * (q[0] - p[0]), p[1] + f * (q[1] - p[1])];
      }
      left -= step;
    }
    return pts.at(-1) as [number, number];
  };
  const out: Array<[number, number]> = [at(s)];
  let done = 0;
  for (const [i, step] of steps.entries()) {
    done += step;
    if (done > s * total && done < t * total) out.push(pts[i + 1] as [number, number]);
  }
  out.push(at(t));
  return out;
}

// The least of a set of numbered costs first.
class Heap {
  #cost: number[] = [];
  #node: number[] = [];
  get size() {
    return this.#cost.length;
  }
  push(cost: number, node: number) {
    const [c, v] = [this.#cost, this.#node];
    let i = c.length;
    while (i > 0) {
      const up = (i - 1) >> 1;
      if ((c[up] as number) <= cost) break;
      c[i] = c[up] as number;
      v[i] = v[up] as number;
      i = up;
    }
    c[i] = cost;
    v[i] = node;
  }
  pop(): [number, number] {
    const [c, v] = [this.#cost, this.#node];
    const top: [number, number] = [c[0] as number, v[0] as number];
    const [cost, node] = [c.pop() as number, v.pop() as number];
    if (c.length) {
      let i = 0;
      for (;;) {
        let down = 2 * i + 1;
        if (down >= c.length) break;
        if (down + 1 < c.length && (c[down + 1] as number) < (c[down] as number)) down += 1;
        if ((c[down] as number) >= cost) break;
        c[i] = c[down] as number;
        v[i] = v[down] as number;
        i = down;
      }
      c[i] = cost;
      v[i] = node;
    }
    return top;
  }
}

const inUnitedStates = (p: Point) => US_STATES.has(jurisdictionAt(p.lat, p.lng) ?? "");

// The shortest way between two places, or null when the map has none.
export async function driveOver(m: Highways, from: Point, to: Point): Promise<RoadRoute | null> {
  const [sx, sy, tx, ty] = [from.lng * UNITS, from.lat * UNITS, to.lng * UNITS, to.lat * UNITS];
  const straight = milesBetween(sx, sy, tx, ty);
  const starts = await waysOn(m, sx, sy);
  await breathe();
  const ends = await waysOn(m, tx, ty);
  await breathe();
  const costOf = (e: number) => (m.miles[e] as number) * (COST[m.cls[e] as number] as number);
  const streets = (miles: number) => miles * STREETS * STREETS_COST;

  if (!starts.length || !ends.length || !inUnitedStates(from) || !inUnitedStates(to)) return null;

  // Along the one road both are on.
  let best = { cost: Number.POSITIVE_INFINITY, end: -1, start: -1, node: -1 };
  for (const [i, s] of starts.entries()) {
    for (const [j, t] of ends.entries()) {
      if (s.e !== t.e) continue;
      const cost = streets(s.miles + t.miles) + Math.abs(s.share - t.share) * costOf(s.e);
      if (cost < best.cost) best = { cost, start: i, end: j, node: -1 };
    }
  }

  const cost = new Float64Array(m.nodes).fill(Number.POSITIVE_INFINITY);
  // The edge a junction was reached by; below zero, the way on (-1 - its place).
  const by = new Int32Array(m.nodes);
  const done = new Uint8Array(m.nodes);
  // No road is shorter than a straight line, here a flat one: a little less, for
  // the earth's curve. What is left of that costs a route a few feet.
  const left = (n: number) => 0.99 * milesBetween(m.x[n] as number, m.y[n] as number, tx, ty);
  const heap = new Heap();
  const reach = (n: number, c: number, how: number) => {
    if (c >= (cost[n] as number)) return;
    cost[n] = c;
    by[n] = how;
    heap.push(c + left(n), n);
  };
  for (const [i, s] of starts.entries()) {
    reach(m.a[s.e] as number, streets(s.miles) + s.share * costOf(s.e), -1 - i);
    reach(m.b[s.e] as number, streets(s.miles) + (1 - s.share) * costOf(s.e), -1 - i);
  }
  const off = new Map<number, Array<{ end: number; cost: number }>>();
  for (const [end, t] of ends.entries()) {
    for (const [n, share] of [
      [m.a[t.e] as number, t.share],
      [m.b[t.e] as number, 1 - t.share],
    ] as const) {
      off.set(n, [...(off.get(n) ?? []), { end, cost: streets(t.miles) + share * costOf(t.e) }]);
    }
  }
  for (let turns = 1; heap.size; turns++) {
    if (turns % TURN === 0) await breathe();
    const [c, n] = heap.pop();
    if (c >= best.cost) break;
    if (done[n]) continue;
    done[n] = 1;
    for (const o of off.get(n) ?? []) {
      const all = (cost[n] as number) + o.cost;
      if (all < best.cost) best = { cost: all, end: o.end, start: -1, node: n };
    }
    for (let i = m.first[n] as number; i < (m.first[n + 1] as number); i++) {
      const e = m.near[i] as number;
      const other = m.a[e] === n ? (m.b[e] as number) : (m.a[e] as number);
      if (!done[other]) reach(other, (cost[n] as number) + costOf(e), e);
    }
  }
  if (best.cost === Number.POSITIVE_INFINITY) return null;

  // Back from the end to the start.
  const t = ends[best.end] as WayOn;
  let miles = 0;
  // From the end back, as the parts.
  const steps: Step[] = [];
  const drive = (length: number, mph: number) => {
    miles += length;
    steps.push({ miles: length, seconds: (length / mph) * 3_600 });
  };
  const along = (e: number, share: number) =>
    drive(share * (m.miles[e] as number), MPH[m.cls[e] as number] as number);
  drive(t.miles * STREETS, STREETS_MPH);
  const parts: Array<Array<[number, number]>> = [];
  let s: WayOn;
  if (best.node < 0) {
    s = starts[best.start] as WayOn;
    along(s.e, Math.abs(s.share - t.share));
    parts.push(part(m, s.e, s.share, t.share));
  } else {
    let n = best.node;
    const side = m.a[t.e] === n && (m.b[t.e] !== n || t.share <= 0.5) ? 0 : 1;
    along(t.e, Math.abs(side - t.share));
    parts.push(part(m, t.e, side, t.share));
    while ((by[n] as number) >= 0) {
      const e = by[n] as number;
      const back = m.a[e] === n;
      along(e, 1);
      const pts = pointsOf(m, e);
      parts.push(back ? pts.reverse() : pts);
      n = back ? (m.b[e] as number) : (m.a[e] as number);
    }
    s = starts[-1 - (by[n] as number)] as WayOn;
    const at = m.a[s.e] === n ? 0 : 1;
    along(s.e, Math.abs(at - s.share));
    parts.push(part(m, s.e, s.share, at));
  }
  drive(s.miles * STREETS, STREETS_MPH);
  const nextDoor = straight * STREETS;
  if (straight <= NEXT_DOOR_MILES && miles > nextDoor && miles <= NEXT_DOOR_ROAD_MILES) {
    const seconds = (nextDoor / STREETS_MPH) * 3_600;
    return { miles: nextDoor, line: [from, to], pace: paceOf([{ miles: nextDoor, seconds }]) };
  }
  const line: Point[] = [from];
  for (const pts of parts.reverse()) {
    for (const [x, y] of pts) {
      const p = { lat: y / UNITS, lng: x / UNITS };
      const last = line.at(-1) as Point;
      if (Math.abs(p.lat - last.lat) > 1e-6 || Math.abs(p.lng - last.lng) > 1e-6) line.push(p);
    }
  }
  line.push(to);
  return { miles, line: thinLine(line), pace: paceOf(steps.reverse()) };
}

const MAP = new URL("./highways.bin", import.meta.url);
const unpack = promisify(brotliDecompress);

// The map is read the first time it is needed and kept, about 40 MB.
export function highwayRouter(read: () => Promise<Highways> = readMap): TruckRouter {
  let map: Promise<Highways> | undefined;
  return {
    provider: "highways",
    async route(from, to) {
      map ??= read();
      let ready: Highways;
      try {
        ready = await map;
      } catch (err) {
        map = undefined;
        throw new RouterUnavailable(`the highway map: ${err instanceof Error ? err.message : "unreadable"}`);
      }
      return driveOver(ready, from, to);
    },
  };
}

const readMap = async () => decodeHighways(await unpack(await readFile(MAP)));

// The one the whole server shares, so that the map is kept once.
export const ownMap = highwayRouter();
