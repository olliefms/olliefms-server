import type { Db } from "../db/client.js";
import { getBrand, logoBytes } from "../email/brand.js";
import { money, PdfWriter } from "../pdf/document.js";
import { AWAY_LABEL } from "../settlements/pdf.js";
import { countsAs, type PaidDay, perMile } from "./amounts.js";
import { type Days, nextDay } from "./counted.js";
import type { AwayDayRow } from "./store.js";

// A driver's days away in a year. An owner-operator takes meals off their income
// by these days, and has to be able to show them. An employee can't: since 2018
// the law allows them no such deduction (made permanent in 2025; IRS Notice
// 2026-10, section 3), and per diem paid tax-free is never deducted again
// (Publication 463). Theirs is a record of days, with no amounts.

const usDate = (day: string) => `${day.slice(5, 7)}/${day.slice(8, 10)}/${day.slice(0, 4)}`;

export async function renderDaysAwayPdf(
  db: Pick<Db, "select">,
  { name, classification }: { name: string; classification: string },
  year: number,
  { rows, counted: known }: { rows: AwayDayRow[]; counted: Days[] },
  now = new Date(),
): Promise<Uint8Array> {
  const brand = await getBrand(db);
  const logo = await logoBytes(db);
  const counted = rows.flatMap((r) => {
    const kind = countsAs(r);
    return kind ? [{ ...r, kind }] : [];
  });
  const { contractor, irs, without } = taxFigures(counted, classification);
  const rate = new Map(irs.rows.map((r) => [r.day, r.limit]));
  const full = counted.filter((r) => r.kind === "full").length;
  const w = await PdfWriter.open(
    `Days away ${year} - ${name}`,
    `${brand.name} days away in ${year} for ${name}`,
    now,
  );
  await w.header(
    { name: brand.name, logo: logo ? { bytes: logo.bytes, mediaType: logo.mediaType } : null },
    "DAYS AWAY FROM HOME",
    [
      ["Year", String(year)],
      ["Driver", name],
    ],
  );
  w.totals([
    ["Full days", String(full)],
    ["First and last days", String(counted.length - full)],
    ...(contractor ? [["At the IRS daily rate", money(irs.limit / 100)] as [string, string]] : []),
  ]);
  const missing = gaps(year, known, now);
  if (missing.length)
    w.paragraph(
      `This is not the whole year. Not counted: ${missing.map((g) => (g.from === g.to ? usDate(g.from) : `${usDate(g.from)} to ${usDate(g.to)}`)).join(", ")}. ` +
        "Days away then are missing here, unless the office added them by hand.",
    );
  const until = known.at(-1)?.to;
  w.paragraph(
    `${until && until < `${year}-12-31` ? `Counted through ${usDate(until)}. ` : ""}Counted from where the truck was and the trips it was on. Days marked * were not certain and nobody has ` +
      "confirmed them.",
  );
  w.paragraph(
    contractor
      ? "The IRS daily rate is the special meal rate for transportation workers, with three quarters for the first " +
          "and last day of a time away. Someone who works for themselves under the hours of service rules can " +
          "generally deduct 80% of it. Days already paid tax-free, or worked as an employee, have no amount and " +
          "can't be deducted. Ask your tax preparer."
      : "This is a record of days, not a deduction. Per diem paid tax-free can't be deducted, and an employee " +
          "generally can't deduct meals on a federal return.",
  );
  w.heading("Days");
  w.table(
    [
      { label: "Date", width: 80 },
      { label: "Counts as", width: 100 },
      { label: "Night at", width: contractor ? 256 : 336 },
      ...(contractor ? [{ label: "IRS rate", width: 80, align: "right" as const }] : []),
    ],
    counted.map((r) => [
      `${usDate(r.day)}${r.unclear && r.correction === null ? " *" : ""}`,
      AWAY_LABEL[r.kind] ?? r.kind,
      r.kind === "returning" ? "" : (r.place ?? ""),
      ...(contractor ? [without(r) ?? money((rate.get(r.day) ?? 0) / 100)] : []),
    ]),
  );
  return w.bytes();
}

// The days of the year that were not counted. The last two are still to come,
// what with time zones and the job running once an hour.
export function gaps(year: number, known: Days[], now: Date): Days[] {
  const over = nextDay(now.toISOString().slice(0, 10), -2);
  const end = [`${year}-12-31`, over].sort()[0] as string;
  const out: Days[] = [];
  let from = `${year}-01-01`;
  for (const k of known) {
    if (k.from > from && from <= end) out.push({ from, to: nextDay(k.from, -1) });
    from = [from, nextDay(k.to)].sort()[1] as string;
  }
  if (from <= end) out.push({ from, to: end });
  return out;
}

// What a contractor can work with: the IRS amounts, and why a day has none.
export function taxFigures<
  R extends PaidDay & { classification: string | null; settledMethod: string | null },
>(days: R[], classification: string) {
  const without = (r: R) =>
    r.settledMethod !== null && r.settledMethod !== "none"
      ? "Paid"
      : (r.classification ?? classification) === "company"
        ? "Employee"
        : null;
  // The IRS's own method: three quarters for the first and last day.
  const irs = perMile(
    days.filter((r) => !without(r)),
    0,
    0,
  );
  // A contractor now, or for some of these days.
  return { contractor: classification !== "company" || irs.rows.length > 0, irs, without };
}
