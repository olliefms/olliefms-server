import { createHash } from "node:crypto";
import { BankCsvError, clean, parseCents, parseCsv, parseDay } from "../accounting/bankCsv.js";
import type { TollChargeKind, TollColumn, TollCsvFormat } from "../db/schema/index.js";
import { localDay } from "../ifta/distance.js";
import { instantOf, wallClockMs } from "../loads/time.js";

// Reads a toll company's file (decision TL4). Pure. The headings Bestpass,
// PrePass and the E-ZPass agencies use are found by themselves; the rest is
// told once, and kept with the account.

// The minute something happened, counted by the clock at the plaza and by UTC;
// exact when it was given with an offset, and not worked out from that clock.
export type Moment = { wall: number; utc: number; exact: boolean };
const momentAt = (wall: number, utc: number, exact: boolean): Moment => ({
  wall: Math.floor(wall / 60_000),
  utc: Math.floor(utc / 60_000),
  exact,
});
export const exactly = (at: Date, zone: string): Moment =>
  momentAt(wallClockMs(at.getTime(), zone), at.getTime(), true);

export type TollLine = {
  kind: TollChargeKind;
  // What it cost, in cents; below zero is money back.
  cents: number;
  occurredOn: string;
  occurredAt: Date | null;
  moment?: Moment | undefined;
  enteredAt: Date | null;
  postedOn: string | null;
  agency: string | null;
  entryPlaza: string | null;
  exitPlaza: string | null;
  lane: string | null;
  vehicleClass: string | null;
  tagNumber: string | null;
  plate: string | null;
  plateState: string | null;
  unitNumber: string | null;
  reference: string | null;
  lat: number | null;
  lng: number | null;
};
// Money paid into the account, in cents; below zero: taken back out.
export type PaymentLine = {
  cents: number;
  paidOn: string;
  reference: string | null;
  note: string | null;
};
export type TollFile = {
  charges: TollLine[];
  payments: PaymentLine[];
  // Whether tolls are below zero in it, to remember for the account's next file.
  negative?: boolean | undefined;
};

export class TollCsvError extends Error {}
export const MAX_TOLLS = 5000;

const HEADINGS: Record<TollColumn, readonly string[]> = {
  date: [
    "exit date/time",
    "exit date time",
    "exit datetime",
    "exit date",
    "exitdate",
    "transaction date/time",
    "transaction date time",
    "transaction datetime",
    "transaction date",
    "trans date",
    "trans. date",
    "toll date/time",
    "toll date",
    "date/time",
    "date time",
    "date",
  ],
  time: ["exit time", "transaction time", "trans time", "trans. time", "toll time", "time"],
  enteredAt: [
    "entry date/time",
    "entry date time",
    "entry datetime",
    "entry date",
    "entrydate",
    "entry time",
  ],
  posted: [
    "posting date",
    "post date",
    "post. date",
    "posted date",
    "date posted",
    "toll post date",
    "tollpostdate",
  ],
  amount: [
    "toll amount",
    "toll charge",
    "charge amount",
    "chargeamount",
    "transaction amount",
    "amount",
    "toll",
    "charge",
    "total",
  ],
  fee: ["fee amount", "feeamount", "fee", "fees"],
  agency: ["agency", "toll agency", "agency name", "toll authority", "authority"],
  entryPlaza: [
    "entry plaza name",
    "entryplazaname",
    "entry plaza",
    "entry plaza code",
    "entry location",
    "entry",
  ],
  exitPlaza: [
    "exit plaza name",
    "exitplazaname",
    "exit plaza",
    "exit plaza code",
    "exit location",
    "plaza name",
    "plaza",
    "toll plaza",
    "location",
    "exit",
  ],
  lane: ["exit lane", "exitlane", "lane"],
  vehicleClass: ["transaction class", "transactionclass", "vehicle class", "toll class", "class", "axles"],
  tag: [
    "toll device id or plate",
    "toll device id",
    "tag/plate number",
    "tag/plate #",
    "tag/plate",
    "tag or plate",
    "transponder number",
    "transponder #",
    "transponder id",
    "transponder",
    "device number",
    "devicenumber",
    "device id",
    "tag number",
    "tag #",
    "tag id",
    "tag",
  ],
  plate: ["license plate number", "license plate", "licenseplate", "plate number", "plate #", "plate"],
  plateState: ["license state", "licensestate", "license plate state", "plate state"],
  unit: ["unit number", "unit #", "unit", "vehicle number", "vehicle #", "truck number", "truck #", "truck"],
  id: ["transaction id", "transactionid", "transaction number", "transaction #", "lane txn id", "trans id"],
  type: [
    "transaction type",
    "transactiontype",
    "transaction description",
    "transactiondescription",
    "transaction",
    "activity",
    "description",
    "type",
  ],
  lat: ["latitude", "lat"],
  lng: ["longitude", "lng", "long", "lon"],
};

