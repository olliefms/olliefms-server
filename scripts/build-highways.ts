// Builds src/routing/highways.bin, the main roads of the United States that the
// built-in router drives (src/routing/highways.ts), from the USGS National
// Transportation Dataset: the Census Bureau's TIGER/Line roads, public domain.
// One zip per state, about 10 GB in all:
//     mkdir ntd && cd ntd
//     curl -s "https://prd-tnm.s3.amazonaws.com/?prefix=StagedProducts/Tran/Shape/&max-keys=1000" |
//       grep -o 'StagedProducts/Tran/Shape/[^<]*\.zip' | grep -v -E 'Samoa|Guam|Mariana|Puerto|Virgin_I' |
//       sed 's|^|https://prd-tnm.s3.amazonaws.com/|' | xargs -P6 -n1 curl -sfO
//
//   npx tsx --max-old-space-size=8192 scripts/build-highways.ts ntd
//
// Needs `unzip`, takes some minutes and leaves the zips as they are.

import { execFileSync, spawn } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { brotliCompressSync, constants } from "node:zlib";
import {
  encodeHighways,
  FREEWAY,
  HIGHWAY,
  type MapEdge,
  RAMP,
  ROAD,
  UNITS,
} from "../src/routing/highways.js";

// How far a line may be from the road, in units of 0.00001 degree: about 45 m.
const TOLERANCE = 40;
// A main road that just ends this close (about 200 m) to another, ahead of it, is
// one the data broke: the two are joined.
const GAP = 180;
// The same for a freeway that goes on this far ahead (about 5 km) the same way,
// within 20 degrees: a few interstates lack that much (I-94 in North Dakota).
const FREEWAY_GAP = 4_500;
// A piece of the map with fewer junctions than this joins nothing.
const MIN_PIECE = 40;

// Parkways shut to trucks: New York's, Connecticut's, and in New Jersey the
// Palisades and Garden State (whose southern part is open, but has other roads
// beside it).
const noTrucks = (state: string, name: string) =>
  ((state === "36" || state === "09") && /\b(Pkwy|Parkway)\b/i.test(name)) ||
  (state === "34" && /\b(Palisades Interstate|Garden State) (Pkwy|Parkway)\b/i.test(name));

type Seg = { cls: number; miles: number; pts: Int32Array };

