import { isDeepStrictEqual } from "node:util";
import { and, asc, between, desc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { lockForTenant, lockForTenantShared } from "../db/locks.js";
import {
  expense,
  IFTA_FUEL_TYPES,
  type IftaFuelType,
  iftaGpsDay,
  iftaGpsMiles,
  iftaRate,
  iftaReturn,
  iftaTripSheet,
  iftaTripSheetLine,
  truck,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { iftaState } from "../http/problems.js";
import { IFTA_KEEP_MONTHS, iftaKeepFrom } from "../positions/store.js";
import { isIftaMember, knownJurisdiction } from "./jurisdictions.js";
import { recomputing } from "./pending.js";
import {
  badInput,
  daysFrom,
  distanceFor,
  findProfile,
  IFTA_DISTANCE_LOCK,
  type JurisdictionMiles,
  notOnSheet,
  type Quarter,
  quarterDays,
  quarterDue,
  quarterName,
} from "./store.js";

// The quarterly return (decisions IF8-IF13, docs/STATE_MACHINES.md section
// 45). The live draft is worked out on every read from GPS days, trip sheets,
// fuel expenses and the instance's rate table; filing freezes a copy
// (ifta_return), and an amendment is the next version. Only a filing's
// confirmation, amount paid and notes can be corrected afterwards.
//
// The computation follows the IFTA return:
// - Fleet MPG per fuel type: all miles of the trucks that burn it (members
//   and non-members, exempt miles too) over all their gallons, to 2 places.
// - Per member jurisdiction: taxable gallons = taxable miles / MPG; tax-paid
//   gallons = gallons bought there; net = taxable - tax-paid; tax = net x
//   rate (negative: a credit); surcharge = taxable gallons x surcharge, never
//   credited. Miles and gallons are whole numbers, money to the cent.
// - Fuel counts from expenses in category fuel, diesel or gasoline, not
//   rejected or voided, on a truck reported here (ifta_coverage own), on a
//   day in the quarter; litres become US gallons.
// - A truck burns gasoline when every fuel it bought in the quarter was
//   gasoline, else diesel.

export const IFTA_RETURN_KIND = "ifta_return" as const;
// Serialises a tenant's filings, so versions stay in order.
export const IFTA_RETURN_LOCK = 0x6f6c6c6972;
const LITRES_PER_GALLON = 3.785411784;
const DAY_MS = 86_400_000;

export type Warning = {
  code:
    | "missing_rate"
    | "fuel_without_jurisdiction"
    | "fuel_unknown_jurisdiction"
    | "fuel_without_quantity"
    | "fuel_without_truck"
    | "fuel_without_type"
    | "mixed_fuel"
    | "fuel_where_truck_was_not"
    | "fuel_without_miles"
    | "miles_without_fuel"
    | "estimated_miles"
    | "jumps"
    | "not_qualified";
  message: string;
  truckId?: string;
  expenseId?: string;
  jurisdiction?: string;
  fuelType?: IftaFuelType;
};

export type ReturnLine = {
  jurisdiction: string;
  fuelType: IftaFuelType;
  member: boolean;
  totalMiles: number;
  taxableMiles: number;
  estimatedMiles: number;
  taxableGallons: number;
  taxPaidGallons: number;
  netTaxableGallons: number;
  rate: number | null;
  surchargeRate: number | null;
  tax: number;
  surcharge: number;
  due: number;
};

export type FuelSummary = {
  fuelType: IftaFuelType;
  trucks: number;
  totalMiles: number;
  taxableMiles: number;
  gallons: number;
  mpg: number | null;
};

export type ReturnFigures = {
  quarter: string;
  from: string;
  to: string;
  dueOn: string;
  baseJurisdiction: string | null;
  trucks: Array<{ truckId: string; unitNumber: string }>;
  fuel: FuelSummary[];
  lines: ReturnLine[];
  totalMiles: number;
  taxableMiles: number;
  gallons: number;
  tax: number;
  surcharge: number;
  totalDue: number;
  warnings: Warning[];
};

const cents = (v: number) => Math.round(v * 100) / 100;
const gallonsOf = (quantity: string, unit: string | null) =>
  unit === "l" ? Number(quantity) / LITRES_PER_GALLON : Number(quantity);

type Purchase = {
  id: string;
  truckId: string | null;
  incurredOn: string;
  jurisdiction: string | null;
  fuelType: IftaFuelType;
  // False: the expense named no fuel type, and counts as diesel.
  typed: boolean;
  gallons: number | null;
};

// Fuel purchases in the range: on the trucks named, and with noTruck those
// naming no truck too (for warnings only). A fuel expense with no fuel type
// counts as diesel, with a warning.
async function purchases(
  tx: Pick<Tx, "select">,
  from: string,
  to: string,
  truckIds: string[],
  noTruck = false,
) {
  const rows = await tx
    .select({
      id: expense.id,
      truckId: expense.truckId,
      incurredOn: expense.incurredOn,
      jurisdiction: expense.jurisdiction,
      fuelType: expense.fuelType,
      quantity: expense.quantity,
      unit: expense.unit,
    })
    .from(expense)
    .where(
      and(
        eq(expense.category, "fuel"),
        or(isNull(expense.fuelType), inArray(expense.fuelType, [...IFTA_FUEL_TYPES])),
        inArray(expense.status, ["submitted", "approved"]),
        between(expense.incurredOn, from, to),
        or(
          truckIds.length ? inArray(expense.truckId, truckIds) : sql`false`,
          noTruck ? isNull(expense.truckId) : sql`false`,
        ),
      ),
    )
    .orderBy(asc(expense.incurredOn), asc(expense.id));
  return rows.map(
    (r): Purchase => ({
      id: r.id,
      truckId: r.truckId,
      incurredOn: r.incurredOn,
      jurisdiction: r.jurisdiction,
      fuelType: (r.fuelType ?? "diesel") as IftaFuelType,
      typed: r.fuelType !== null,
      gallons: r.quantity === null ? null : gallonsOf(r.quantity, r.unit),
    }),
  );
}

// Where each truck was, per day: the jurisdictions of its GPS days and of
// the trip sheets covering a day. For IF9.
async function wherePerDay(tx: Pick<Tx, "select">, truckIds: string[], from: string, to: string) {
  const out = new Map<string, Set<string>>();
  if (!truckIds.length) return out;
  const put = (truckId: string, day: string, j: string) => {
    const key = `${truckId}:${day}`;
    let s = out.get(key);
    if (!s) {
      s = new Set();
      out.set(key, s);
    }
    s.add(j);
  };
  const gps = await tx
    .select({ truckId: iftaGpsMiles.truckId, day: iftaGpsMiles.day, j: iftaGpsMiles.jurisdiction })
    .from(iftaGpsMiles)
    .where(and(inArray(iftaGpsMiles.truckId, truckIds), between(iftaGpsMiles.day, from, to)));
  for (const g of gps) put(g.truckId, g.day, g.j);
  const sheets = await tx
    .select({
      truckId: iftaTripSheet.truckId,
      startOn: iftaTripSheet.startOn,
      endOn: iftaTripSheet.endOn,
      j: iftaTripSheetLine.jurisdiction,
    })
    .from(iftaTripSheet)
    .innerJoin(iftaTripSheetLine, eq(iftaTripSheetLine.sheetId, iftaTripSheet.id))
    .where(
      and(
        inArray(iftaTripSheet.truckId, truckIds),
        isNull(iftaTripSheet.archivedAt),
        lte(iftaTripSheet.startOn, to),
        gte(iftaTripSheet.endOn, from),
      ),
    );
  for (const s of sheets) {
    for (const day of daysFrom(s.startOn < from ? from : s.startOn, s.endOn > to ? to : s.endOn))
      put(s.truckId, day, s.j);
  }
  return out;
}

const shift = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

type Inputs = {
  q: Quarter;
  from: string;
  to: string;
  truckIds: string[];
  miles: JurisdictionMiles[];
  fuel: Purchase[];
  rates: Map<string, { rate: number; surcharge: number }>;
  where: Map<string, Set<string>>;
  jumps: Map<string, number>;
  trucks: Map<string, { unitNumber: string; axles: number | null; registeredWeightLbs: number | null }>;
};

// The pure part: inputs to figures. One truck's inputs give that truck's own
// return (the carrier check, IF13).
export function compute(i: Inputs, baseJurisdiction: string | null): ReturnFigures {
  const warnings: Warning[] = [];
  const unit = (truckId: string) => i.trucks.get(truckId)?.unitNumber ?? truckId;

  // Which fuel each truck burns.
  const bought = new Map<string, Set<IftaFuelType>>();
  for (const p of i.fuel) {
    if (!p.truckId || !p.typed) continue;
    const s = bought.get(p.truckId) ?? new Set();
    s.add(p.fuelType);
    bought.set(p.truckId, s);
  }
  const fuelOf = (truckId: string): IftaFuelType => {
    const s = bought.get(truckId);
    return s && s.size === 1 && s.has("gasoline") ? "gasoline" : "diesel";
  };

  // Purchases: warnings, and gallons per fuel type and jurisdiction.
  const gallons = new Map<IftaFuelType, number>();
  const paid = new Map<string, number>(); // fuelType:jurisdiction
  for (const p of i.fuel) {
    const ref = { expenseId: p.id, fuelType: p.fuelType };
    if (!p.truckId) {
      warnings.push({ code: "fuel_without_truck", message: "A fuel purchase names no truck", ...ref });
      continue;
    }
    if (!p.typed)
      warnings.push({
        code: "fuel_without_type",
        message: `Fuel for ${unit(p.truckId)} on ${p.incurredOn} names no fuel type: counted as diesel`,
        truckId: p.truckId,
        ...ref,
      });
    if (p.fuelType !== fuelOf(p.truckId)) {
      // A truck's miles go under one fuel type; fuel of the other type
      // (gasoline for a reefer generator, a mistyped expense) has no miles
      // to set it against, so it neither counts toward MPG nor earns credit.
      warnings.push({
        code: "mixed_fuel",
        message: `${unit(p.truckId)} burns ${fuelOf(p.truckId)}, but fuel on ${p.incurredOn} was ${p.fuelType}: left out`,
        truckId: p.truckId,
        ...ref,
      });
      continue;
    }
    if (p.gallons === null) {
      warnings.push({
        code: "fuel_without_quantity",
        message: `Fuel for ${unit(p.truckId)} on ${p.incurredOn} has no quantity`,
        truckId: p.truckId,
        ...ref,
      });
      continue;
    }
    gallons.set(p.fuelType, (gallons.get(p.fuelType) ?? 0) + p.gallons);
    if (!p.jurisdiction) {
      warnings.push({
        code: "fuel_without_jurisdiction",
        message: `Fuel for ${unit(p.truckId)} on ${p.incurredOn} names no state or province: no tax-paid credit`,
        truckId: p.truckId,
        ...ref,
      });
      continue;
    }
    if (!knownJurisdiction(p.jurisdiction)) {
      warnings.push({
        code: "fuel_unknown_jurisdiction",
        message: `Fuel for ${unit(p.truckId)} on ${p.incurredOn} names ${p.jurisdiction}, not a known state or province`,
        truckId: p.truckId,
        jurisdiction: p.jurisdiction,
        ...ref,
      });
      continue;
    }
    const key = `${p.fuelType}:${p.jurisdiction}`;
    paid.set(key, (paid.get(key) ?? 0) + p.gallons);
    // IF9: was the truck there? The day before and after count too (a
    // purchase just past midnight, a day's first miles after the fuel stop).
    const near = [-1, 0, 1].map((n) => i.where.get(`${p.truckId}:${shift(p.incurredOn, n)}`));
    if (near.some((s) => s?.size) && !near.some((s) => s?.has(p.jurisdiction as string))) {
      warnings.push({
        code: "fuel_where_truck_was_not",
        message: `Fuel for ${unit(p.truckId)} on ${p.incurredOn} was bought in ${p.jurisdiction}, where the truck had no miles that day or the days either side`,
        truckId: p.truckId,
        jurisdiction: p.jurisdiction,
        ...ref,
      });
    }
  }

  // Miles per fuel type and jurisdiction.
  type Acc = { total: number; taxable: number; estimated: number };
  const byLine = new Map<string, Acc>();
  const totals = new Map<IftaFuelType, Acc & { trucks: Set<string> }>();
  const estimatedByTruck = new Map<string, number>();
  for (const m of i.miles) {
    const f = fuelOf(m.truckId);
    const key = `${f}:${m.jurisdiction}`;
    const a = byLine.get(key) ?? { total: 0, taxable: 0, estimated: 0 };
    a.total += m.miles;
    a.taxable += m.taxableMiles;
    a.estimated += m.estimatedMiles;
    byLine.set(key, a);
    const t = totals.get(f) ?? { total: 0, taxable: 0, estimated: 0, trucks: new Set<string>() };
    t.total += m.miles;
    if (m.member) t.taxable += m.taxableMiles;
    t.estimated += m.estimatedMiles;
    t.trucks.add(m.truckId);
    totals.set(f, t);
    estimatedByTruck.set(m.truckId, (estimatedByTruck.get(m.truckId) ?? 0) + m.estimatedMiles);
  }
  for (const [truckId, est] of estimatedByTruck) {
    if (est >= 1)
      warnings.push({
        code: "estimated_miles",
        message: `${unit(truckId)} has ${Math.round(est)} miles estimated across GPS gaps: check them, or enter a trip sheet`,
        truckId,
      });
  }
  for (const [truckId, n] of i.jumps) {
    warnings.push({
      code: "jumps",
      message: `${unit(truckId)}'s track jumped ${n} time${n === 1 ? "" : "s"} faster than a truck goes; those jumps count no miles: check them, or enter a trip sheet`,
      truckId,
    });
  }
  // The trucks this quarter is about: those with miles or fuel in it.
  const active = new Set([
    ...i.miles.map((m) => m.truckId),
    ...i.fuel.flatMap((p) => (p.truckId ? [p.truckId] : [])),
  ]);
  for (const truckId of active) {
    const t = i.trucks.get(truckId);
    if (
      t &&
      t.axles !== null &&
      t.axles <= 2 &&
      t.registeredWeightLbs !== null &&
      t.registeredWeightLbs <= 26_000
    )
      warnings.push({
        code: "not_qualified",
        message: `${unit(truckId)} has ${t.axles} axles and ${t.registeredWeightLbs} lb registered: not an IFTA qualified vehicle unless it runs in combination over 26,000 lb`,
        truckId,
      });
  }
  for (const [truckId] of bought) {
    if (!i.miles.some((m) => m.truckId === truckId))
      warnings.push({
        code: "fuel_without_miles",
        message: `${unit(truckId)} bought fuel but has no miles this quarter`,
        truckId,
      });
  }

  const fuel: FuelSummary[] = [];
  const mpg = new Map<IftaFuelType, number | null>();
  for (const f of IFTA_FUEL_TYPES) {
    const t = totals.get(f);
    const g = gallons.get(f) ?? 0;
    if (!t && !g) continue;
    const totalMiles = Math.round(t?.total ?? 0);
    const wholeGallons = Math.round(g);
    const m = wholeGallons > 0 && totalMiles > 0 ? Math.round((totalMiles / wholeGallons) * 100) / 100 : null;
    if (m === null && totalMiles > 0)
      warnings.push({
        code: "miles_without_fuel",
        message: `${totalMiles} ${f} miles but no ${f} gallons: no MPG, so no taxable gallons`,
        fuelType: f,
      });
    mpg.set(f, m);
    fuel.push({
      fuelType: f,
      trucks: t?.trucks.size ?? 0,
      totalMiles,
      taxableMiles: Math.round(t?.taxable ?? 0),
      gallons: wholeGallons,
      mpg: m,
    });
  }

  const keys = new Set([...byLine.keys(), ...paid.keys()]);
  const lines: ReturnLine[] = [];
  for (const key of keys) {
    const [f, jurisdiction] = key.split(":") as [IftaFuelType, string];
    const a = byLine.get(key) ?? { total: 0, taxable: 0, estimated: 0 };
    const member = isIftaMember(jurisdiction);
    const m = mpg.get(f) ?? null;
    const taxableMiles = member ? Math.round(a.taxable) : 0;
    const taxableGallons = member && m ? Math.round(taxableMiles / m) : 0;
    const taxPaidGallons = member ? Math.round(paid.get(key) ?? 0) : 0;
    const net = taxableGallons - taxPaidGallons;
    const r = member ? i.rates.get(`${jurisdiction}:${f}`) : undefined;
    if (member && !r && (taxableGallons || taxPaidGallons))
      warnings.push({
        code: "missing_rate",
        message: `No ${f} rate for ${jurisdiction} in ${quarterName(i.q)}: its tax is left out`,
        jurisdiction,
        fuelType: f,
      });
    const tax = r ? cents(net * r.rate) : 0;
    const surcharge = r ? cents(taxableGallons * r.surcharge) : 0;
    lines.push({
      jurisdiction,
      fuelType: f,
      member,
      totalMiles: Math.round(a.total),
      taxableMiles,
      estimatedMiles: Math.round(a.estimated),
      taxableGallons,
      taxPaidGallons,
      netTaxableGallons: net,
      rate: r?.rate ?? null,
      surchargeRate: r?.surcharge ?? null,
      tax,
      surcharge,
      due: cents(tax + surcharge),
    });
  }
  lines.sort((a, b) =>
    a.fuelType === b.fuelType ? (a.jurisdiction < b.jurisdiction ? -1 : 1) : a.fuelType < b.fuelType ? -1 : 1,
  );
  const sum = (k: "tax" | "surcharge") => cents(lines.reduce((s, l) => s + l[k], 0));
  return {
    quarter: quarterName(i.q),
    from: i.from,
    to: i.to,
    dueOn: quarterDue(i.q),
    baseJurisdiction,
    trucks: [...active].sort().map((truckId) => ({ truckId, unitNumber: unit(truckId) })),
    fuel,
    lines,
    totalMiles: fuel.reduce((s, f) => s + f.totalMiles, 0),
    taxableMiles: fuel.reduce((s, f) => s + f.taxableMiles, 0),
    gallons: fuel.reduce((s, f) => s + f.gallons, 0),
    tax: sum("tax"),
    surcharge: sum("surcharge"),
    totalDue: cents(sum("tax") + sum("surcharge")),
    warnings,
  };
}

export async function ratesFor(tx: Pick<Tx, "select">, quarter: string) {
  const rows = await tx.select().from(iftaRate).where(eq(iftaRate.quarter, quarter));
  return new Map(
    rows.map((r) => [
      `${r.jurisdiction}:${r.fuelType}`,
      { rate: Number(r.rate), surcharge: Number(r.surcharge) },
    ]),
  );
}

async function inputsFor(
  tx: Pick<Tx, "select">,
  q: Quarter,
  truckIds: string[],
  noTruck = false,
): Promise<Inputs> {
  const { from, to } = quarterDays(q);
  const trucks = truckIds.length
    ? await tx
        .select({
          id: truck.id,
          unitNumber: truck.unitNumber,
          axles: truck.axles,
          registeredWeightLbs: truck.registeredWeightLbs,
        })
        .from(truck)
        .where(inArray(truck.id, truckIds))
    : [];
  const jumpRows = truckIds.length
    ? await tx
        .select({ truckId: iftaGpsDay.truckId, n: sql<number>`sum(${iftaGpsDay.jumps})::int` })
        .from(iftaGpsDay)
        .where(
          and(
            inArray(iftaGpsDay.truckId, truckIds),
            between(iftaGpsDay.day, from, to),
            notOnSheet(iftaGpsDay),
          ),
        )
        .groupBy(iftaGpsDay.truckId)
    : [];
  return {
    q,
    from,
    to,
    truckIds,
    miles: truckIds.length ? await distanceFor(tx as Tx, from, to, truckIds) : [],
    fuel: await purchases(tx, from, to, truckIds, noTruck),
    rates: await ratesFor(tx, quarterName(q)),
    where: await wherePerDay(tx, truckIds, shift(from, -1), shift(to, 1)),
    jumps: new Map(jumpRows.filter((r) => r.n > 0).map((r) => [r.truckId, r.n])),
    trucks: new Map(trucks.map((t) => [t.id, t])),
  };
}

// One truck's part of inputs loaded for many.
function inputsOfTruck(i: Inputs, truckId: string): Inputs {
  const truckRow = i.trucks.get(truckId);
  const jumps = i.jumps.get(truckId);
  return {
    ...i,
    truckIds: [truckId],
    miles: i.miles.filter((m) => m.truckId === truckId),
    fuel: i.fuel.filter((p) => p.truckId === truckId),
    where: new Map([...i.where].filter(([k]) => k.startsWith(`${truckId}:`))),
    jumps: jumps ? new Map([[truckId, jumps]]) : new Map(),
    trucks: truckRow ? new Map([[truckId, truckRow]]) : new Map(),
  };
}

const trucksCovered = async (tx: Pick<Tx, "select">, coverage: "own" | "carrier") =>
  (await tx.select({ id: truck.id }).from(truck).where(eq(truck.iftaCoverage, coverage))).map((t) => t.id);

// The live draft of the fleet's return.
export async function draftReturn(tx: Tx, q: Quarter): Promise<ReturnFigures> {
  const profile = await findProfile(tx);
  const own = await trucksCovered(tx, "own");
  return compute(await inputsFor(tx, q, own, true), profile?.baseJurisdiction ?? null);
}

// ---- filing (IF12) ----

type StoredFiling = typeof iftaReturn.$inferSelect;
export type FilingRow = Omit<StoredFiling, "figures"> & { figures: ReturnFigures };

// Filings as read. Those made before 2026-12-22 froze their trucks as bare
// ids: they are shown with the trucks' unit numbers now, and the stored copy
// is left as it was. Every read of ifta_return.figures goes through here.
async function readFilings(tx: Pick<Tx, "select">, rows: StoredFiling[]): Promise<FilingRow[]> {
  type Frozen = Omit<ReturnFigures, "trucks"> & { trucks: Array<string | ReturnFigures["trucks"][number]> };
  const frozen = rows.map((r) => r.figures as Frozen);
  const ids = [...new Set(frozen.flatMap((f) => f.trucks.filter((t): t is string => typeof t === "string")))];
  const units = new Map(
    ids.length
      ? (
          await tx
            .select({ id: truck.id, unitNumber: truck.unitNumber })
            .from(truck)
            .where(inArray(truck.id, ids))
        ).map((t) => [t.id, t.unitNumber])
      : [],
  );
  return rows.map((r) => {
    const f = r.figures as Frozen;
    const trucks = f.trucks.map((t) =>
      typeof t === "string" ? { truckId: t, unitNumber: units.get(t) ?? t } : t,
    );
    return { ...r, figures: { ...f, trucks } };
  });
}

export async function filings(tx: Pick<Tx, "select">, quarter: string): Promise<FilingRow[]> {
  const rows = await tx
    .select()
    .from(iftaReturn)
    .where(eq(iftaReturn.quarter, quarter))
    .orderBy(desc(iftaReturn.version));
  return readFilings(tx, rows);
}

export type Change = {
  jurisdiction: string;
  fuelType: IftaFuelType;
  totalMiles: number;
  taxableMiles: number;
  taxPaidGallons: number;
  due: number;
};

// What moved since a filing: per line, the live figure less the filed one.
export function changesSince(
  filed: ReturnFigures,
  live: ReturnFigures,
): { lines: Change[]; totalDue: number } {
  const key = (l: ReturnLine) => `${l.fuelType}:${l.jurisdiction}`;
  const was = new Map(filed.lines.map((l) => [key(l), l]));
  const now = new Map(live.lines.map((l) => [key(l), l]));
  const lines: Change[] = [];
  for (const k of new Set([...was.keys(), ...now.keys()])) {
    const a = was.get(k);
    const b = now.get(k);
    const d = {
      totalMiles: (b?.totalMiles ?? 0) - (a?.totalMiles ?? 0),
      taxableMiles: (b?.taxableMiles ?? 0) - (a?.taxableMiles ?? 0),
      taxPaidGallons: (b?.taxPaidGallons ?? 0) - (a?.taxPaidGallons ?? 0),
      due: cents((b?.due ?? 0) - (a?.due ?? 0)),
    };
    if (d.totalMiles || d.taxableMiles || d.taxPaidGallons || d.due) {
      const [fuelType, jurisdiction] = k.split(":") as [IftaFuelType, string];
      lines.push({ jurisdiction, fuelType, ...d });
    }
  }
  lines.sort((x, y) => (`${x.fuelType}:${x.jurisdiction}` < `${y.fuelType}:${y.jurisdiction}` ? -1 : 1));
  return { lines, totalDue: cents(live.totalDue - filed.totalDue) };
}

export type FilingInput = {
  filedOn: string;
  confirmation?: string | null | undefined;
  amountPaid?: number | null | undefined;
  notes?: string | null | undefined;
};

const dollars = (v: number | null | undefined) =>
  v === undefined || v === null ? null : v.toFixed(2).replace(/^-0\.00$/, "0.00");

const addYears = (day: string, n: number) => `${Number(day.slice(0, 4)) + n}${day.slice(4)}`;

// What makes two filings the same: the figures as stored, less the warnings,
// whose words change with a release, and the trucks' unit numbers.
const filedPart = ({ warnings: _, trucks, ...figures }: ReturnFigures) =>
  JSON.parse(JSON.stringify({ ...figures, trucks: trucks.map((t) => t.truckId) }));

// Files the live draft for a quarter: the next version, frozen.
export async function fileReturn(tx: Tx, actor: SignedIn, q: Quarter, input: FilingInput, now = new Date()) {
  const quarter = quarterName(q);
  const { to } = quarterDays(q);
  if (input.filedOn <= to) throw badInput("filedOn", "a return is filed after its quarter ends");
  if (input.filedOn > now.toISOString().slice(0, 10)) throw badInput("filedOn", "must not be in the future");
  if (to < iftaKeepFrom(now).toISOString().slice(0, 10))
    throw badInput("quarter", `older than the ${IFTA_KEEP_MONTHS}-month IFTA record period`);
  const profile = await findProfile(tx);
  if (!profile) throw iftaState("IFTA is not set up: put the profile first");
  // One filing at a time per tenant: versions stay in order. The shared
  // distance lock keeps the ifta.distance job from rewriting days while the
  // figures are read, so a filing never freezes half a rewrite.
  await lockForTenant(tx, IFTA_RETURN_LOCK);
  await lockForTenantShared(tx, IFTA_DISTANCE_LOCK);
  if (await recomputing(tx, q))
    throw iftaState(
      `The miles of ${quarter} are being worked out again: look at the return once that is done`,
    );
  const [latest] = await filings(tx, quarter);
  const figures = await draftReturn(tx, q);
  const missing = figures.warnings.filter((w) => w.code === "missing_rate");
  if (missing.length)
    throw iftaState(
      `No rate held for ${missing.map((w) => `${w.jurisdiction} ${w.fuelType}`).join(", ")} in ${quarter}: ` +
        "the operator loads rates with olliefms ifta rates import",
    );
  if (
    latest &&
    latest.filedOn === input.filedOn &&
    isDeepStrictEqual(filedPart(latest.figures), filedPart(figures))
  )
    throw iftaState(
      `Version ${latest.version} already records this filing: change that version to correct its confirmation, amount paid or notes`,
    );
  const due = quarterDue(q);
  const later = input.filedOn > due ? input.filedOn : due;
  const [row] = await tx
    .insert(iftaReturn)
    .values({
      quarter,
      version: (latest?.version ?? 0) + 1,
      filedOn: input.filedOn,
      confirmation: input.confirmation ?? null,
      amountPaid: dollars(input.amountPaid),
      notes: input.notes ?? null,
      figures,
      keepUntil: addYears(later, 4),
      filedBy: actor.principalId,
    })
    .returning();
  const [filed] = (await readFilings(tx, [row as StoredFiling])) as [FilingRow];
  await writeEvent(tx, {
    type: `${IFTA_RETURN_KIND}.filed`,
    entityKind: IFTA_RETURN_KIND,
    entityId: filed.id,
    actor,
    payload: { quarter, version: filed.version, amendment: filed.version > 1, filedOn: filed.filedOn },
  });
  return filed;
}

export type FilingPatch = Omit<FilingInput, "filedOn">;

// Corrects what was noted about a filing: a mistyped confirmation, a payment
// made later. What was filed, and when, never changes: a different return is
// the next version.
export async function updateFiling(
  tx: Tx,
  actor: SignedIn,
  q: Quarter,
  version: number,
  patch: FilingPatch,
): Promise<FilingRow | undefined> {
  const [found] = await tx
    .select()
    .from(iftaReturn)
    .where(and(eq(iftaReturn.quarter, quarterName(q)), eq(iftaReturn.version, version)))
    .for("update");
  if (!found) return undefined;
  const [before] = (await readFilings(tx, [found])) as [FilingRow];
  const next = {
    confirmation: patch.confirmation === undefined ? before.confirmation : patch.confirmation,
    amountPaid: patch.amountPaid === undefined ? before.amountPaid : dollars(patch.amountPaid),
    notes: patch.notes === undefined ? before.notes : patch.notes,
  };
  const changed = (["confirmation", "amountPaid", "notes"] as const).filter((k) => before[k] !== next[k]);
  if (!changed.length) return before;
  const [row] = await tx.update(iftaReturn).set(next).where(eq(iftaReturn.id, before.id)).returning();
  const after: FilingRow = { ...(row as StoredFiling), figures: before.figures };
  await writeEvent(tx, {
    type: `${IFTA_RETURN_KIND}.updated`,
    entityKind: IFTA_RETURN_KIND,
    entityId: after.id,
    actor,
    payload: {
      quarter: after.quarter,
      version: after.version,
      ...changePayload(IFTA_RETURN_KIND, before, after, changed),
    },
  });
  return after;
}

// ---- the carrier check (IF13) ----

export type CarrierCheck = {
  truckId: string;
  unitNumber: string;
  figures: ReturnFigures;
  // What the truck's own miles and fuel say the tax is.
  expected: number;
  // What the carrier charged: fuel_tax expenses on the truck in the quarter.
  charged: number;
  // charged - expected: positive, the carrier charged more.
  difference: number;
  charges: Array<{ id: string; incurredOn: string; amount: number; vendor: string | null }>;
};

export async function carrierCheck(tx: Tx, q: Quarter): Promise<CarrierCheck[]> {
  const { from, to } = quarterDays(q);
  const trucks = await trucksCovered(tx, "carrier");
  if (!trucks.length) return [];
  const all = await inputsFor(tx, q, trucks);
  const charges = await tx
    .select({
      id: expense.id,
      truckId: expense.truckId,
      incurredOn: expense.incurredOn,
      amount: sql<string>`coalesce(${expense.approvedAmount}, ${expense.amount})`,
      vendor: expense.vendor,
    })
    .from(expense)
    .where(
      and(
        eq(expense.category, "fuel_tax"),
        inArray(expense.truckId, trucks),
        inArray(expense.status, ["submitted", "approved"]),
        between(expense.incurredOn, from, to),
      ),
    )
    .orderBy(asc(expense.incurredOn), asc(expense.id));
  const out: CarrierCheck[] = [];
  for (const truckId of trucks) {
    const inputs = inputsOfTruck(all, truckId);
    const mine = charges.filter((c) => c.truckId === truckId);
    if (!inputs.miles.length && !inputs.fuel.length && !mine.length) continue;
    const figures = compute(inputs, null);
    const charged = cents(mine.reduce((s, c) => s + Number(c.amount), 0));
    out.push({
      truckId,
      unitNumber: inputs.trucks.get(truckId)?.unitNumber ?? truckId,
      figures,
      expected: figures.totalDue,
      charged,
      difference: cents(charged - figures.totalDue),
      charges: mine.map((c) => ({
        id: c.id,
        incurredOn: c.incurredOn,
        amount: Number(c.amount),
        vendor: c.vendor,
      })),
    });
  }
  return out;
}
