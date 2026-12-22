// Reads the shapefiles of the USGS National Boundary Dataset, for
// build-places.ts and build-jurisdictions.ts.

import { readFileSync } from "node:fs";

export type Pt = [number, number];

// Postal codes of the names the USGS files give states and territories.
export const CODES: Record<string, string> = Object.fromEntries(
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

// The dBase table of a shapefile, as text (Windows-1252, as USGS writes it).
export function readDbf(path: string): Array<Record<string, string>> {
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
export function readRings(path: string): Pt[][][] {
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
