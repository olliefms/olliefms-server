import { createHash } from "node:crypto";
import type { BankCsvFormat } from "../db/schema/index.js";

// Reads a bank's or card's CSV (decision BK2). Banks agree on nothing: some
// put a summary above the headings, some have no headings, some split money in
// and out. The usual headings are found by themselves; the rest is told once.

export type StatementLine = {
  postedOn: string;
  // In cents, money in above zero.
  cents: number;
  description: string;
  reference: string | null;
  // The bank's own id of the transaction, when the file has one.
  bankId: string | null;
};
export class BankCsvError extends Error {}

export const MAX_LINES = 10_000;

// Fields may be quoted, and hold commas and line breaks then.
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const s = text.replace(/^\uFEFF/, "");
  const first = s.slice(0, 5000);
  const count = (ch: string) => first.split(ch).length;
  const comma = count(";") > count(",") ? ";" : count("\t") > count(",") ? "\t" : ",";
  const endRow = () => {
    row.push(cell);
    cell = "";
    rows.push(row);
    row = [];
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string;
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (s[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (ch === '"' && cell.trim() === "") {
      cell = "";
      quoted = true;
    } else if (ch === comma) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") endRow();
    else if (ch !== "\r") cell += ch;
  }
  if (quoted) throw new BankCsvError("A quoted cell is never closed; the file is cut short or damaged");
  if (cell !== "" || row.length) endRow();
  return rows.map((r) => r.map((c) => c.trim()));
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

export function parseDay(text: string, order: "mdy" | "dmy" | "ymd" = "mdy"): string | null {
  // A time of day after it is left out.
  const t = text.trim().replace(/[T ]\d{1,2}:\d{2}.*$/, "");
  let y: number;
  let m: number;
  let d: number;
  const named =
    /^(?:(\d{1,2})[ -]([A-Za-z]{3})[a-z]*|([A-Za-z]{3})[a-z]*\.? (\d{1,2})),?[ -](\d{2}|\d{4})$/.exec(t);
  const parts = /^(\d{1,4})[/.-](\d{1,2})[/.-](\d{1,4})$/.exec(t);
  const solid = /^(\d{4})(\d{2})(\d{2})$/.exec(t);
  if (named) {
    d = Number(named[1] ?? named[4]);
    m = MONTHS.indexOf((named[2] ?? named[3] ?? "").toLowerCase()) + 1;
    y = Number(named[5]);
  } else if (solid) {
    [y, m, d] = [Number(solid[1]), Number(solid[2]), Number(solid[3])];
  } else if (parts) {
    const [a, b, c] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
    if ((parts[1] as string).length === 4 || order === "ymd") [y, m, d] = [a, b, c];
    else if (order === "dmy") [d, m, y] = [a, b, c];
    else [m, d, y] = [a, b, c];
  } else return null;
  if (y < 100) y += 2000;
  const at = new Date(Date.UTC(y, m - 1, d));
  if (y < 2000 || y > 2199 || at.getUTCMonth() !== m - 1 || at.getUTCDate() !== d) return null;
  return at.toISOString().slice(0, 10);
}

// "$1,234.50", "(12.00)", "-12", "12.00-", "12.00 DR". Null: not an amount.
export function parseCents(text: string): number | null {
  let t = text
    .trim()
    .replace(/[$\s]/g, "")
    .replace(/\u2212/g, "-");
  let out = false;
  const flag = /(cr|dr)$/i.exec(t);
  if (flag) {
    out = flag[0].toLowerCase() === "dr";
    t = t.slice(0, -2);
  }
  if (/^\(.*\)$/.test(t)) {
    out = true;
    t = t.slice(1, -1);
  }
  if (/^[^-]+-$/.test(t)) t = `-${t.slice(0, -1)}`;
  // 1,234.50 has commas between thousands; 1.234,50 and 410,20 a decimal one.
  if (/^[+-]?\d{1,3}(,\d{3})+(\.\d*)?$/.test(t)) t = t.replace(/,/g, "");
  else if (/^[+-]?(\d+|\d{1,3}(\.\d{3})+),\d{1,2}$/.test(t)) t = t.replace(/\./g, "").replace(",", ".");
  if (!/^[+-]?(\d+(\.\d{0,2}0*)?|\.\d{1,2}0*)$/.test(t)) return null;
  const v = Math.round(Number(t) * 100);
  const n = out ? -Math.abs(v) : v;
  return Math.abs(n) <= 99_999_999_999 ? (n === 0 ? 0 : n) : null;
}

const HEADINGS = {
  date: [
    "posting date",
    "post date",
    "posted date",
    "date posted",
    "posted",
    "date",
    "transaction date",
    "trans date",
    "trans. date",
  ],
  amount: ["amount", "transaction amount", "amount usd", "amount (usd)", "net amount"],
  moneyIn: [
    "credit",
    "credits",
    "deposit",
    "deposits",
    "credit amount",
    "amount credit",
    "money in",
    "paid in",
  ],
  moneyOut: [
    "debit",
    "debits",
    "withdrawal",
    "withdrawals",
    "debit amount",
    "amount debit",
    "money out",
    "paid out",
    "charge",
    "charges",
  ],
  description: ["description", "transaction description", "payee", "merchant", "name", "memo", "details"],
  reference: [
    "check or slip #",
    "check number",
    "check no",
    "check no.",
    "check #",
    "check",
    "reference",
    "reference number",
    "ref",
    "ref #",
    "serial number",
  ],
  id: ["transaction id", "fitid", "transaction number", "unique id", "bank reference"],
  // Says debit or credit beside an amount without a sign.
  direction: [
    "credit debit indicator",
    "credit/debit",
    "debit/credit",
    "dr/cr",
    "cr/dr",
    "transaction type",
    "type",
    "details",
  ],
} as const;
type Field = keyof typeof HEADINGS;
type Columns = Partial<Record<Field, number>> & { date: number };

const OUT = /^(debit|dr|d|withdrawal)$/i;
const IN = /^(credit|cr|c|deposit)$/i;

const plain = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

function usual(row: string[]): Columns | null {
  const names = row.map(plain);
  const at = (f: Field) => {
    for (const h of HEADINGS[f]) {
      const i = names.indexOf(h);
      if (i >= 0) return i;
    }
    return undefined;
  };
  const found: Partial<Record<Field, number>> = {};
  for (const f of Object.keys(HEADINGS) as Field[]) {
    const i = at(f);
    if (i !== undefined) found[f] = i;
  }
  // Money in and out in columns of their own, or one signed amount.
  if (found.amount !== undefined) {
    delete found.moneyIn;
    delete found.moneyOut;
  } else if (found.moneyIn === undefined || found.moneyOut === undefined) return null;
  return found.date === undefined ? null : (found as Columns);
}

function told(given: NonNullable<BankCsvFormat["columns"]>, row: string[]): Columns | null {
  const names = row.map(plain);
  const out: Partial<Record<Field, number>> = {};
  for (const [f, v] of Object.entries(given) as Array<[Field, string | number | undefined]>) {
    if (v === undefined) continue;
    const i = typeof v === "number" ? v - 1 : names.indexOf(plain(v));
    if (i < 0) return null;
    out[f] = i;
  }
  return out as Columns;
}

export function readStatement(text: string, format: BankCsvFormat = {}): StatementLine[] {
  const rows = parseCsv(text);
  const given = format.columns;
  const numbered =
    given !== undefined && Object.values(given).every((v) => v === undefined || typeof v === "number");
  let columns: Columns | null = null;
  let start = 0;
  if (numbered) {
    columns = told(given, []);
    const date = (columns as Columns).date;
    // Whatever comes before the first dated row is headings.
    start = rows.findIndex((r) => parseDay(r[date] ?? "", format.dates) !== null);
    if (start < 0) throw new BankCsvError(`No row has a date in column ${date + 1}`);
  } else {
    for (let i = 0; i < Math.min(rows.length, 50) && !columns; i++) {
      columns = given ? told(given, rows[i] as string[]) : usual(rows[i] as string[]);
      start = i + 1;
    }
    if (!columns) {
      throw new BankCsvError(
        given
          ? `No row has the headings ${Object.values(given)
              .filter((v) => typeof v === "string")
              .join(", ")}`
          : "The headings are not ones known here; say which columns hold the date, amount and description",
      );
    }
  }
  const c = columns as Columns;
  const body = rows.slice(start);
  const names = start > 0 ? (rows[start - 1] as string[]).map(plain) : [];
  const centsIn = (f: Field) =>
    c[f] === undefined ? [] : body.map((r) => parseCents(r[c[f] as number] ?? "") ?? 0);
  // Beside amounts that have signs it says nothing new.
  if (centsIn("amount").some((n) => n < 0)) delete c.direction;
  else if (!given && c.amount !== undefined) {
    // "Type" means many things: it counts only when every row says one of the two.
    const at = c.amount;
    const says = (i: number) => body.flatMap((r) => (r[at] && r[i] ? [r[i]] : []));
    delete c.direction;
    const i = HEADINGS.direction
      .map((h) => names.indexOf(h))
      .find((x) => x >= 0 && says(x).length > 0 && says(x).every((v) => OUT.test(v) || IN.test(v)));
    if (i !== undefined) c.direction = i;
  }
  // Some banks write all money out below zero in its own column; else one
  // below zero there is a refund.
  const refunds = centsIn("moneyOut").some((n) => n > 0);
  const status = names.indexOf("status");
  const out: StatementLine[] = [];
  for (let i = start; i < rows.length; i++) {
    const r = rows[i] as string[];
    const cell = (f: Field) => (c[f] === undefined ? "" : (r[c[f]] ?? ""));
    if (r.every((v) => v === "")) continue;
    const wrong = (what: string) => new BankCsvError(`Row ${i + 1}: ${what}`);
    const amounts =
      c.amount === undefined
        ? [
            { text: cell("moneyIn"), sign: 1 },
            { text: cell("moneyOut"), sign: -1 },
          ]
        : [{ text: cell("amount"), sign: 1 }];
    const written = amounts.filter((a) => a.text !== "");
    const day = parseDay(cell("date"), format.dates);
    // A total, a note or a pending line has no date or no amount.
    if (!/\d/.test(cell("date")) || !written.length) continue;
    if (status >= 0 && /^pending$/i.test(r[status] ?? "")) continue;
    if (!day) throw wrong(`"${cell("date").slice(0, 40)}" is not a date`);
    let n = 0;
    for (const a of written) {
      const v = parseCents(a.text);
      if (v === null) throw wrong(`"${a.text.slice(0, 40)}" is not an amount`);
      n += a.sign < 0 && !refunds ? -Math.abs(v) : v * a.sign;
    }
    if (c.direction !== undefined) {
      const said = cell("direction");
      if (!OUT.test(said) && !IN.test(said)) throw wrong(`"${said.slice(0, 40)}" is not debit or credit`);
      if (OUT.test(said)) n = -n;
    }
    if (n === 0) continue;
    if (out.length === MAX_LINES) {
      throw new BankCsvError(`A file holds at most ${MAX_LINES} lines; load it in parts`);
    }
    out.push({
      postedOn: day,
      cents: format.flip ? -n : n,
      description: clean(cell("description"), 500) || "(no description)",
      reference: clean(cell("reference"), 100) || null,
      bankId: clean(cell("id"), 200) || null,
    });
  }
  if (!out.length) throw new BankCsvError("The file has no lines with a date and an amount");
  return out;
}

export const clean = (s: string, max: number) =>
  s
    .replace(/[\p{Cc}\p{Cs}\uFFFD\s]+/gu, " ")
    .trim()
    .slice(0, max);

// One fingerprint a line. Lines alike in every way, such as two tolls on a
// day, are told apart by their order; a later file holding both days whole
// gives them the same ones again.
export function fingerprints(lines: StatementLine[]): string[] {
  const seen = new Map<string, number>();
  return lines.map((l) => {
    const text = l.bankId
      ? JSON.stringify(["id", l.bankId])
      : JSON.stringify([l.postedOn, l.cents, plain(l.description), l.reference]);
    const n = (seen.get(text) ?? 0) + 1;
    seen.set(text, n);
    return `${createHash("sha256").update(text).digest("hex").slice(0, 40)}-${n}`;
  });
}
