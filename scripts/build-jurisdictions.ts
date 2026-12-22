// Builds src/ifta/boundaries.data.ts, the state and province lines IFTA miles
// are split by, from public domain data:
//
// - United States: the Census Bureau's state lines (2025 TIGER/Line), as the
//   USGS National Boundary Dataset publishes them. Fetch the zips as
//   scripts/build-places.ts says (its unzip line takes what this needs too).
//   They run to the international border and out over the water.
// - Canada and Mexico: Natural Earth's 1:10m "admin 1 states and provinces",
//     https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_admin_1_states_provinces.geojson
//
//   npx tsx scripts/build-jurisdictions.ts nbd ne_10m_admin_1_states_provinces.geojson
//
// Simplifies the lines (Douglas-Peucker, about 50 m) and writes the rings as
// delta-encoded integers at 1e-4 degree (about 11 m), so the server needs no
// PostGIS and no outside service to tell which state or province a position
// is in. A line two states share is simplified once for both, so no gap or
// overlap opens between them.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { US_STATES } from "../src/ifta/jurisdictions.js";
import { CODES, type Pt, readDbf, readRings } from "./usgs.js";

const SCALE = 1e4;
const TOLERANCE = 0.0005;
const NEIGHBOURS: Record<string, string> = { CAN: "CA", MEX: "MX" };

function simplify(points: Pt[]): Pt[] {
  if (points.length <= 2) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop() as [number, number];
    const [ax, ay] = points[a] as Pt;
    const [bx, by] = points[b] as Pt;
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    let worst = -1;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = points[i] as Pt;
      const d =
        len === 0 ? Math.hypot(px - ax, py - ay) : Math.abs(dy * px - dx * py + bx * ay - by * ax) / len;
      if (d > worst) {
        worst = d;
        at = i;
      }
    }
    if (worst > TOLERANCE && at > 0) {
      keep[at] = 1;
      stack.push([a, at], [at, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

const keyOf = ([x, y]: Pt) => `${x.toFixed(7)},${y.toFixed(7)}`;
// Which states each point of the state lines belongs to.
const owners = new Map<string, string>();

// Simplifies a closed ring in stretches, cut where the states on the line
// change. Each stretch is worked in one fixed direction, so the state on the
// other side gets the same points.
function simplifyRing(closed: Pt[]): Pt[] {
  const ring = closed.slice(0, -1);
  const keys = ring.map(keyOf);
  const n = ring.length;
  const who = (i: number) => owners.get(keys[(i + n) % n] as string) ?? "";
  const cuts = keys.flatMap((_, i) => (who(i) !== who(i - 1) || who(i) !== who(i + 1) ? [i] : []));
  // An island or an enclave has no such place: cut it at its first point in
  // key order, the same for the ring and for the hole around it.
  if (!cuts.length) cuts.push(keys.reduce((best, k, i) => (k < (keys[best] as string) ? i : best), 0));
  const out: Pt[] = [];
  for (const [c, from] of cuts.entries()) {
    const to = cuts[c + 1] ?? (cuts[0] as number) + n;
    const arc = Array.from({ length: to - from + 1 }, (_, i) => ring[(from + i) % n] as Pt);
    const [a, b] = [keyOf(arc[0] as Pt), keyOf(arc.at(-1) as Pt)];
    const back = a === b ? keyOf(arc[1] as Pt) > keyOf(arc.at(-2) as Pt) : a > b;
    const s = back ? simplify(arc.reverse()).reverse() : simplify(arc);
    out.push(...s.slice(0, -1));
  }
  return out;
}

const encode = (ring: Pt[]) => {
  let px = 0;
  let py = 0;
  const nums: number[] = [];
  for (const [x, y] of ring) {
    const qx = Math.round(x * SCALE);
    const qy = Math.round(y * SCALE);
    if (nums.length && qx === px && qy === py) continue;
    nums.push(qx - px, qy - py);
    px = qx;
    py = qy;
  }
  return nums.join(",");
};

const [nbd, neFile] = process.argv.slice(2);
if (!nbd || !neFile) throw new Error("usage: build-jurisdictions.ts <nbd dir> <ne states and provinces>");

const out: Array<{ code: string; country: string; rings: string[] }> = [];

const states = new Map<string, Pt[][]>();
for (const dir of readdirSync(nbd, { withFileTypes: true })) {
  if (!dir.isDirectory()) continue;
  const file = join(nbd, dir.name, "GU_StateOrTerritory");
  const rows = readDbf(`${file}.dbf`);
  for (const [i, rings] of readRings(`${file}.shp`).entries()) {
    const name = rows[i]?.STATE_NAME ?? "";
    const code = CODES[name];
    if (!code) throw new Error(`no code for ${name}`);
    if (US_STATES.has(code)) states.set(code, [...(states.get(code) ?? []), ...rings]);
  }
}
for (const code of US_STATES) if (!states.has(code)) throw new Error(`no lines for ${code}`);
for (const [code, rings] of [...states].sort(([a], [b]) => (a < b ? -1 : 1)))
  for (const key of new Set(rings.flat().map(keyOf))) owners.set(key, `${owners.get(key) ?? ""} ${code}`);
for (const [code, rings] of states)
  out.push({
    code,
    country: "US",
    rings: rings
      .map(simplifyRing)
      .filter((r) => r.length >= 3)
      .map(encode),
  });

const geo = JSON.parse(readFileSync(neFile, "utf8")) as {
  features: Array<{ properties: Record<string, string>; geometry: { type: string; coordinates: unknown } }>;
};
for (const f of geo.features) {
  const country = NEIGHBOURS[f.properties.adm0_a3 ?? ""];
  if (!country) continue;
  const iso = f.properties.iso_3166_2 ?? "";
  const code = iso.split("-")[1] ?? "";
  if (!/^[A-Z]{2,3}$/.test(code)) continue;
  const polys =
    f.geometry.type === "Polygon" ? [f.geometry.coordinates as Pt[][]] : (f.geometry.coordinates as Pt[][][]);
  const rings = polys
    .flat()
    .map(simplify)
    .filter((r) => r.length >= 4)
    .map(encode);
  out.push({ code, country, rings });
}
out.sort((a, b) => (a.country + a.code < b.country + b.code ? -1 : 1));

const text = out.map((j) => `${j.country}:${j.code}:${j.rings.join(";")}`).join("\n");
writeFileSync(
  new URL("../src/ifta/boundaries.data.ts", import.meta.url),
  "// Generated by scripts/build-jurisdictions.ts from the Census Bureau's state lines (2025\n" +
    "// TIGER/Line) as the U.S. Geological Survey publishes them, and Natural Earth (public domain).\n" +
    "// Do not edit. One line per jurisdiction: country:code:ring;ring, each ring delta-encoded\n" +
    "// integers at 1e-4 degree, x (longitude) then y. A new version makes the server work out the\n" +
    "// GPS days of unfiled quarters again (src/ifta/job.ts).\n" +
    `export const BOUNDARIES_VERSION = "${createHash("sha256").update(text).digest("hex").slice(0, 12)}";\n` +
    `export const BOUNDARIES = ${JSON.stringify(text)};\n`,
);
console.log(out.length, "jurisdictions");
