// Builds src/geocoding/places.data.ts, the towns the tracking page names
// ("Near Jackson, TN"), from public domain data:
//
// - United States and territories: the USGS National Boundary Dataset, which
//   carries the Census Bureau's places (2025 TIGER/Line city limits, with
//   their 2020 census population) and state lines. One zip per state:
//     mkdir nbd && cd nbd
//     curl -s "https://prd-tnm.s3.amazonaws.com/?prefix=StagedProducts/GovtUnit/Shape/&max-keys=1000" |
//       grep -o 'StagedProducts/GovtUnit/Shape/[^<]*\.zip' |
//       sed 's|^|https://prd-tnm.s3.amazonaws.com/|' | xargs -P6 -n1 curl -sfO
//     for z in *.zip; do
//       unzip -qjo "$z" 'Shape/GU_*corporatedPlace.*' 'Shape/GU_StateOrTerritory.*' -d "${z%.zip}"
//     done
// - Canada and Mexico: Natural Earth's 1:10m populated places,
//     https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_populated_places_simple.geojson
//
//   npx tsx scripts/build-places.ts nbd ne_10m_populated_places_simple.geojson

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jurisdictionAt } from "../src/ifta/jurisdictions.js";

const MIN_POPULATION = 1000;
// Some places have no population in the data, most of them incorporated or
// redrawn since the 2020 census. One this large is kept, counted as
// MIN_POPULATION; a smaller one is left out.
const MIN_UNCOUNTED_KM2 = 10;
// City limits are simplified to about 400 m and state lines to 200 m, both
// kept to 0.001 degree: the page's coarse position is a kilometre wide.
const TOLERANCE = 0.004;
const STATE_TOLERANCE = 0.002;
const SCALE = 1000;
// A piece of a town or a hole in it smaller than this is left out (square
// degrees, about 0.3 square km), unless the town has no larger piece.
const MIN_RING = 0.00003;

const CODES: Record<string, string> = Object.fromEntries(
  (
    "Alabama=AL,Alaska=AK,American Samoa=AS,Arizona=AZ,Arkansas=AR,California=CA,Colorado=CO,Connecticut=CT," +
    "Delaware=DE,District of Columbia=DC,Florida=FL,Georgia=GA,Guam=GU,Hawaii=HI,Idaho=ID,Illinois=IL," +
    "Indiana=IN,Iowa=IA,Kansas=KS,Kentucky=KY,Louisiana=LA,Maine=ME,Maryland=MD,Massachusetts=MA,Michigan=MI," +
    "Minnesota=MN,Mississippi=MS,Missouri=MO,Montana=MT,Nebraska=NE,Nevada=NV,New Hampshire=NH,New Jersey=NJ," +
    "New Mexico=NM,New York=NY,North Carolina=NC,North Dakota=ND,Commonwealth of the Northern Mariana Islands=MP," +
    "Ohio=OH,Oklahoma=OK,Oregon=OR,Pennsylvania=PA,Puerto Rico=PR,Rhode Island=RI,South Carolina=SC," +
    "South Dakota=SD,Tennessee=TN,Texas=TX,United States Virgin Islands=VI,Utah=UT,Vermont=VT,Virginia=VA," +
    "Washington=WA,West Virginia=WV,Wisconsin=WI,Wyoming=WY"
  )
    .split(",")
    .map((p) => p.split("=") as [string, string]),
);

type Pt = [number, number];
type Place = { name: string; population: number; rings: Pt[][] };
const out = new Map<string, Place[]>();
const add = (code: string, p: Place) => out.set(code, [...(out.get(code) ?? []), p]);

// The dBase table of a shapefile, as text (Windows-1252, as USGS writes it).
function readDbf(path: string): Array<Record<string, string>> {
  const b = readFileSync(path);
  const text = new TextDecoder("windows-1252");
  const count = b.readUInt32LE(4);
  const header = b.readUInt16LE(8);
  const size = b.readUInt16LE(10);
  const fields: Array<{ name: string; length: number }> = [];
  for (let o = 32; b[o] !== 0x0d; o += 32)
    fields.push({ name: text.decode(b.subarray(o, o + 11)).split("\0")[0] ?? "", length: b[o + 16] ?? 0 });
  const rows: Array<Record<string, string>> = [];
  for (let i = 0; i < count; i++) {
    let p = header + i * size + 1;
    const row: Record<string, string> = {};
    for (const f of fields) {
      row[f.name] = text.decode(b.subarray(p, p + f.length)).trim();
      p += f.length;
    }
    rows.push(row);
  }
  return rows;
}

// The rings of each polygon in a .shp, in record order.
function readRings(path: string): Pt[][][] {
  const b = readFileSync(path);
  const records: Pt[][][] = [];
  for (let o = 100; o < b.length; ) {
    const r = o + 8;
    o = r + b.readInt32BE(o + 4) * 2;
    if (b.readInt32LE(r) !== 5) throw new Error(`${path}: record ${records.length + 1} is not a polygon`);
    const parts = b.readInt32LE(r + 36);
    const points = b.readInt32LE(r + 40);
    const at = r + 44 + 4 * parts;
    const rings: Pt[][] = [];
    for (let k = 0; k < parts; k++) {
      const to = k + 1 < parts ? b.readInt32LE(r + 48 + 4 * k) : points;
      const ring: Pt[] = [];
      for (let i = b.readInt32LE(r + 44 + 4 * k); i < to; i++)
        ring.push([b.readDoubleLE(at + 16 * i), b.readDoubleLE(at + 16 * i + 8)]);
      rings.push(ring);
    }
    records.push(rings);
  }
  return records;
}

