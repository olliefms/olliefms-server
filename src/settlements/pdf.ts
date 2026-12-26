import type { Db } from "../db/client.js";
import { getBrand, logoBytes } from "../email/brand.js";
import { money, PdfWriter } from "../pdf/document.js";
import { FROM_PAY } from "../perDiem/statement.js";
import { settlementViewOf } from "../policy/settlements.js";
import type { SettlementRecord } from "./store.js";

// A settlement statement as a PDF (decision ST15): what the driver is shown,
// never the office's internal notes or held items. A draft prints as a draft.

const usDate = (day: string) => {
  const [y, m, d] = day.split("-");
  return `${m}/${d}/${y}`;
};

const LABEL: Record<string, string> = {
  trip_pay: "Trip pay",
  reimbursement: "Reimbursement",
  adjustment: "Adjustment",
  deduction: "Deduction",
  carried_balance: "Carried balance",
  expense_deduction: "Expense charged back",
  per_diem: "Per diem",
  per_diem_excess: "Per diem (taxable)",
  minimum_pay: "Minimum pay",
  minimum_pay_credit: "Minimum pay, earlier",
};

export const AWAY_LABEL: Record<string, string> = {
  leaving: "Left home",
  full: "Full day",
  returning: "Came home",
};

// What a top-up was worked out from: the line itself only names it.
function minimumText(detail: Record<string, unknown>): string {
  const miles = detail.basis === "miles";
  const n = (key: string) => Number(detail[key] ?? 0);
  const of = (key: string) => (miles ? `${n(key).toLocaleString("en-US")} miles` : money(n(key)));
  const missed = n("daysMissed");
  return [
    `Minimum ${of("minimum")}`,
    `counted ${of("counted")}`,
    ...(miles ? [`$${n("ratePerMile")} a mile`] : []),
    ...(missed ? [`${missed} day${missed === 1 ? "" : "s"} not available`] : []),
  ].join(", ");
}