const plain = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
type Columns = Partial<Record<TollColumn, number>>;

function usual(row: string[]): Columns | null {
  const names = row.map(plain);
  const out: Columns = {};
  const used = new Set<number>();
  // In the order above, so that a heading goes to one column's meaning only.
  for (const [f, known] of Object.entries(HEADINGS) as Array<[TollColumn, readonly string[]]>) {
    const i = known.map((h) => names.indexOf(h)).find((x) => x >= 0 && !used.has(x));
    if (i === undefined) continue;
    out[f] = i;
    used.add(i);
  }
  const whose = out.tag ?? out.plate ?? out.unit;
  if (out.date === undefined && out.posted === undefined) return null;
  return out.amount === undefined || whose === undefined ? null : out;
}

function told(given: NonNullable<TollCsvFormat["columns"]>, row: string[]): Columns | null {
  const names = row.map(plain);
  const out: Columns = {};
  for (const [f, v] of Object.entries(given) as Array<[TollColumn, string | number | undefined]>) {
    if (v === undefined) continue;
    const i = typeof v === "number" ? v - 1 : names.indexOf(plain(v));
    if (i < 0) return null;
    out[f] = i;
  }
  return out;
}

const DAY_MS = 86_400_000;
const CLOCK =
  /(?:^|[T\s])(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*([ap])?\.?m?\.?\s*(Z|[+-]\d{2}:?\d{2})?$/i;

// The time of day in a cell, in milliseconds, and its offset when it has one.
export function parseClock(text: string): { ms: number; offset: string | null } | null {
  const m = CLOCK.exec(text.trim());
  if (!m) return null;
  let h = Number(m[1]);
  const half = m[4]?.toLowerCase();
  if (half && (h < 1 || h > 12)) return null;
  if (half) h = (h % 12) + (half === "p" ? 12 : 0);
  const [min, s] = [Number(m[2]), Number(m[3] ?? 0)];
  if (h > 23 || min > 59 || s > 59) return null;
  return { ms: ((h * 60 + min) * 60 + s) * 1000, offset: m[5] ?? null };
}

// The moment and day a date with, or beside, a time of day means.
export function momentOf(
  dateText: string,
  timeText: string,
  zone: string,
  dates?: TollCsvFormat["dates"],
): { on: string; at: Date | null; moment?: Moment } | null {
  // "10/12/2026 04:15:00 PM", or a second cell that holds a date of its own.
  const own = /\d[/-]\d/.test(timeText) ? timeText : null;
  const text = own ?? dateText;
  const on = parseDay(text.replace(/\s+[ap]\.?m\.?$/i, ""), dates);
  if (!on) return null;
  const clock = parseClock(text) ?? (own ? null : parseClock(timeText));
  if (!clock) return { on, at: null };
  const wall = Date.parse(`${on}T00:00:00Z`) + clock.ms;
  if (!clock.offset) {
    const ms = instantOf(wall, zone);
    return { on, at: new Date(ms), moment: momentAt(wall, ms, false) };
  }
  const [, sign, hh, mm] = /^([+-])(\d{2}):?(\d{2})$/.exec(clock.offset) ?? [];
  const ahead = hh ? (Number(hh) * 60 + Number(mm)) * 60_000 * (sign === "-" ? -1 : 1) : 0;
  const at = new Date(wall - ahead);
  return { on: localDay(at, zone), at, moment: exactly(at, zone) };
}

// One spelling of a transponder number, for comparing.
export const tagKeyOf = (number: string) =>
  number
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .replace(/^0+(?=.)/, "");
export const plateKeyOf = (plate: string) => plate.toUpperCase().replace(/[^A-Z0-9]/g, "");

// A column that holds either. A transponder's number is long and all digits,
// but for an agency's few letters in front ("E470", "TX", "PAL").
const isTag = (s: string) => /^[A-Z]{0,4}\d{8,}$/.test(plateKeyOf(s));
// "TN 1234AB", "NY-AB12345": the plate's state in front of it.
const STATED = /^([A-Za-z]{2})[\s-]+([A-Za-z0-9][A-Za-z0-9 -]*)$/;

// What files write in a cell with nothing to say.
const NOTHING = /^(-+|\u2013|\u2014|n\/?a)$/i;
const TOTAL = /^\W*(grand|sub|total|summary|statement|balance|page|end|report)/i;
const RETURNED = /return|revers|refund|declin|charge.?back|\bnsf\b|\bvoid/i;
const PAID_IN = /replenish|top.?up|(^|\W)(pre.?payment|payment|deposit)(\W|$)/i;
const FEE = /(^|\W)(fees?|service charge|penalty|statement charge)(\W|$)/i;

// "1", "#1", "1." or "1.0"; anything else counts no rows.
const rowNumber = (s: string) => Number(/^#?\s*(\d+)(?:\.0*)?$/.exec(s)?.[1] ?? Number.POSITIVE_INFINITY);

const coordinate = (text: string, most: number): number | null => {
  const n = text.trim() === "" ? Number.NaN : Number(text);
  return Number.isFinite(n) && Math.abs(n) <= most && n !== 0 ? n : null;
};

export function readTolls(text: string, zone: string, format: TollCsvFormat = {}): TollFile {
  let rows: string[][];
  try {
    rows = parseCsv(text);
  } catch (err) {
    if (err instanceof BankCsvError) throw new TollCsvError(err.message);
    throw err;
  }
  const given = format.columns;
  let columns: Columns | null = null;
  let start = 0;
  if (given && Object.values(given).every((v) => v === undefined || typeof v === "number")) {
    columns = told(given, []);
    const at = (columns?.date ?? columns?.posted) as number;
    start = rows.findIndex(
      (r) => parseDay((r[at] ?? "").replace(/\s+[ap]\.?m\.?$/i, ""), format.dates) !== null,
    );
    if (start < 0) throw new TollCsvError(`No row has a date in column ${at + 1}`);
  } else {
    for (let i = 0; i < Math.min(rows.length, 50) && !columns; i++) {
      columns = given ? told(given, rows[i] as string[]) : usual(rows[i] as string[]);
      start = i + 1;
    }
    if (!columns) {
      throw new TollCsvError(
        given
          ? "No row has all the headings named"
          : "The headings are not ones known here; say which columns hold the date, the amount and the tag, plate or unit",
      );
    }
  }
  const c: Columns = columns ?? {};
  const heading = (f: TollColumn) =>
    start > 0 && c[f] !== undefined ? plain((rows[start - 1] as string[])[c[f]] ?? "") : "";
  // Under "tag/plate" whatever is no tag is a plate. Under "transponder" only
  // what has letters in it, and only when plates have no column of their own.
  const eitherOne = /plate/.test(heading("tag"));
  const isPlate = (s: string) =>
    !isTag(s) &&
    (eitherOne ||
      // A column somebody named is believed, but for a plate with its state in front.
      (c.plate === undefined && (given?.tag === undefined ? /[A-Za-z]/.test(s) : STATED.test(s))));
  type Raw = {
    row: number;
    type: string;
    cents: number;
    fee: number;
    line: Omit<TollLine, "kind" | "cents">;
  };
  const raw: Raw[] = [];
  for (let i = start; i < rows.length; i++) {
    const r = rows[i] as string[];
    const cell = (f: TollColumn) => {
      const text = c[f] === undefined ? "" : (r[c[f]] ?? "").trim();
      return NOTHING.test(text) ? "" : text;
    };
    const wrong = (what: string) => new TollCsvError(`Row ${i + 1}: ${what}`);
    const dated = cell("date") || cell("posted");
    // A subtotal, a note or a blank line has no date or no amount.
    if (!/\d/.test(dated) || (cell("amount") === "" && cell("fee") === "")) continue;
    const when = momentOf(dated, cell("date") ? cell("time") : "", zone, format.dates);
    if (!when && TOTAL.test(dated)) continue;
    if (!when) throw wrong(`"${dated.slice(0, 40)}" is not a date`);
    const money = (f: "amount" | "fee") => {
      if (cell(f) === "") return 0;
      const v = parseCents(cell(f));
      if (v === null) throw wrong(`"${cell(f).slice(0, 40)}" is not an amount`);
      return v;
    };
    const [cents, fee] = [money("amount"), money("fee")];
    if (cents === 0 && fee === 0) continue;
    const word = (f: TollColumn, max = 200) => clean(cell(f), max) || null;
    let tagNumber = word("tag", 60);
    let plate = word("plate", 30);
    let plateState = word("plateState", 3)?.toUpperCase() ?? null;
    if (tagNumber && !plate && isPlate(tagNumber)) {
      [plate, tagNumber] = [tagNumber, null];
    }
    const stated = plate && !plateState ? STATED.exec(plate) : null;
    if (stated) [plateState, plate] = [(stated[1] as string).toUpperCase(), stated[2] as string];
    // An entry time alone is of the same day, or of the day before.
    const entry = cell("enteredAt");
    let enteredAt = entry
      ? (momentOf(/\d[/-]\d/.test(entry) ? entry : when.on, entry, zone, format.dates)?.at ?? null)
      : null;
    if (enteredAt && when.at && enteredAt > when.at) {
      enteredAt =
        enteredAt.getTime() - when.at.getTime() < DAY_MS ? new Date(enteredAt.getTime() - DAY_MS) : null;
    }
    const [lat, lng] = [coordinate(cell("lat"), 90), coordinate(cell("lng"), 180)];
    const both = lat !== null && lng !== null;
    raw.push({
      row: i + 1,
      type: cell("type"),
      cents,
      fee,
      line: {
        occurredOn: when.on,
        occurredAt: when.at,
        moment: when.moment,
        enteredAt,
        postedOn: cell("posted") ? (momentOf(cell("posted"), "", zone, format.dates)?.on ?? null) : null,
        agency: word("agency", 100),
        entryPlaza: word("entryPlaza"),
        exitPlaza: word("exitPlaza"),
        lane: word("lane", 30),
        vehicleClass: word("vehicleClass", 50),
        tagNumber,
        plate,
        plateState,
        unitNumber: word("unit", 50),
        reference: word("id", 100),
        lat: both ? lat : null,
        lng: both ? lng : null,
      },
    });
    if (raw.length > MAX_TOLLS) {
      throw new TollCsvError(`A file holds at most ${MAX_TOLLS} tolls; load it in parts`);
    }
  }
  if (!raw.length) throw new TollCsvError("The file has no lines with a date and an amount");
  // A column may only number a file's rows, and say nothing in the next: taken
  // for an id, row 1 would be row 1 again. "Transaction #" is left out then, and
  // of one somebody named they are told, or a longer file would be read otherwise.
  const ids = raw.flatMap((r) => r.line.reference ?? []);
  if (given?.id !== undefined) {
    if (ids.length && ids.every((s) => rowNumber(s) <= rows.length)) {
      throw new TollCsvError(
        "The id column only numbers the rows of the file; leave it out of format.columns",
      );
    }
  } else if (/(number|#)$/.test(heading("id")) && ids.every((s) => /^\d{0,5}$/.test(s))) {
    for (const r of raw) r.line.reference = null;
  }
  const isFee = (r: Raw) => FEE.test(r.type) && !r.line.exitPlaza;
  const paidIn = (r: Raw) => PAID_IN.test(r.type) && !isFee(r) && !r.line.exitPlaza;
  const sign =
    format.negative === undefined
      ? signOf(
          raw.filter((r) => !paidIn(r)).map((r) => r.cents || r.fee),
          raw.filter(paidIn),
        )
      : { negative: format.negative, sure: true };
  const { negative } = sign;
  const cost = (n: number) => (negative ? -n : n) || 0;
  // Payments that all go one way are all paid in, whichever way that is.
  const bothWays = waysOf(raw.filter(paidIn)).size > 1;
  const asWritten = (r: Raw) => negative && (bothWays || /deposit/i.test(r.type));
  const charges: TollLine[] = [];
  const payments: PaymentLine[] = [];
  for (const r of raw) {
    if (paidIn(r)) {
      payments.push({
        cents: RETURNED.test(r.type) ? -Math.abs(r.cents) : asWritten(r) ? r.cents : Math.abs(r.cents),
        paidOn: r.line.occurredOn,
        reference: r.line.reference,
        note: clean(r.type, 200) || null,
      });
      continue;
    }
    const kind = isFee(r) ? "fee" : "toll";
    if (r.cents !== 0) charges.push({ kind, cents: cost(r.cents), ...r.line });
    // A fee beside a toll goes the toll's way, unless it says otherwise itself.
    if (r.fee !== 0) charges.push({ kind: "fee", cents: cost(r.fee), ...r.line });
  }
  return { charges, payments, negative: sign.sure ? negative : undefined };
}

const waysOf = (paid: Array<{ type: string; cents: number }>) =>
  // Those that say which way they go; a deposit may be either's.
  new Set(paid.filter((p) => !RETURNED.test(p.type) && !/deposit/i.test(p.type)).map((p) => p.cents > 0));

// Whether a file writes tolls below zero, as a statement does, when the account
// hasn't shown it yet. A guess the wrong way turns costs into credits, so a file
// that leaves it open is not read, and one of a few lines settles nothing for
// the next.
function signOf(tolls: number[], paid: Array<{ type: string; cents: number }>) {
  const below = tolls.filter((n) => n < 0).length;
  const many = tolls.length >= 10;
  if (!below) return { negative: false, sure: many };
  // Payments that go the other way from most tolls bear them out. Those that go
  // the same way say nothing: some files write everything above zero.
  const ways = waysOf(paid);
  const most = below * 2 > tolls.length;
  if (ways.size === 1 && ways.has(most) && below * 2 !== tolls.length) return { negative: most, sure: true };
  if (many && below >= tolls.length * 0.8) return { negative: true, sure: true };
  if (many && below <= tolls.length * 0.2) return { negative: false, sure: true };
  throw new TollCsvError(
    "Some amounts are below zero, and it isn't clear whether those are tolls or money back; say with format.negative",
  );
}

// One fingerprint a line, so that a file taken in twice, or two that overlap,
// add nothing twice. To the minute, since one export of a period may leave out
// the seconds another has; tolls alike in every way are told apart by their
// order, never merged. One with an id is known by it whatever its amount, which
// a service may still lower; money back under the same id is a line of its own.
//
// A time counts as it was given, by the plaza's clock or as an exact moment,
// so that putting the account's time zone right doubles nothing. turned: as the
// other kind of file would have given it, to find what one of those brought.
export function tollMarks(lines: TollLine[], turned = false): string[] {
  return numbered(
    lines.map((l) => {
      const when = whenOf(l.moment, l.occurredOn, turned);
      return l.reference
        ? ["id", l.reference, when.day, l.kind, l.cents < 0]
        : [
            l.kind,
            l.cents,
            when.minute ?? when.day,
            l.tagNumber ? tagKeyOf(l.tagNumber) : null,
            l.plate ? plateKeyOf(l.plate) : null,
            l.tagNumber || l.plate ? null : l.unitNumber,
            plain(l.entryPlaza ?? ""),
            plain(l.exitPlaza ?? ""),
            // With no time, two of a day are told apart by when each was posted.
            ...(when.minute === null ? [l.postedOn] : []),
          ];
    }),
  );
}
// By the day alone, as a person enters one.
export const paymentMarks = (lines: PaymentLine[]) =>
  numbered(lines.map((l) => [l.paidOn, l.cents, l.reference]));

function whenOf(m: Moment | undefined, day: string, turned: boolean) {
  if (!m) return { day, minute: null };
  const exact = m.exact !== turned;
  const minute = exact ? m.utc : m.wall;
  const on = new Date(minute * 60_000).toISOString().slice(0, 10);
  return { day: on, minute: exact ? minute : `w${minute}` };
}

function numbered(keys: unknown[][]): string[] {
  const seen = new Map<string, number>();
  return keys.map((k) => {
    const text = JSON.stringify(k);
    const n = (seen.get(text) ?? 0) + 1;
    seen.set(text, n);
    return `${createHash("sha256").update(text).digest("hex").slice(0, 40)}-${n}`;
  });
}