function ringArea(ring: Pt[]): number {
  const [x0, y0] = ring[0] as Pt;
  let area = 0;
  for (let i = 0; i + 1 < ring.length; i++) {
    const [ax, ay] = ring[i] as Pt;
    const [bx, by] = ring[i + 1] as Pt;
    area += (ax - x0) * (by - y0) - (bx - x0) * (ay - y0);
  }
  return Math.abs(area / 2);
}

// Douglas-Peucker. A closed ring's first and last points are the same, so
// the first split is at the point farthest from it.
function simplify(points: Pt[], tolerance: number): Pt[] {
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop() as [number, number];
    const [ax, ay] = points[a] as Pt;
    const [bx, by] = points[b] as Pt;
    const len = Math.hypot(bx - ax, by - ay);
    let worst = -1;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = points[i] as Pt;
      const d =
        len === 0
          ? Math.hypot(px - ax, py - ay)
          : Math.abs((by - ay) * px - (bx - ax) * py + bx * ay - by * ax) / len;
      if (d > worst) {
        worst = d;
        at = i;
      }
    }
    if (worst > tolerance) {
      keep[at] = 1;
      stack.push([a, at], [at, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

// The rings worth keeping. A town too small for the tolerance is its box.
function shape(rings: Pt[][], tolerance: number): Pt[][] {
  const kept = rings
    .filter((r) => ringArea(r) >= MIN_RING)
    .map((r) => simplify(r, tolerance))
    .filter((r) => r.length >= 4);
  if (kept.length) return kept;
  const all = rings.flat();
  const xs = all.map(([x]) => x);
  const ys = all.map(([, y]) => y);
  const [w, e, s, n] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  return [
    [
      [w, s],
      [e, s],
      [e, n],
      [w, n],
    ],
  ];
}

// Eight sides about a point, for a town the data has no limits for.
function around(lat: number, lng: number, radiusKm: number): Pt[][] {
  const r = radiusKm / 111.195;
  return [
    Array.from({ length: 8 }, (_, i): Pt => {
      const t = (i * Math.PI) / 4;
      return [lng + (r * Math.cos(t)) / Math.cos((lat * Math.PI) / 180), lat + r * Math.sin(t)];
    }),
  ];
}

// Rings as deltas in thousandths of a degree, x (longitude) then y; the
// closing point is left out.
function encode(rings: Pt[][]): string {
  return rings
    .map((ring) => {
      const nums: number[] = [];
      let px = 0;
      let py = 0;
      for (const [i, [x, y]] of ring.entries()) {
        const qx = Math.round(x * SCALE);
        const qy = Math.round(y * SCALE);
        const [x0, y0] = ring[0] as Pt;
        if (i && ((qx === px && qy === py) || (i === ring.length - 1 && x === x0 && y === y0))) continue;
        nums.push(qx - px, qy - py);
        px = qx;
        py = qy;
      }
      return nums.join(" ");
    })
    .join("/");
}

// Names no rule gets right, by state: the everyday name of a town known by
// another, or null for one that is not a town.
const KNOWN: Record<string, string | null> = {
  "AB:Grand Prairie": "Grande Prairie",
  "AK:Utqiag?vik": "Utqiaġvik",
  "CA:El Paso de Robles": "Paso Robles",
  "CA:San Buenaventura": "Ventura",
  // A few houses with wide limits, no population, and a misleading name.
  "FL:New York": null,
  "GA:Echols County": "Statenville",
  "GA:Webster County": "Preston",
  "HI:Urban Honolulu": "Honolulu",
  "ID:Boise City": "Boise",
  "KY:Lexington-Fayette": "Lexington",
  "MT:Butte-Silver Bow": "Butte",
  "NJ:Cherry Hill Mall": "Cherry Hill",
  "NY:Tonawanda Town": "Tonawanda",
  "TN:Nashville-Davidson": "Nashville",
  "TX:Town of Pecos": "Pecos",
};

// The name on a road sign, from the Census Bureau's legal one.
function commonName(code: string, raw: string): string | null {
  let n = raw.replace(/ \(balance\)$/i, "");
  n = n.replace(/ (metropolitan|metro|unified|consolidated) government$/, "");
  if (n !== raw) n = n.replace(/ city$/, "");
  n = n.replace(/^([^/,-]+)[/-][^/]* County$/, "$1");
  n = n.replace(/, (Moore County|Village of Islands)$/, "");
  n = n.replace(/ \([^)]*\)$/, "");
  if (code === "MA") n = n.replace(/ Town$/, "");
  const known = KNOWN[`${code}:${n}`];
  return known === undefined ? n : known;
}

const [nbd, neFile] = process.argv.slice(2);
if (!nbd || !neFile) throw new Error("usage: build-places.ts <nbd dir> <ne populated places>");

// Campuses and base housing the Census Bureau counts as places are not towns.
const NOT_A_TOWN =
  / (University|College)$|University (at|of)\b|University-|College of|^Penn State|AFB$|Housing$/;

// The Census Bureau has no places in these two; the towns and their middles
// are the USGS Geographic Names Information System's.
const ISLAND_TOWNS: Array<[string, string, number, number]> = [
  ["MP", "Chalan Kanoa", 15.14556, 145.69917],
  ["MP", "Garapan", 15.20694, 145.715],
  ["MP", "San Jose", 14.96944, 145.62278],
  ["MP", "Songsong", 14.13972, 145.14111],
  ["VI", "Charlotte Amalie", 18.3419, -64.9307],
  ["VI", "Christiansted", 17.74664, -64.7032],
  ["VI", "Cruz Bay", 18.33134, -64.79375],
  ["VI", "Frederiksted", 17.71247, -64.88154],
];
for (const [code, name, lat, lng] of ISLAND_TOWNS)
  add(code, { name, population: MIN_POPULATION, rings: around(lat, lng, 1) });

const states: string[] = [];
let uncounted = 0;
for (const state of readdirSync(nbd, { withFileTypes: true })) {
  if (!state.isDirectory()) continue;
  for (const rings of readRings(join(nbd, state.name, "GU_StateOrTerritory.shp")))
    states.push(encode(shape(rings, STATE_TOLERANCE)));
  let found = 0;
  let code = "";
  for (const layer of ["GU_IncorporatedPlace", "GU_UnincorporatedPlace"]) {
    const rows = readDbf(join(nbd, state.name, `${layer}.dbf`));
    const shapes = readRings(join(nbd, state.name, `${layer}.shp`));
    if (rows.length !== shapes.length) throw new Error(`${state.name} ${layer}: records do not line up`);
    for (const [i, row] of rows.entries()) {
      code = CODES[row.STATE_NAME ?? ""] ?? "";
      if (!code) throw new Error(`no code for ${row.STATE_NAME}`);
      const counted = /^\d+$/.test(row.POPULATION ?? "");
      if (counted ? Number(row.POPULATION) < MIN_POPULATION : Number(row.AREASQKM) < MIN_UNCOUNTED_KM2)
        continue;
      if (layer === "GU_UnincorporatedPlace" && NOT_A_TOWN.test(row.PLACE_NAME ?? "")) continue;
      const name = commonName(code, row.PLACE_NAME ?? "");
      if (name === null) continue;
      found++;
      if (!counted) uncounted++;
      add(code, {
        name,
        population: counted ? Number(row.POPULATION) : MIN_POPULATION,
        rings: shape(shapes[i] as Pt[][], TOLERANCE),
      });
    }
  }
  if (!found) console.warn(`${state.name}: no places`);
}

const ne = JSON.parse(readFileSync(neFile, "utf8")) as {
  features: Array<{ properties: Record<string, string | number> }>;
};
for (const { properties: p } of ne.features) {
  if (p.adm0_a3 !== "CAN" && p.adm0_a3 !== "MEX") continue;
  const population = Number(p.pop_min);
  const lat = Number(p.latitude);
  const lng = Number(p.longitude);
  const code = jurisdictionAt(lat, lng);
  if (!code || population < MIN_POPULATION) continue;
  const name = KNOWN[`${code}:${p.name}`] ?? String(p.name);
  // No limits here: a circle at 2,500 people to a square km.
  const radiusKm = Math.max(1, Math.sqrt(population / 2500 / Math.PI));
  add(code, { name, population, rings: around(lat, lng, radiusKm) });
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const lines = [...out]
  .sort(([a], [b]) => byText(a, b))
  .map(([code, places]) => {
    const list = places
      .sort((a, b) => byText(a.name, b.name) || b.population - a.population)
      .map((p) => {
        if (/[,;:?\uFFFD]/.test(p.name)) throw new Error(`bad character in ${p.name}, ${code}`);
        return `${p.name},${Math.round(p.population / 100)},${encode(p.rings)}`;
      });
    return `${code}:${list.join(";")}`;
  });
writeFileSync(
  new URL("../src/geocoding/places.data.ts", import.meta.url),
  "// Generated by scripts/build-places.ts from the Census Bureau's places and state lines (2025\n" +
    "// TIGER/Line) as the U.S. Geological Survey publishes them, and Natural Earth (public domain).\n" +
    "// Do not edit. A shape is rings parted by /, each ring's points as deltas in thousandths of a\n" +
    "// degree, longitude then latitude. PLACES has one line per state or province: code:place;place,\n" +
    "// each place its name, population in hundreds and shape. US_AREAS has one shape per US state.\n" +
    `export const PLACES = ${JSON.stringify(lines.join("\n"))};\n` +
    `export const US_AREAS = ${JSON.stringify(states.join("\n"))};\n`,
);
const total = [...out.values()].reduce((n, l) => n + l.length, 0);
console.log(`${total} places in ${lines.length} states and provinces, ${uncounted} without a population`);
