import { and, asc, between, eq, gte, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import {
  expense,
  iftaCrossing,
  iftaGpsDay,
  iftaGpsMiles,
  iftaTripSheet,
  iftaTripSheetLine,
  position,
  truck,
} from "../db/schema/index.js";
import { getBrand, logoBytes } from "../email/brand.js";
import { money, PdfWriter } from "../pdf/document.js";
import { localDay } from "./distance.js";
import type { ReturnFigures } from "./returns.js";
import { findProfile } from "./store.js";
import { type ZipEntry, zip } from "./zip.js";

// IFTA's outputs (decision IF15): the return as CSV and PDF, the audit
// package (a ZIP of CSV files: the return, distance per truck and day,
// border crossings, trip sheets, fuel purchases), and a truck's raw GPS
// readings for a quarter as CSV. What each caller may see is decided by the
// policy (src/policy/ifta.ts) and passed in as `may`.

export type OutputAccess = { positions: boolean; expenses: boolean };

// One CSV field: quoted when it holds a comma, quote or line break, and
// prefixed with ' when it starts like a spreadsheet formula.
function cell(v: unknown): string {
  if (v === null || v === undefined) return "";
  let s = String(v);
  if (typeof v !== "number" && /^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const csv = (rows: unknown[][]) => `${rows.map((r) => r.map(cell).join(",")).join("\r\n")}\r\n`;

// The return laid out like the IFTA return: one line per jurisdiction and
// fuel type, then the totals.
export function returnCsv(f: ReturnFigures, version: number | null): string {
  const rows: unknown[][] = [
    ["quarter", f.quarter],
    ["base_jurisdiction", f.baseJurisdiction ?? ""],
    ["status", version === null ? "draft" : `filed version ${version}`],
    ["due_on", f.dueOn],
    [],
    ["fuel_type", "trucks", "total_miles", "taxable_miles", "gallons", "mpg"],
    ...f.fuel.map((x) => [
      x.fuelType,
      x.trucks,
      x.totalMiles,
      x.taxableMiles,
      x.gallons,
      x.mpg?.toFixed(2) ?? "",
    ]),
    [],
    [
      "jurisdiction",
      "fuel_type",
      "member",
      "total_miles",
      "taxable_miles",
      "estimated_miles",
      "taxable_gallons",
      "tax_paid_gallons",
      "net_taxable_gallons",
      "rate",
      "tax",
      "surcharge_rate",
      "surcharge",
      "due",
    ],
    ...f.lines.map((l) => [
      l.jurisdiction,
      l.fuelType,
      l.member ? "yes" : "no",
      l.totalMiles,
      l.taxableMiles,
      l.estimatedMiles,
      l.taxableGallons,
      l.taxPaidGallons,
      l.netTaxableGallons,
      l.rate?.toFixed(4) ?? "",
      l.tax.toFixed(2),
      l.surchargeRate?.toFixed(4) ?? "",
      l.surcharge.toFixed(2),
      l.due.toFixed(2),
    ]),
    [],
    ["total_miles", f.totalMiles],
    ["taxable_miles", f.taxableMiles],
    ["gallons", f.gallons],
    ["tax", f.tax.toFixed(2)],
    ["surcharge", f.surcharge.toFixed(2)],
    ["total_due", f.totalDue.toFixed(2)],
  ];
  if (f.warnings.length) rows.push([], ["warning", "message"], ...f.warnings.map((w) => [w.code, w.message]));
  return csv(rows);
}

const usDate = (day: string) => {
  const [y, m, d] = day.split("-");
  return `${m}/${d}/${y}`;
};

export async function returnPdf(
  db: Pick<Db, "select">,
  f: ReturnFigures,
  filing: { version: number; filedOn: string; confirmation: string | null } | null,
  at: Date,
): Promise<Uint8Array> {
  const brand = await getBrand(db);
  const logo = await logoBytes(db);
  const profile = await findProfile(db);
  const w = await PdfWriter.open(
    `IFTA return ${f.quarter}`,
    `${brand.name} IFTA return ${f.quarter}${filing ? ` version ${filing.version}` : " (draft)"}`,
    at,
  );
  const facts: Array<[string, string]> = [
    ["Quarter", f.quarter],
    ["Base jurisdiction", f.baseJurisdiction ?? "-"],
  ];
  if (profile?.licenseNumber) facts.push(["Licence", profile.licenseNumber]);
  facts.push(["Due", usDate(f.dueOn)]);
  if (filing) {
    facts.push(["Filed", usDate(filing.filedOn)]);
    if (filing.confirmation) facts.push(["Confirmation", filing.confirmation]);
  }
  await w.header(
    { name: brand.name, logo: logo ? { bytes: logo.bytes, mediaType: logo.mediaType } : null },
    filing
      ? filing.version > 1
        ? `IFTA RETURN (AMENDMENT ${filing.version - 1})`
        : "IFTA RETURN"
      : "IFTA RETURN (DRAFT)",
    facts,
  );
  if (!filing)
    w.paragraph("Draft: worked out from today's records. Figures can still change until it is filed.");
  w.heading("Fleet");
  w.table(
    [
      { label: "Fuel", width: 120 },
      { label: "Trucks", width: 60, align: "right" },
      { label: "Total miles", width: 100, align: "right" },
      { label: "Taxable miles", width: 100, align: "right" },
      { label: "Gallons", width: 70, align: "right" },
      { label: "MPG", width: 66, align: "right" },
    ],
    f.fuel.map((x) => [
      x.fuelType,
      String(x.trucks),
      x.totalMiles.toLocaleString("en-US"),
      x.taxableMiles.toLocaleString("en-US"),
      x.gallons.toLocaleString("en-US"),
      x.mpg?.toFixed(2) ?? "-",
    ]),
  );
  w.heading("By jurisdiction");
  w.table(
    [
      { label: "Juris.", width: 44 },
      { label: "Fuel", width: 50 },
      { label: "Total mi", width: 60, align: "right" },
      { label: "Taxable mi", width: 62, align: "right" },
      { label: "Taxable gal", width: 62, align: "right" },
      { label: "Paid gal", width: 52, align: "right" },
      { label: "Net gal", width: 50, align: "right" },
      { label: "Rate", width: 48, align: "right" },
      { label: "Due", width: 88, align: "right" },
    ],
    f.lines.map((l) => [
      l.member ? l.jurisdiction : `${l.jurisdiction}*`,
      l.fuelType,
      l.totalMiles.toLocaleString("en-US"),
      l.taxableMiles.toLocaleString("en-US"),
      String(l.taxableGallons),
      String(l.taxPaidGallons),
      String(l.netTaxableGallons),
      l.rate === null ? "-" : l.rate.toFixed(4),
      money(l.due),
    ]),
  );
  w.paragraph("* not an IFTA member: miles count toward MPG only. Due includes any surcharge.");
  w.totals([
    ["Tax", money(f.tax)],
    ["Surcharge", money(f.surcharge)],
    ["Total due", money(f.totalDue)],
  ]);
  if (f.warnings.length) {
    w.heading("Warnings");
    for (const x of f.warnings.slice(0, 60)) w.paragraph(`- ${x.message}`);
    if (f.warnings.length > 60) w.paragraph(`... and ${f.warnings.length - 60} more`);
  }
  return w.bytes();
}

async function unitNumbers(tx: Pick<Tx, "select">, ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const rows = await tx
    .select({ id: truck.id, unit: truck.unitNumber })
    .from(truck)
    .where(inArray(truck.id, ids));
  return new Map(rows.map((r) => [r.id, r.unit]));
}

// The audit package: every record behind a quarter's return.
export async function auditPackage(
  tx: Tx,
  f: ReturnFigures,
  version: number | null,
  may: OutputAccess,
  at: Date,
): Promise<Uint8Array> {
  const { from, to } = f;
  const trucks = f.trucks.map((t) => t.truckId);
  const units = await unitNumbers(tx, trucks);
  const unit = (id: string) => units.get(id) ?? id;
  const entries: ZipEntry[] = [{ name: "return.csv", data: returnCsv(f, version) }];

  const days = trucks.length
    ? await tx
        .select()
        .from(iftaGpsDay)
        .where(and(inArray(iftaGpsDay.truckId, trucks), between(iftaGpsDay.day, from, to)))
        .orderBy(asc(iftaGpsDay.truckId), asc(iftaGpsDay.day))
    : [];
  const miles = trucks.length
    ? await tx
        .select()
        .from(iftaGpsMiles)
        .where(and(inArray(iftaGpsMiles.truckId, trucks), between(iftaGpsMiles.day, from, to)))
    : [];
  const byDay = new Map<string, typeof miles>();
  for (const m of miles) {
    const k = `${m.truckId}:${m.day}`;
    byDay.set(k, [...(byDay.get(k) ?? []), m]);
  }
  const dayRows: unknown[][] = [
    [
      "truck",
      "day",
      "jurisdiction",
      "miles",
      "estimated_miles",
      "day_miles",
      "day_odometer_miles",
      "odometer_start",
      "odometer_end",
      "fixes",
      "gaps",
      "jumps",
    ],
  ];
  for (const d of days) {
    const lines = (byDay.get(`${d.truckId}:${d.day}`) ?? []).sort((a, b) =>
      a.jurisdiction < b.jurisdiction ? -1 : 1,
    );
    // A day with readings but no miles in any jurisdiction still gets a
    // line: those gap and jump days are what an auditor looks at first.
    for (const m of lines.length ? lines : [null]) {
      dayRows.push([
        unit(d.truckId),
        d.day,
        m?.jurisdiction ?? "",
        m?.miles ?? "",
        m?.estimatedMiles ?? "",
        d.miles,
        d.odometerMiles,
        d.odometerStart,
        d.odometerEnd,
        d.fixes,
        d.gaps,
        d.jumps,
      ]);
    }
  }
  entries.push({ name: "gps-days.csv", data: csv(dayRows) });

  const crossings = trucks.length
    ? await tx
        .select()
        .from(iftaCrossing)
        .where(and(inArray(iftaCrossing.truckId, trucks), between(iftaCrossing.day, from, to)))
        .orderBy(asc(iftaCrossing.truckId), asc(iftaCrossing.at))
    : [];
  entries.push({
    name: "crossings.csv",
    data: csv([
      ["truck", "day", "at", "from", "to", "latitude", "longitude", "odometer", "estimated"],
      ...crossings.map((c) => [
        unit(c.truckId),
        c.day,
        may.positions ? c.at.toISOString() : "",
        c.fromJurisdiction,
        c.toJurisdiction,
        may.positions ? c.lat.toFixed(4) : "",
        may.positions ? c.lng.toFixed(4) : "",
        c.odometer,
        c.estimated ? "yes" : "no",
      ]),
    ]),
  });

  const sheets = trucks.length
    ? await tx
        .select({
          id: iftaTripSheet.id,
          truckId: iftaTripSheet.truckId,
          startOn: iftaTripSheet.startOn,
          endOn: iftaTripSheet.endOn,
          origin: iftaTripSheet.origin,
          destination: iftaTripSheet.destination,
          route: iftaTripSheet.route,
          odometerStart: iftaTripSheet.odometerStart,
          odometerEnd: iftaTripSheet.odometerEnd,
          jurisdiction: iftaTripSheetLine.jurisdiction,
          miles: iftaTripSheetLine.miles,
          exemptMiles: iftaTripSheetLine.exemptMiles,
          exemptReason: iftaTripSheetLine.exemptReason,
        })
        .from(iftaTripSheet)
        .innerJoin(iftaTripSheetLine, eq(iftaTripSheetLine.sheetId, iftaTripSheet.id))
        .where(
          and(
            inArray(iftaTripSheet.truckId, trucks),
            isNull(iftaTripSheet.archivedAt),
            lte(iftaTripSheet.startOn, to),
            gte(iftaTripSheet.endOn, from),
          ),
        )
        .orderBy(asc(iftaTripSheet.startOn), asc(iftaTripSheetLine.position))
    : [];
  entries.push({
    name: "trip-sheets.csv",
    data: csv([
      [
        "sheet",
        "truck",
        "start_on",
        "end_on",
        "origin",
        "destination",
        "route",
        "odometer_start",
        "odometer_end",
        "jurisdiction",
        "miles",
        "exempt_miles",
        "exempt_reason",
      ],
      ...sheets.map((s) => [
        s.id,
        unit(s.truckId),
        s.startOn,
        s.endOn,
        s.origin,
        s.destination,
        s.route,
        s.odometerStart,
        s.odometerEnd,
        s.jurisdiction,
        s.miles,
        s.exemptMiles,
        s.exemptReason,
      ]),
    ]),
  });

  if (may.expenses) {
    // Which purchases the return counted, from its own warnings, so the file
    // adds up to the return's gallons.
    const warned = new Map<string, string[]>();
    for (const w of f.warnings)
      if (w.expenseId) warned.set(w.expenseId, [...(warned.get(w.expenseId) ?? []), w.code]);
    const LEFT_OUT = ["fuel_without_truck", "mixed_fuel", "fuel_without_quantity"];
    const counted = (e: { id: string; truckId: string | null; fuelType: string | null }) =>
      e.truckId !== null &&
      (e.fuelType === null || e.fuelType === "diesel" || e.fuelType === "gasoline") &&
      !(warned.get(e.id) ?? []).some((c) => LEFT_OUT.includes(c));
    const fuel = await tx
      .select({
        id: expense.id,
        truckId: expense.truckId,
        incurredOn: expense.incurredOn,
        vendor: expense.vendor,
        jurisdiction: expense.jurisdiction,
        fuelType: expense.fuelType,
        quantity: expense.quantity,
        unit: expense.unit,
        unitPrice: expense.unitPrice,
        amount: expense.amount,
        paymentRef: expense.paymentRef,
        status: expense.status,
      })
      .from(expense)
      .where(
        and(
          eq(expense.category, "fuel"),
          trucks.length
            ? or(inArray(expense.truckId, trucks), isNull(expense.truckId))
            : isNull(expense.truckId),
          inArray(expense.status, ["submitted", "approved"]),
          between(expense.incurredOn, from, to),
        ),
      )
      .orderBy(asc(expense.incurredOn), asc(expense.id));
    entries.push({
      name: "fuel.csv",
      data: csv([
        [
          "expense",
          "truck",
          "date",
          "seller",
          "jurisdiction",
          "fuel_type",
          "quantity",
          "unit",
          "unit_price",
          "amount",
          "payment_ref",
          "status",
          "in_return",
          "warnings",
        ],
        ...fuel.map((e) => [
          e.id,
          e.truckId ? unit(e.truckId) : "",
          e.incurredOn,
          e.vendor,
          e.jurisdiction,
          e.fuelType,
          e.quantity,
          e.unit,
          e.unitPrice,
          e.amount,
          e.paymentRef,
          e.status,
          counted(e) ? "yes" : "no",
          (warned.get(e.id) ?? []).join(" "),
        ]),
      ]),
    });
  }
  entries.push({
    name: "README.txt",
    data: [
      `IFTA audit package for ${f.quarter}${version === null ? " (draft)" : `, filed version ${version}`}.`,
      ...(version === null
        ? []
        : [
            `return.csv is the return as filed. The other files are the records as of ${new Date().toISOString().slice(0, 10)}:`,
            "a record changed after filing shows its current value (compare with the return's changed-since-filed view).",
          ]),
      "return.csv: the return. gps-days.csv: miles per truck, day and jurisdiction from GPS",
      "(a day with readings but no miles has a line with no jurisdiction).",
      "fuel.csv: in_return says whether the return counted the purchase; warnings names why not.",
      "crossings.csv: border crossings. trip-sheets.csv: distance records kept by hand.",
      may.expenses
        ? "fuel.csv: fuel purchases, DEF and other fuel included (receipts are documents linked to each expense)."
        : "fuel.csv: left out (needs expenses:read).",
      may.positions
        ? "Raw GPS readings per truck: GET /v1/ifta/trucks/{id}/positions.csv?quarter=."
        : "Crossing times and places, and raw GPS readings, need positions:read.",
      "",
    ].join("\r\n"),
  });
  return zip(entries, at);
}

// A truck's raw GPS readings in a quarter, in the fields IFTA's record
// rules name: date and time (UTC), latitude and longitude to 4 places,
// odometer. The quarter is the fleet's local days, as in gps-days.csv. Read
// in pages and yielded page by page, so the caller can stream it.
export async function* positionsCsv(db: Db, truckId: string, from: string, to: string, zone: string) {
  yield csv([
    ["truck_id", "recorded_at_utc", "latitude", "longitude", "odometer_miles", "speed_mph", "source"],
  ]);
  // A day either side in UTC covers every zone; localDay picks the quarter.
  const start = new Date(Date.parse(`${from}T00:00:00Z`) - 86_400_000);
  const end = new Date(Date.parse(`${to}T00:00:00Z`) + 2 * 86_400_000);
  type Cursor = { at: Date; id: number };
  let cursor = null as Cursor | null;
  for (;;) {
    const rows = await db
      .select({
        id: position.id,
        at: position.recordedAt,
        lat: position.lat,
        lng: position.lng,
        odometer: position.odometerMiles,
        speed: position.speedMph,
        source: position.source,
      })
      .from(position)
      .where(
        and(
          eq(position.truckId, truckId),
          cursor
            ? sql`(${position.recordedAt}, ${position.id}) > (${cursor.at.toISOString()}::timestamptz, ${cursor.id})`
            : gte(position.recordedAt, start),
          lt(position.recordedAt, end),
        ),
      )
      .orderBy(asc(position.recordedAt), asc(position.id))
      .limit(5000);
    if (!rows.length) return;
    const inQuarter = rows.filter((r) => {
      const d = localDay(r.at, zone);
      return d >= from && d <= to;
    });
    if (inQuarter.length)
      yield csv(
        inQuarter.map((r) => [
          truckId,
          r.at.toISOString(),
          r.lat.toFixed(4),
          r.lng.toFixed(4),
          r.odometer,
          r.speed,
          r.source,
        ]),
      );
    const last = rows.at(-1) as (typeof rows)[number];
    cursor = { at: last.at, id: Number(last.id) };
    if (rows.length < 5000) return;
  }
}
