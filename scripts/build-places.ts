// Builds src/geocoding/places.data.ts, the towns the tracking page names
// ("Near Jackson, TN"), from public domain data:
//
// - United States and territories: the USGS National Boundary Dataset, which
//   carries the Census Bureau's places (2025 TIGER/Line) with their 2020
//   census population and area. One zip per state:
//     mkdir nbd && cd nbd
//     curl -s "https://prd-tnm.s3.amazonaws.com/?prefix=StagedProducts/GovtUnit/Shape/&max-keys=1000" |
//       grep -o 'StagedProducts/GovtUnit/Shape/[^<]*\.zip' |
//       sed 's|^|https://prd-tnm.s3.amazonaws.com/|' | xargs -P6 -n1 curl -sfO
//     for z in *.zip; do unzip -qjo "$z" 'Shape/GU_*corporatedPlace.*' -d "${z%.zip}"; done
// - where a town's middle is: the USGS Geographic Names Information System,
//     https://prd-tnm.s3.amazonaws.com/StagedProducts/GeographicNames/Topical/PopulatedPlaces_National_Text.zip
//   (a city limit's centre can lie in a bay or a field)
// - Canada and Mexico: Natural Earth's 1:10m populated places,
//     https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_populated_places_simple.geojson
//
//   npx tsx scripts/build-places.ts nbd PopulatedPlaces_National.txt ne_10m_populated_places_simple.geojson

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jurisdictionAt } from "../src/ifta/jurisdictions.js";

const MIN_POPULATION = 1000;
// A place made since the 2020 census has no population in the data. One this
// large is a town people know; a smaller one is left out.
const MIN_UNCOUNTED_KM2 = 10;
const MAX_RADIUS_KM = 25;
// A city limit that takes in a county or a bay says little about the town:
// its radius is no more than this many people to a square km would fill.
const MIN_DENSITY = 100;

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

type Place = { name: string; lat: number; lng: number; radiusKm: number; population: number };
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

// The middle of each polygon in a .shp, in record order: the area centroid,
// holes taken off by their winding.
function readCentroids(path: string): Array<{ lat: number; lng: number }> {
  const b = readFileSync(path);
  const centroids: Array<{ lat: number; lng: number }> = [];
  for (let o = 100; o < b.length; ) {
    const length = b.readInt32BE(o + 4) * 2;
    const r = o + 8;
    o = r + length;
    if (b.readInt32LE(r) === 0) {
      centroids.push({ lat: Number.NaN, lng: Number.NaN });
      continue;
    }
    const parts = b.readInt32LE(r + 36);
    const points = b.readInt32LE(r + 40);
    const at = r + 44 + 4 * parts;
    const x0 = b.readDoubleLE(r + 4);
    const y0 = b.readDoubleLE(r + 12);
    let area = 0;
    let cx = 0;
    let cy = 0;
    for (let k = 0; k < parts; k++) {
      const from = b.readInt32LE(r + 44 + 4 * k);
      const to = k + 1 < parts ? b.readInt32LE(r + 44 + 4 * (k + 1)) : points;
      for (let i = from; i + 1 < to; i++) {
        const ax = b.readDoubleLE(at + 16 * i) - x0;
        const ay = b.readDoubleLE(at + 16 * i + 8) - y0;
        const bx = b.readDoubleLE(at + 16 * i + 16) - x0;
        const by = b.readDoubleLE(at + 16 * i + 24) - y0;
        const cross = ax * by - bx * ay;
        area += cross;
        cx += (ax + bx) * cross;
        cy += (ay + by) * cross;
      }
    }
    centroids.push({ lng: x0 + cx / (3 * area), lat: y0 + cy / (3 * area) });
  }
  return centroids;
}

// The name on a road sign, from the Census Bureau's legal one.
function commonName(raw: string): string {
  let n = raw.replace(/ \(balance\)$/i, "");
  n = n.replace(/ (metropolitan|metro|unified|consolidated) government$/, "");
  if (n !== raw) n = n.replace(/ city$/, "");
  n = n.replace(/^([^/,-]+)[/-][^/]* County$/, "$1");
  n = n.replace(/, (Moore County|Village of Islands)$/, "");
  n = n.replace(/ \([^)]*\)$/, "");
  const known: Record<string, string> = {
    "Butte-Silver Bow": "Butte",
    "Nashville-Davidson": "Nashville",
    "Urban Honolulu": "Honolulu",
    "Town of Pecos": "Pecos",
    "San Buenaventura": "Ventura",
    "El Paso de Robles": "Paso Robles",
    "Utqia?vik": "Utqiaġvik",
  };
  return known[n] ?? n;
}

const key = (name: string) =>
  name
    .normalize("NFD")
    .replace(/[^A-Za-z ]/g, "")
    .toLowerCase()
    .replace(/^saint /, "st ");

function km(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const x = (aLng - bLng) * Math.cos(((aLat + bLat) / 2) * (Math.PI / 180));
  return Math.hypot(x, aLat - bLat) * 111.195;
}