// Reads a stream by exact lengths.
class Reader {
  #it: AsyncIterator<Buffer>;
  #buf: Buffer = Buffer.alloc(0);
  constructor(stream: Readable) {
    this.#it = stream[Symbol.asyncIterator]();
  }
  async take(n: number): Promise<Buffer> {
    if (this.#buf.length < n) {
      const parts = [this.#buf];
      let have = this.#buf.length;
      while (have < n) {
        const next = await this.#it.next();
        if (next.done) throw new Error("the file ends early");
        parts.push(next.value);
        have += next.value.length;
      }
      this.#buf = Buffer.concat(parts, have);
    }
    const out = this.#buf.subarray(0, n);
    this.#buf = this.#buf.subarray(n);
    return out;
  }
}

const RAD = Math.PI / 180;
const MILES_PER_DEGREE = 3958.8 * RAD;
function milesOf(xy: number[]): number {
  let sum = 0;
  for (let i = 2; i < xy.length; i += 2) {
    const [a, b, c, d] = [xy[i - 2] ?? 0, xy[i - 1] ?? 0, xy[i] ?? 0, xy[i + 1] ?? 0];
    sum += Math.hypot((c - a) * Math.cos(((b + d) / 2) * RAD), d - b) * MILES_PER_DEGREE;
  }
  return sum;
}

async function readState(zip: string, add: (cls: number, xy: number[]) => void): Promise<void> {
  const names = execFileSync("unzip", ["-Z1", zip], { encoding: "utf8" })
    .split("\n")
    .filter((n) => /Trans_RoadSegment[^/]*\.dbf$/.test(n));
  if (!names.length) throw new Error(`${zip} has no roads`);
  for (const dbf of names) {
    const open = (name: string) =>
      new Reader(spawn("unzip", ["-p", zip, name], { stdio: ["ignore", "pipe", "inherit"] }).stdout);
    const [table, shapes] = [open(dbf), open(dbf.replace(/dbf$/, "shp"))];
    const head = Buffer.from(await table.take(32));
    const fields = Buffer.from(await table.take(head.readUInt16LE(8) - 32));
    const at = new Map<string, [number, number]>();
    for (let o = 0, p = 1; fields[o] !== 0x0d && o + 32 <= fields.length; o += 32) {
      const size = fields[o + 16] ?? 0;
      at.set(fields.toString("latin1", o, o + 11).split("\0")[0] ?? "", [p, p + size]);
      p += size;
    }
    const [frcAt, codeAt, nameAt, countyAt, usAt, interstateAt] = [
      "tnmfrc",
      "mtfcc_code",
      "name",
      "stco_fipsc",
      "us_route",
      "interstate",
    ].map((f) => {
      const range = at.get(f);
      if (!range) throw new Error(`${dbf} has no column ${f}`);
      return range;
    }) as [
      [number, number],
      [number, number],
      [number, number],
      [number, number],
      [number, number],
      [number, number],
    ];
    await shapes.take(100);
    const count = head.readUInt32LE(4);
    const size = head.readUInt16LE(10);
    for (let i = 0; i < count; i++) {
      const row = await table.take(size);
      const shape = await shapes.take((await shapes.take(8)).readInt32BE(4) * 2);
      const text = ([a, b]: [number, number]) => row.toString("latin1", a, b).trim();
      const [frc, code] = [text(frcAt).slice(0, 1), text(codeAt)];
      if (frc !== "1" && frc !== "2" && !["S1100", "S1200", "S1630"].includes(code)) continue;
      if (![3, 13, 23].includes(shape.readInt32LE(0))) continue;
      if (noTrucks(text(countyAt).slice(0, 2), text(nameAt))) continue;
      const cls =
        code === "S1630"
          ? RAMP
          : frc === "1" || code === "S1100"
            ? FREEWAY
            : text(usAt) || text(interstateAt)
              ? HIGHWAY
              : ROAD;
      const [parts, points] = [shape.readInt32LE(36), shape.readInt32LE(40)];
      for (let k = 0; k < parts; k++) {
        const from = shape.readInt32LE(44 + 4 * k);
        const to = k + 1 < parts ? shape.readInt32LE(48 + 4 * k) : points;
        const xy: number[] = [];
        for (let j = from; j < to; j++)
          xy.push(shape.readDoubleLE(44 + 4 * parts + 16 * j), shape.readDoubleLE(52 + 4 * parts + 16 * j));
        add(cls, xy);
      }
    }
  }
}

const keyOf = (x: number, y: number) => (x + 180 * UNITS) * 2 ** 25 + (y + 90 * UNITS);

// The points of a line that keep it within TOLERANCE.
function simplify(pts: number[]): number[] {
  const n = pts.length / 2;
  const X = (i: number) => pts[2 * i] ?? 0;
  const Y = (i: number) => pts[2 * i + 1] ?? 0;
  const k = Math.cos((Y(0) / UNITS) * RAD);
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const todo: Array<[number, number]> = [[0, n - 1]];
  for (let next = todo.pop(); next; next = todo.pop()) {
    const [a, b] = next;
    const [dx, dy] = [(X(b) - X(a)) * k, Y(b) - Y(a)];
    const long = dx * dx + dy * dy;
    let [worst, at] = [TOLERANCE, 0];
    for (let i = a + 1; i < b; i++) {
      const [x, y] = [(X(i) - X(a)) * k, Y(i) - Y(a)];
      const t = long ? Math.max(0, Math.min(1, (x * dx + y * dy) / long)) : 0;
      const d = Math.hypot(x - t * dx, y - t * dy);
      if (d > worst) [worst, at] = [d, i];
    }
    if (at) {
      keep[at] = 1;
      todo.push([a, at], [at, b]);
    }
  }
  return pts.filter((_, i) => keep[i >> 1]);
}

const dir = process.argv[2];
if (!dir) throw new Error("usage: build-highways.ts <directory of zips>");

// Every segment once: those on a state line are in both states' files.
const segs: Seg[] = [];
const known = new Map<string, number>();
const nodes = new Map<number, number>();
const nodeXY: number[] = [];
const nodeOf = (x: number, y: number) => {
  const key = keyOf(x, y);
  let id = nodes.get(key);
  if (id === undefined) {
    id = nodeXY.length / 2;
    nodes.set(key, id);
    nodeXY.push(x, y);
  }
  return id;
};
const endsOf: number[] = [];
function addSeg(cls: number, miles: number, pts: Int32Array) {
  const a = nodeOf(pts[0] ?? 0, pts[1] ?? 0);
  const b = nodeOf(pts[pts.length - 2] ?? 0, pts[pts.length - 1] ?? 0);
  if (a === b) return;
  const key = `${Math.min(a, b)},${Math.max(a, b)},${Math.round(miles * 200)}`;
  const same = known.get(key);
  if (same !== undefined) {
    const seg = segs[same];
    if (seg && cls < seg.cls) seg.cls = cls;
    return;
  }
  known.set(key, segs.length);
  segs.push({ cls, miles, pts });
  endsOf.push(a, b);
}
const zips = readdirSync(dir)
  .filter((f) => f.endsWith(".zip"))
  .sort();
if (zips.length < 51) console.warn(`only ${zips.length} of the 50 states and DC are there`);
const queue = [...zips];
const read: Array<{ name: string; roads: Array<[number, number, Int32Array]> }> = [];
await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (let name = queue.shift(); name; name = queue.shift()) {
      const roads: Array<[number, number, Int32Array]> = [];
      await readState(join(dir, name), (cls, xy) =>
        roads.push([cls, milesOf(xy), Int32Array.from(xy, (v) => Math.round(v * UNITS))]),
      );
      read.push({ name, roads });
      console.log(name, roads.length);
    }
  }),
);
// In one order whatever finished first, so the same data gives the same file.
for (const { roads } of read.sort((a, b) => (a.name < b.name ? -1 : 1))) for (const r of roads) addSeg(...r);
known.clear();