export async function renderSettlementPdf(
  db: Pick<Db, "select">,
  row: SettlementRecord,
): Promise<Uint8Array> {
  const v = settlementViewOf(row);
  const brand = await getBrand(db);
  const logo = await logoBytes(db);
  const draft = v.approved === null;
  const title = draft ? "DRAFT STATEMENT" : "SETTLEMENT";
  const w = await PdfWriter.open(
    `${draft ? "Draft statement" : `Settlement ${v.number}`} - ${v.driverName}`,
    `${brand.name} settlement ${v.number ?? "(draft)"} for ${v.driverName}`,
    row.approvedAt ?? row.createdAt,
  );
  const facts: Array<[string, string]> = [];
  if (v.number) facts.push(["Statement", v.number]);
  facts.push(
    ["Period", `${usDate(v.periodStart)} - ${usDate(v.periodEnd)}`],
    ["Pay date", usDate(v.payDate)],
  );
  if (v.payment) facts.push(["Paid", `${usDate(v.payment.paidOn)} (${v.payment.method})`]);
  await w.header(
    { name: brand.name, logo: logo ? { bytes: logo.bytes, mediaType: logo.mediaType } : null },
    title,
    facts,
  );
  w.blocks(["Pay to", [v.driverName]]);
  if (draft) w.paragraph("Draft: not approved yet. Amounts can still change.");

  const rows: string[][] = [];
  for (const l of v.lines) {
    const due = l.due !== null && l.amount !== null && Math.abs(l.due) !== Math.abs(l.amount);
    rows.push([
      usDate(l.occurredOn),
      l.detail?.[FROM_PAY] ? "Trip pay" : (LABEL[l.kind] ?? l.kind),
      `${l.description}${due ? ` (due ${money(Math.abs(l.due ?? 0))})` : ""}`,
      l.amount === null ? "" : money(l.amount),
    ]);
    if (l.kind === "minimum_pay" && l.detail) rows.push(["", "", `  ${minimumText(l.detail)}`, ""]);
    if (l.kind === "minimum_pay_credit") {
      const trips = ((l.detail?.trips ?? []) as Array<Record<string, unknown>>).map((t) =>
        String(t.tripNumber),
      );
      if (trips.length)
        rows.push(["", "", `  For trip${trips.length === 1 ? "" : "s"} ${trips.join(", ")}`, ""]);
    }
    // The rated freight bill behind percent pay (ST15).
    const revenue = (l.detail?.loadRevenue ?? []) as Array<Record<string, unknown>>;
    for (const r of revenue) {
      // The figures are already the driver's share (loadRevenueOf).
      const mine = Number(r.revenue ?? 0) + Number(r.fuelSurcharge ?? 0) + Number(r.accessorial ?? 0);
      const share = Number(r.share ?? 1);
      const load = String(r.loadNumber ?? "");
      rows.push([
        "",
        "",
        share < 1 && share > 0
          ? `  Load ${load}: revenue ${money(mine / share)}, your ${(share * 100).toFixed(0)}% share ${money(mine)}`
          : `  Load ${load}: revenue ${money(mine)}`,
        "",
      ]);
    }
  }
  w.heading("Pay and deductions");
  w.table(
    [
      { label: "Date", width: 70 },
      { label: "Item", width: 96 },
      { label: "Description", width: 270 },
      { label: "Amount", width: 80, align: "right" },
    ],
    rows,
  );
  const sumOf = (pick: (l: (typeof v.lines)[number]) => boolean) =>
    v.lines.reduce((n, l) => (pick(l) ? n + Math.round((l.amount ?? 0) * 100) : n), 0) / 100;
  w.totals([
    ...(v.perDiem && v.perDiem.fromPay > 0
      ? ([
          [
            "Taxable trip pay",
            money(
              sumOf(
                (l) => (l.kind === "trip_pay" && l.driverId === v.driverId) || l.detail?.[FROM_PAY] === true,
              ),
            ),
          ],
        ] as Array<[string, string]>)
      : []),
    ["Earnings", money(v.earnings)],
    ...(v.perDiem && v.perDiem.taxFree > 0
      ? ([["Includes tax-free per diem", money(v.perDiem.taxFree)]] as Array<[string, string]>)
      : []),
    ["Deductions", money(-v.deductions)],
    ...(v.carriedOut > 0
      ? ([["Carried to next statement", money(v.carriedOut)]] as Array<[string, string]>)
      : []),
    ["Net pay", money(v.netPay)],
  ]);
  // Of every per diem line: trips sent different ways have lines of their own.
  const away = [
    ...new Map(
      v.lines
        .filter((l) => l.kind === "per_diem" || l.kind === "per_diem_excess")
        .flatMap((l) => (l.detail?.days ?? []) as Array<Record<string, unknown>>)
        .map((d) => [String(d.day), d] as const),
    ).values(),
  ].sort((a, b) => String(a.day).localeCompare(String(b.day)));
  if (away.length) {
    w.heading("Days away");
    w.table(
      [
        { label: "Date", width: 70 },
        { label: "Counts as", width: 126 },
        { label: "Night at", width: 240 },
        { label: "IRS limit", width: 80, align: "right" },
      ],
      away.map((d) => [
        usDate(String(d.day)),
        `${AWAY_LABEL[String(d.counts)] ?? ""} (${Number(d.share)}%)`,
        d.counts === "returning" ? "" : String(d.place ?? ""),
        money(Number(d.limit)),
      ]),
    );
  }
  if (v.skipped.length) {
    w.heading("Not taken this time");
    w.table(
      [
        { label: "Item", width: 166 },
        { label: "Description", width: 270 },
        { label: "Due", width: 80, align: "right" },
      ],
      v.skipped.map((l) => [LABEL[l.kind] ?? l.kind, l.description, money(Math.abs(l.due ?? 0))]),
    );
  }
  if (v.escrow.length) {
    w.heading("Escrow");
    w.table(
      [
        { label: "Account", width: 436 },
        { label: "Balance", width: 80, align: "right" },
      ],
      v.escrow.map((e) => [e.name, money(e.balance)]),
    );
  }
  if (v.driverNotes) {
    w.heading("Notes");
    w.paragraph(v.driverNotes);
  }
  return w.bytes();
}