const [nbd, gnisFile, neFile] = process.argv.slice(2);
if (!nbd || !gnisFile || !neFile)
  throw new Error("usage: build-places.ts <nbd dir> <PopulatedPlaces_National.txt> <ne populated places>");

const middles = new Map<string, Array<{ lat: number; lng: number }>>();
const [head, ...gnis] = readFileSync(gnisFile, "utf8")
  .replace(/^\uFEFF/, "")
  .trimEnd()
  .split(/\r?\n/);
const column = (name: string) => (head ?? "").split("|").indexOf(name);
const [cName, cState, cLat, cLng] = [
  column("feature_name"),
  column("state_name"),
  column("prim_lat_dec"),
  column("prim_long_dec"),
];
for (const line of gnis) {
  const f = line.split("|");
  const lat = Number(f[cLat]);
  const lng = Number(f[cLng]);
  if (!lat || !lng) continue;
  const k = `${f[cState]}|${key(f[cName] ?? "")}`;
  middles.set(k, [...(middles.get(k) ?? []), { lat, lng }]);
}

// Campuses and base housing the Census Bureau counts as places are not towns.
const NOT_A_TOWN =
  /University$|University (at|of)\b|University-|College$|College of|^Penn State|AFB$|Housing$/;

let matched = 0;
let total = 0;
for (const state of readdirSync(nbd, { withFileTypes: true })) {
  if (!state.isDirectory()) continue;
  for (const layer of ["GU_IncorporatedPlace", "GU_UnincorporatedPlace"]) {
    const rows = readDbf(join(nbd, state.name, `${layer}.dbf`));
    const centres = readCentroids(join(nbd, state.name, `${layer}.shp`));
    if (rows.length !== centres.length) throw new Error(`${state.name} ${layer}: records do not line up`);
    for (const [i, row] of rows.entries()) {
      const code = CODES[row.STATE_NAME ?? ""];
      if (!code) throw new Error(`no code for ${row.STATE_NAME}`);
      const area = Number(row.AREASQKM);
      const counted = /^\d+$/.test(row.POPULATION ?? "");
      const population = counted ? Number(row.POPULATION) : area >= MIN_UNCOUNTED_KM2 ? MIN_POPULATION : 0;
      if (population < MIN_POPULATION) continue;
      if (layer === "GU_UnincorporatedPlace" && NOT_A_TOWN.test(row.PLACE_NAME ?? "")) continue;
      let name = commonName(row.PLACE_NAME ?? "");
      if (code === "MA") name = name.replace(/ Town$/, "");
      const whole = Math.sqrt(area / Math.PI);
      const c = centres[i] as { lat: number; lng: number };
      const reach = Math.max(5, 2 * whole);
      const middle = (middles.get(`${row.STATE_NAME}|${key(name)}`) ?? [])
        .map((m) => ({ ...m, d: km(c.lat, c.lng, m.lat, m.lng) }))
        .filter((m) => m.d <= reach)
        .sort((a, b) => a.d - b.d)[0];
      const at = middle ?? c;
      if (!Number.isFinite(at.lat) || !Number.isFinite(at.lng))
        throw new Error(`no point for ${name}, ${code}`);
      total++;
      if (middle) matched++;
      const dense = counted ? Math.sqrt(population / MIN_DENSITY / Math.PI) : whole;
      add(code, {
        name,
        lat: at.lat,
        lng: at.lng,
        radiusKm: Math.min(whole, dense, MAX_RADIUS_KM),
        population,
      });
    }
  }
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
  // No area here: a town of a thousand people to a square km.
  const radiusKm = Math.min(Math.sqrt(population / 1000 / Math.PI), MAX_RADIUS_KM);
  add(code, { name: String(p.name), lat, lng, radiusKm, population });
}

const lines = [...out]
  .sort(([a], [b]) => (a < b ? -1 : 1))
  .map(([code, places]) => {
    const list = places
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : b.population - a.population))
      .map((p) => {
        if (/[,;:]/.test(p.name)) throw new Error(`separator in ${p.name}`);
        const n = [p.lat * 100, p.lng * 100, p.radiusKm * 10, p.population / 100].map(Math.round);
        return `${p.name},${n.join(",")}`;
      });
    return `${code}:${list.join(";")}`;
  });
writeFileSync(
  new URL("../src/geocoding/places.data.ts", import.meta.url),
  "// Generated by scripts/build-places.ts from the Census Bureau's places (2025 TIGER/Line) as the U.S.\n" +
    "// Geological Survey publishes them, its Geographic Names Information System, and Natural Earth (all\n" +
    "// public domain). Do not edit.\n" +
    "// One line per state or province: code:place;place, each place its name, latitude and longitude in\n" +
    "// hundredths of a degree, radius in tenths of a km and population in hundreds.\n" +
    `export const PLACES = ${JSON.stringify(lines.join("\n"))};\n`,
);
console.log(`${total} US places (${matched} with a GNIS middle), ${lines.length} states and provinces`);