const X = (n: number) => nodeXY[2 * n] ?? 0;
const Y = (n: number) => nodeXY[2 * n + 1] ?? 0;
const end = (s: number, k: 0 | 1) => endsOf[2 * s + k] ?? 0;
function neighbours(): number[][] {
  const out: number[][] = Array.from({ length: nodeXY.length / 2 }, () => []);
  for (let s = 0; s < segs.length; s++) {
    out[end(s, 0)]?.push(s);
    out[end(s, 1)]?.push(s);
  }
  return out;
}

// Joins main roads the data broke.
let near = neighbours();
const main = (n: number) => (near[n] ?? []).some((s) => (segs[s]?.cls ?? RAMP) <= HIGHWAY);
const cells = new Map<number, number[]>();
const cell = (x: number, y: number) => Math.floor(x / GAP) * 2 ** 25 + Math.floor(y / GAP);
for (let n = 0; n < near.length; n++) {
  if (!main(n)) continue;
  const c = cell(X(n), Y(n));
  const own = cells.get(c);
  if (own) own.push(n);
  else cells.set(c, [n]);
}
let joined = 0;
// Where a road that just ends at n was going, as a step of length 1; null when
// it does not just end.
function heading(n: number): [number, number] | null {
  const [s, more] = near[n] ?? [];
  if (s === undefined || more !== undefined) return null;
  const pts = segs[s]?.pts ?? new Int32Array();
  const from = end(s, 0) === n ? [pts[2], pts[3]] : [pts[pts.length - 4], pts[pts.length - 3]];
  const k = Math.cos((Y(n) / UNITS) * RAD);
  const [dx, dy] = [(X(n) - (from[0] ?? 0)) * k, Y(n) - (from[1] ?? 0)];
  const long = Math.hypot(dx, dy);
  return long ? [dx / long, dy / long] : null;
}
const joinUp = (n: number, to: number) => {
  const line = Int32Array.of(X(n), Y(n), X(to), Y(to));
  addSeg(segs[near[n]?.[0] ?? -1]?.cls ?? HIGHWAY, milesOf([...line].map((v) => v / UNITS)), line);
  joined += 1;
};
const loose: Array<{ n: number; dx: number; dy: number }> = [];
for (let n = 0; n < near.length; n++) {
  const going = main(n) ? heading(n) : null;
  if (!going) continue;
  const [dx, dy] = going;
  const k = Math.cos((Y(n) / UNITS) * RAD);
  let [best, to] = [GAP, -1];
  for (const i of [-GAP, 0, GAP])
    for (const j of [-GAP, 0, GAP])
      for (const m of cells.get(cell(X(n) + i, Y(n) + j)) ?? []) {
        const [x, y] = [(X(m) - X(n)) * k, Y(m) - Y(n)];
        const d = Math.hypot(x, y);
        // Within 60 degrees of the way the road was going.
        if (m !== n && d < best && x * dx + y * dy > 0.5 * d) [best, to] = [d, m];
      }
  if (to >= 0) joinUp(n, to);
  else if (segs[near[n]?.[0] ?? -1]?.cls === FREEWAY) loose.push({ n, dx, dy });
}
// The way a freeway leaves node m along segment i, as a step of length 1.
function leaving(m: number, i: number): [number, number] {
  const pts = segs[i]?.pts ?? new Int32Array();
  const to = end(i, 0) === m ? [pts[2], pts[3]] : [pts[pts.length - 4], pts[pts.length - 3]];
  const [x, y] = [((to[0] ?? 0) - X(m)) * Math.cos((Y(m) / UNITS) * RAD), (to[1] ?? 0) - Y(m)];
  const long = Math.hypot(x, y) || 1;
  return [x / long, y / long];
}
for (const p of loose) {
  const k = Math.cos((Y(p.n) / UNITS) * RAD);
  let [best, to] = [FREEWAY_GAP, -1];
  for (let m = 0; m < near.length; m++) {
    const y = Y(m) - Y(p.n);
    if (m === p.n || Math.abs(y) > best) continue;
    const x = (X(m) - X(p.n)) * k;
    const d = Math.hypot(x, y);
    if (d >= best || x * p.dx + y * p.dy < 0.94 * d) continue;
    const goesOn = (near[m] ?? []).some((i) => {
      if (segs[i]?.cls !== FREEWAY) return false;
      const [u, v] = leaving(m, i);
      return u * p.dx + v * p.dy > 0.94;
    });
    if (goesOn) [best, to] = [d, m];
  }
  if (to >= 0) joinUp(p.n, to);
}
near = neighbours();

