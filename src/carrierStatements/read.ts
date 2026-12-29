import { sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import {
  CARRIER_DEDUCTION_CATEGORIES,
  type CarrierCategorySource,
  type CarrierLineCategory,
  type CarrierLineKind,
  RATE_ITEM_TYPES,
} from "../db/schema/index.js";
import { Problem } from "../http/problems.js";
import { cents } from "../loads/store.js";
import { normalizeRef, splitCsv } from "../receivables/reports.js";

// Reading a carrier's statement: pasted columns into lines, and what a line
// left out filled in from the records. Nothing here writes.

type Db = Pick<Tx, "select" | "execute">;

export type LineInput = {
  kind?: CarrierLineKind | undefined;
  category?: CarrierLineCategory | null | undefined;
  description: string;
  amount: number;
  occurredOn?: string | null | undefined;
  freightBill?: string | null | undefined;
  // Left out: found by the freight bill. Null: for no load.
  loadId?: string | null | undefined;
  truckId?: string | null | undefined;
  gross?: number | null | undefined;
  percent?: number | null | undefined;
  originalBalance?: number | null | undefined;
  remainingBalance?: number | null | undefined;
  expenseIds?: string[] | undefined;
};

export type ReadLine = {
  kind: CarrierLineKind;
  category: CarrierLineCategory | null;
  categorySource: CarrierCategorySource | null;
  description: string;
  amount: number;
  occurredOn: string | null;
  freightBill: string | null;
  loadId: string | null;
  loadNumber: string | null;
  // Loads the freight bill fits equally well: a person picks one.
  candidates: Array<{ loadId: string; loadNumber: string }>;
  truckId: string | null;
  gross: number | null;
  percent: number | null;
  originalBalance: number | null;
  remainingBalance: number | null;
  expenseIds: string[];
};

export const badInput = (path: string, message: string) =>
  new Problem(400, "validation", "Validation Failed", "One or more fields are invalid", {
    errors: [{ path, message }],
  });

const EARNINGS: readonly string[] = RATE_ITEM_TYPES;
const DEDUCTIONS: readonly string[] = CARRIER_DEDUCTION_CATEGORIES;
export const fits = (kind: CarrierLineKind, category: string) =>
  (kind === "earning" ? EARNINGS : DEDUCTIONS).includes(category);

// ---- guessing a category from the words ----

const EARNING_WORDS: ReadonlyArray<readonly [RegExp, CarrierLineCategory]> = [
  [/fuel\s*(sur|s\/?c)|\bfsc\b/, "fuel_surcharge"],
  [/detention/, "detention"],
  [/layover/, "layover"],
  [/lumper|unload/, "lumper"],
  [/stop[\s-]*off|extra stop|stop charge/, "stop_off"],
  [/tonu|not used/, "tonu"],
  [/line\s*haul|freight|mileage|\bmiles\b/, "linehaul"],
  [/accessorial|tarp|hazmat|escort/, "accessorial"],
];
const DEDUCTION_WORDS: ReadonlyArray<readonly [RegExp, CarrierLineCategory]> = [
  [/escrow|security deposit|maintenance reserve/, "escrow"],
  [/advance|comdata|com ?check|express code/, "advance"],
  [/fuel tax|\bifta\b|mileage tax/, "fuel_tax"],
  [/insurance|\bins\b|bobtail|occ(upational)?\s*acc|physical damage|cargo cov/, "insurance"],
  [/\btolls?\b|pre\s*pass|ez\s*pass|e-z\s*pass|best\s*pass/, "toll"],
  [/loan|\bnote\b|financ/, "loan"],
  [/permit|plate|licen[cs]e|registration|\b2290\b|\bucr\b|\birp\b/, "permit"],
  [/fuel|diesel|\bdef\b/, "fuel"],
  [/lumper/, "lumper"],
  [/scale/, "scale"],
  [/parking/, "parking"],
  [/repair|tires?\b|maintenance|service/, "repair"],
  [/\bparts?\b/, "parts"],
  [/wash/, "wash"],
  [/suppl/, "supplies"],
];
export function guessCategory(kind: CarrierLineKind, words: string, onLoad: boolean) {
  const said = words.toLowerCase();
  const hit = (kind === "earning" ? EARNING_WORDS : DEDUCTION_WORDS).find(([re]) => re.test(said));
  // What a carrier pays for a load, called nothing in particular, is its rate.
  return hit?.[1] ?? (kind === "earning" && onLoad ? ("linehaul" as const) : null);
}

export const sameWords = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

// ---- a freight bill's load ----

type Found = { loadId: string; loadNumber: string; rank: number };

// This customer's loads by the numbers a carrier may print: ours, theirs, the
// invoice's or a stop's.
export async function loadsByNumber(db: Db, customerId: string, numbers: string[]) {
  const refs = [...new Set(numbers.map(normalizeRef).filter((r) => r.length >= 3))];
  const out = new Map<string, Found[]>();
  if (!refs.length) return out;
  const norm = (col: string) => sql.raw(`upper(regexp_replace(${col}, '[^A-Za-z0-9]', '', 'g'))`);
  const any = sql`= any(${sql.param(refs)}::text[])`;
  const res = await db.execute(sql`
    with mine as (select id, load_number, customer_ref from load where customer_id = ${customerId})
    select m.id, m.load_number, ${norm("m.load_number")} as ref, 0 as rank from mine m where ${norm("m.load_number")} ${any}
    union all
    select m.id, m.load_number, ${norm("m.customer_ref")}, 0 from mine m
      where m.customer_ref is not null and ${norm("m.customer_ref")} ${any}
    union all
    select m.id, m.load_number, ${norm("i.invoice_number")}, 1 from mine m
      join invoice_load il on il.load_id = m.id join invoice i on i.id = il.invoice_id and i.voided_at is null
      where ${norm("i.invoice_number")} ${any}
    union all
    select m.id, m.load_number, ${norm("s.reference")}, 2 from mine m join load_stop s on s.load_id = m.id
      where s.reference is not null and ${norm("s.reference")} ${any}`);
  for (const r of res.rows as Array<{ id: string; load_number: string; ref: string; rank: number }>) {
    const list = out.get(r.ref) ?? [];
    const same = list.find((x) => x.loadId === r.id);
    if (!same) list.push({ loadId: r.id, loadNumber: r.load_number, rank: r.rank });
    else same.rank = Math.min(same.rank, r.rank);
    out.set(r.ref, list);
  }
  for (const [ref, list] of out) {
    const best = Math.min(...list.map((x) => x.rank));
    out.set(
      ref,
      list.filter((x) => x.rank === best),
    );
  }
  return out;
}

// What this carrier's lines with the same words were last recorded as.
async function rememberedCategories(db: Db, customerId: string, descriptions: string[]) {
  const words = [...new Set(descriptions.map(sameWords))];
  if (!words.length) return [];
  const res = await db.execute(sql`
    select distinct on (l.kind, w.words) l.kind, l.category, w.words
    from carrier_statement s
      join carrier_statement_line l on l.statement_id = s.id
      cross join lateral (select lower(regexp_replace(btrim(l.description), '\\s+', ' ', 'g')) as words) w
    where s.customer_id = ${customerId} and s.status = 'recorded' and l.category is not null
      and w.words = any(${sql.param(words)}::text[])
    order by l.kind, w.words, s.period_end desc, s.id desc, l.position`);
  return res.rows as Array<{ kind: CarrierLineKind; category: CarrierLineCategory; words: string }>;
}

// Each line as it would be kept: its load found by its freight bill, and its
// kind and category from how the carrier's last such line was recorded, or
// guessed from its words.
export async function readLines(db: Db, customerId: string, lines: LineInput[]): Promise<ReadLine[]> {
  const bills = lines.flatMap((l) => (l.loadId === undefined && l.freightBill ? [l.freightBill] : []));
  const found = await loadsByNumber(db, customerId, bills);
  const known = await rememberedCategories(
    db,
    customerId,
    lines.filter((l) => !l.category).map((l) => l.description),
  );
  const named = [...new Set(lines.flatMap((l) => (l.loadId ? [l.loadId] : [])))];
  const loads = named.length
    ? ((
        await db.execute(
          sql`select id, load_number, customer_id from load where id = any(${sql.param(named)}::uuid[])`,
        )
      ).rows as Array<{ id: string; load_number: string; customer_id: string }>)
    : [];
  return lines.map((l, i) => {
    const amount = cents(l.amount) / 100;
    if (amount === 0) throw badInput(`lines.${i}.amount`, "a line comes to more or less than zero");
    let loadId = l.loadId ?? null;
    let loadNumber: string | null = null;
    let candidates: ReadLine["candidates"] = [];
    if (loadId) {
      const at = loads.find((x) => x.id === loadId);
      if (!at || at.customer_id !== customerId) {
        throw new Problem(422, "link-unavailable", "Unprocessable Content", "Not a load of this carrier", {
          errors: [{ path: `lines.${i}.loadId`, message: "Not a load of this carrier" }],
        });
      }
      loadNumber = at.load_number;
    } else if (l.loadId === undefined && l.freightBill) {
      const fit = found.get(normalizeRef(l.freightBill)) ?? [];
      if (fit.length === 1 && fit[0]) ({ loadId, loadNumber } = fit[0]);
      else candidates = fit.map((x) => ({ loadId: x.loadId, loadNumber: x.loadNumber }));
    }
    const words = sameWords(l.description);
    const before = known.filter((k) => k.words === words);
    // Money taken back on a load, called nothing a cost is called, corrects
    // what the load paid.
    const kind: CarrierLineKind =
      l.kind ??
      (l.category && !fits("deduction", l.category)
        ? "earning"
        : l.category && !fits("earning", l.category)
          ? "deduction"
          : before.length === 1 && before[0]
            ? before[0].kind
            : amount > 0 || (loadId !== null && guessCategory("deduction", words, true) === null)
              ? "earning"
              : "deduction");
    if (l.category && !fits(kind, l.category)) {
      throw badInput(`lines.${i}.category`, `${l.category} is not a category of ${kind}s`);
    }
    const remembered = before.find((k) => k.kind === kind)?.category;
    const guess = guessCategory(kind, words, loadId !== null);
    const [category, categorySource] = l.category
      ? ([l.category, "given"] as const)
      : remembered
        ? ([remembered, "remembered"] as const)
        : guess
          ? ([guess, "guessed"] as const)
          : ([null, null] as const);
    return {
      kind,
      category,
      categorySource,
      description: l.description,
      amount,
      occurredOn: l.occurredOn ?? null,
      freightBill: l.freightBill ?? null,
      loadId,
      loadNumber,
      candidates,
      truckId: l.truckId ?? null,
      gross: l.gross ?? null,
      percent: l.percent ?? null,
      originalBalance: l.originalBalance ?? null,
      remainingBalance: l.remainingBalance ?? null,
      expenseIds: [...new Set(l.expenseIds ?? [])],
    };
  });
}

// ---- pasted columns ----

const HEADINGS: ReadonlyArray<readonly [RegExp, Column]> = [
  [/^(kind|section)$/, "kind"],
  [/category/, "category"],
  [/original/, "originalBalance"],
  [/remaining/, "remainingBalance"],
  [/date/, "occurredOn"],
  [/^net\b/, "amount"],
  [/%|percent|share/, "percent"],
  [/gross|revenue/, "gross"],
  [/amount|\bpaid$|\bpay$/, "amount"],
  [/freight\s*bill|\bfb\b|load|pro\b|reference|order/, "freightBill"],
  [/desc|item|charge type|transaction/, "description"],
];
type Column =
  | "kind"
  | "category"
  | "originalBalance"
  | "remainingBalance"
  | "occurredOn"
  | "freightBill"
  | "description"
  | "percent"
  | "gross"
  | "amount";

// An amount as a statement prints it: $1,234.50, (75.00), 75.00-, -75.
export function readAmount(text: string): number | null {
  const bare = text.replace(/[$,\s%]/g, "");
  if (!bare) return null;
  const minus = /^\(.*\)$/.test(bare) || /-$/.test(bare) || /^-/.test(bare) || /cr$/i.test(bare);
  const n = Number(bare.replace(/[()-]/g, "").replace(/cr$/i, ""));
  return Number.isFinite(n) ? (minus ? -n : n) : null;
}

// A day as a statement prints it: 2026-12-19, 12/19/2026, 12/19/26, 12-19-26.
export function readDay(text: string): string | null {
  const t = text.trim();
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t);
  const us = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})$/.exec(t);
  const [y, m, d] = iso ? [iso[1], iso[2], iso[3]] : us ? [us[3], us[1], us[2]] : [];
  if (!y || !m || !d) return null;
  const day = `${y.length === 2 ? `20${y}` : y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  const at = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === day ? day : null;
}

// "Total", "Sub-total 101", "Statement total:", but not a bill named TOTAL-77.
const saysTotal = (text: string) => /^((grand|sub)[\s-]*)?totals?\b(?!-)|\btotals?\s*:?$/i.test(text.trim());
// A total may stand in any column. Where a row has both a freight bill and a
// description, only those two tell.
const isTotal = (cells: string[], freightBill: string, description: string) =>
  (freightBill && description ? [freightBill, description] : cells).some(saysTotal);

export type PastedLines = { lines: LineInput[]; skipped: Array<{ row: number; reason: string }> };

// A table copied from a spreadsheet (tabs) or a CSV file. Its first row names
// the columns; an amount and either a description or a freight bill are
// needed. A row that can't be read is named, never dropped in silence.
export function readTable(text: string, most: number): PastedLines {
  const rows = text.split(/\r?\n/).filter((r) => r.trim());
  const head = rows[0];
  if (!head) throw badInput("text", "nothing to read");
  if (rows.length > most + 1) throw badInput("text", `at most ${most} lines`);
  const split = (row: string) => (head.includes("\t") ? row.split("\t") : splitCsv(row)).map((c) => c.trim());
  const names = split(head).map((name) => name.toLowerCase());
  // Beside a plain amount, the net is what counts.
  const net = names.findIndex((name) => /^net\b/.test(name));
  const columns = names.map((name) => HEADINGS.find(([re]) => re.test(name))?.[1]);
  const at = (column: Column) => (column === "amount" && net >= 0 ? net : columns.indexOf(column));
  if (at("amount") < 0) {
    throw badInput("text", "the first row names the columns, one of them amount or net");
  }
  const out: PastedLines = { lines: [], skipped: [] };
  for (const [i, row] of rows.slice(1).entries()) {
    const cells = split(row);
    const cell = (column: Column) => (at(column) < 0 ? "" : (cells[at(column)] ?? ""));
    const skip = (reason: string) => out.skipped.push({ row: i + 2, reason });
    const amount = readAmount(cell("amount"));
    const percent = readAmount(cell("percent"));
    const freightBill = cell("freightBill").slice(0, 100) || null;
    const description = (cell("description") || (freightBill ? "Freight" : "")).slice(0, 200);
    const said = cell("kind").toLowerCase();
    const category = cell("category")
      .toLowerCase()
      .replace(/[\s-]+/g, "_");
    const day = cell("occurredOn");
    if (amount === null) skip("no amount");
    else if (isTotal(cells, cell("freightBill"), cell("description"))) skip("a total, not a line");
    else if (Math.round(amount * 100) === 0) skip("comes to nothing");
    else if (!description) skip("no description or freight bill");
    else if (percent !== null && (percent < 0 || percent > 100)) skip("the percent is not from 0 to 100");
    else if (day && !readDay(day)) skip(`not a day: ${day.slice(0, 40)}`);
    else {
      const kind = /^(earn|rev)/.test(said)
        ? ("earning" as const)
        : /^(ded|adj)/.test(said)
          ? ("deduction" as const)
          : undefined;
      const known =
        category && (kind ? fits(kind, category) : fits("earning", category) || fits("deduction", category));
      out.lines.push({
        description,
        amount: Math.round(amount * 100) / 100,
        freightBill,
        occurredOn: readDay(day),
        gross: readAmount(cell("gross")),
        percent,
        originalBalance: readAmount(cell("originalBalance")),
        remainingBalance: readAmount(cell("remainingBalance")),
        ...(kind ? { kind } : {}),
        ...(known ? { category: category as CarrierLineCategory } : {}),
      });
    }
  }
  return out;
}
