import type { Db } from "../db/client.js";
import { getBrand, logoBytes } from "../email/brand.js";
import { money, PdfWriter } from "../pdf/document.js";
import { AWAY_LABEL } from "../settlements/pdf.js";
import { countsAs, perMile } from "./amounts.js";
import type { AwayDayRow } from "./store.js";

// A driver's days away in a year, for their own taxes: an owner-operator takes
// meals off their income by these days, and has to be able to show them.

const usDate = (day: string) => `${day.slice(5, 7)}/${day.slice(8, 10)}/${day.slice(0, 4)}`;

export async function renderDaysAwayPdf(
  db: Pick<Db, "select">,
  name: string,
  year: number,
  rows: AwayDayRow[],
  now = new Date(),
): Promise<Uint8Array> {
  const brand = await getBrand(db);
  const logo = await logoBytes(db);
  const counted = rows.flatMap((r) => {
    const kind = countsAs(r);
    return kind ? [{ ...r, kind }] : [];
  });
  // The IRS's own method: three quarters for the first and last day.
  const irs = perMile(counted, 0, 0);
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
    ["At the IRS daily rate", money(irs.limit / 100)],
  ]);
  w.paragraph(
    "Counted from where the truck was and the trips it was on. The IRS daily rate is the special meal rate for " +
      "transportation workers, with three quarters for the first and last day of a time away. Only part of it can be " +
      "deducted: ask your tax preparer. Days marked * were not certain and nobody has confirmed them.",
  );
  w.heading("Days");
  w.table(
    [
      { label: "Date", width: 80 },
      { label: "Counts as", width: 100 },
      { label: "Night at", width: 256 },
      { label: "IRS rate", width: 80, align: "right" },
    ],
    counted.map((r, i) => [
      `${usDate(r.day)}${r.unclear && r.correction === null ? " *" : ""}`,
      AWAY_LABEL[r.kind] ?? r.kind,
      r.kind === "returning" ? "" : (r.place ?? ""),
      money((irs.rows[i]?.limit ?? 0) / 100),
    ]),
  );
  return w.bytes();
}