// Runs of segments with nothing joining between become one edge.
const used = new Uint8Array(segs.length);
let edges: MapEdge[] = [];
const through = (n: number) => {
  const [a, b, c] = near[n] ?? [];
  return a !== undefined && b !== undefined && c === undefined && segs[a]?.cls === segs[b]?.cls;
};
function follow(first: number, start: number) {
  const pts: number[] = [X(start), Y(start)];
  let [s, n, miles] = [first, start, 0];
  for (;;) {
    used[s] = 1;
    const seg = segs[s] as Seg;
    miles += seg.miles;
    const forward = end(s, 0) === n;
    const count = seg.pts.length / 2;
    for (let i = 1; i < count; i++) {
      const j = forward ? i : count - 1 - i;
      pts.push(seg.pts[2 * j] ?? 0, seg.pts[2 * j + 1] ?? 0);
    }
    n = end(s, forward ? 1 : 0);
    if (!through(n)) break;
    const [a, b] = near[n] ?? [];
    const next = a === s ? b : a;
    if (next === undefined || used[next]) break;
    s = next;
  }
  edges.push({ a: start, b: n, cls: (segs[first] as Seg).cls, miles, pts: simplify(pts) });
}
for (let n = 0; n < near.length; n++)
  if (!through(n)) for (const s of near[n] ?? []) if (!used[s]) follow(s, n);
for (let s = 0; s < segs.length; s++) if (!used[s]) follow(s, end(s, 0));

// Leaves out pieces that join nothing.
const parent = new Int32Array(near.length).map((_, i) => i);
const root = (n: number): number => {
  let r = n;
  while (parent[r] !== r) r = parent[r] = parent[parent[r] ?? 0] ?? 0;
  return r;
};
for (const e of edges) parent[root(e.a)] = root(e.b);
const members = new Map<number, Set<number>>();
for (const e of edges) {
  const r = root(e.a);
  members.set(r, (members.get(r) ?? new Set()).add(e.a).add(e.b));
}
edges = edges.filter((e) => (members.get(root(e.a))?.size ?? 0) >= MIN_PIECE);

const raw = encodeHighways(edges, (n) => [X(n), Y(n)]);
const packed = brotliCompressSync(raw, {
  params: {
    [constants.BROTLI_PARAM_QUALITY]: 11,
    [constants.BROTLI_PARAM_LGWIN]: 24,
    [constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
  },
});
writeFileSync(new URL("../src/routing/highways.bin", import.meta.url), packed);
console.log(
  `${segs.length} segments, ${joined} joined, ${edges.length} edges, ${raw.length} bytes, ${packed.length} packed`,
);
