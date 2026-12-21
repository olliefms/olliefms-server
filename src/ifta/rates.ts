import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { IFTA_FUEL_TYPES, type IftaFuelType, iftaRate } from "../db/schema/index.js";
import { isIftaMember } from "./jurisdictions.js";
import { parseQuarter } from "./store.js";

// The instance's IFTA tax rates (decision IF10): public figures, the same for
// every tenant, so one table with no tenant. Loaded from a CSV by
// `olliefms ifta rates import`:
//
//   quarter,jurisdiction,fuel_type,rate,surcharge
//   2026-Q4,KY,diesel,0.2460,0.1050
//
// rate and surcharge are US dollars per US gallon (the IFTA rate matrix's US
// column); surcharge may be empty. A row for a quarter, jurisdiction and fuel
// type that exists is replaced.

export type RateRow = {
  quarter: string;
  jurisdiction: string;
  fuelType: IftaFuelType;
  rate: number;
  surcharge: number;
};

export class RatesCsvError extends Error {}

const MONEY = /^\d{1,4}(\.\d{1,4})?$/;

// Splits one CSV line; quoted fields may hold commas.
function cells(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out.map((c) => c.trim());
}

export function parseRatesCsv(text: string): RateRow[] {
  const lines = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((l, i) => ({ l: l.trim(), n: i + 1 }))
    .filter((x) => x.l && !x.l.startsWith("#"));
  const head = lines.shift();
  if (!head) throw new RatesCsvError("the file is empty");
  const cols = cells(head.l).map((c) => c.toLowerCase());
  const at = (name: string) => cols.indexOf(name);
  for (const need of ["quarter", "jurisdiction", "fuel_type", "rate"])
    if (at(need) < 0) throw new RatesCsvError(`the header has no ${need} column`);
  const seen = new Set<string>();
  return lines.map(({ l, n }) => {
    const c = cells(l);
    const get = (name: string) => (at(name) < 0 ? "" : (c[at(name)] ?? ""));
    const bad = (what: string) => new RatesCsvError(`line ${n}: ${what}`);
    const quarter = get("quarter").toUpperCase();
    if (!parseQuarter(quarter)) throw bad(`quarter "${get("quarter")}" is not YYYY-Qn`);
    const jurisdiction = get("jurisdiction").toUpperCase();
    if (!isIftaMember(jurisdiction))
      throw bad(`${jurisdiction || "(empty)"} is not an IFTA member jurisdiction`);
    const fuelType = get("fuel_type").toLowerCase();
    if (!(IFTA_FUEL_TYPES as readonly string[]).includes(fuelType))
      throw bad(`fuel_type "${get("fuel_type")}" is not diesel or gasoline`);
    const rate = get("rate");
    if (!MONEY.test(rate)) throw bad(`rate "${rate}" is not dollars per gallon, up to 4 decimals`);
    const surcharge = get("surcharge") || "0";
    if (!MONEY.test(surcharge))
      throw bad(`surcharge "${surcharge}" is not dollars per gallon, up to 4 decimals`);
    const key = `${quarter}:${jurisdiction}:${fuelType}`;
    if (seen.has(key)) throw bad(`${quarter} ${jurisdiction} ${fuelType} appears twice`);
    seen.add(key);
    return {
      quarter,
      jurisdiction,
      fuelType: fuelType as IftaFuelType,
      rate: Number(rate),
      surcharge: Number(surcharge),
    };
  });
}

// Writes rows; returns how many were new and how many replaced.
export async function importRates(tx: Tx, rows: RateRow[]) {
  let added = 0;
  let replaced = 0;
  for (const r of rows) {
    const [row] = await tx
      .insert(iftaRate)
      .values({
        quarter: r.quarter,
        jurisdiction: r.jurisdiction,
        fuelType: r.fuelType,
        rate: r.rate.toFixed(4),
        surcharge: r.surcharge.toFixed(4),
      })
      .onConflictDoUpdate({
        target: [iftaRate.quarter, iftaRate.jurisdiction, iftaRate.fuelType],
        set: { rate: r.rate.toFixed(4), surcharge: r.surcharge.toFixed(4), updatedAt: new Date() },
      })
      .returning({ inserted: sql<boolean>`(xmax = 0)` });
    if (row?.inserted) added++;
    else replaced++;
  }
  return { added, replaced, quarters: [...new Set(rows.map((r) => r.quarter))].sort() };
}

export async function listRates(db: Pick<Db, "select">, quarter: string, jurisdictions?: string[]) {
  const rows = await db
    .select()
    .from(iftaRate)
    .where(
      and(
        eq(iftaRate.quarter, quarter),
        jurisdictions ? inArray(iftaRate.jurisdiction, jurisdictions) : undefined,
      ),
    )
    .orderBy(asc(iftaRate.jurisdiction), asc(iftaRate.fuelType));
  return rows.map((r) => ({
    quarter: r.quarter,
    jurisdiction: r.jurisdiction,
    fuelType: r.fuelType as IftaFuelType,
    rate: Number(r.rate),
    surcharge: Number(r.surcharge),
    updatedAt: r.updatedAt,
  }));
}
