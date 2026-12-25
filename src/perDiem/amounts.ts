import type { AwayCorrection, AwayKind } from "../db/schema/index.js";
import { US_STATES } from "../ifta/jurisdictions.js";

// What per diem comes to, and how much of it the IRS lets a company pay
// tax-free (docs/design/per-diem.md). No database here.

// The special meal and incidental rates for the transportation industry
// (section 5 of the IRS notice named). They change on October 1 when they
// change at all; add the new ones on top. The last ones known go on until then.
export const IRS_RATES: ReadonlyArray<{ from: string; us: number; outside: number; notice: string }> = [
  { from: "2026-10-01", us: 80, outside: 86, notice: "Notice 2026-60" },
  { from: "2025-10-01", us: 80, outside: 86, notice: "Notice 2025-54" },
];
const OUTSIDE_CONUS = new Set(["AK", "HI"]);

// In cents, for a whole day. Not known where: the lower one.
export function irsRate(day: string, jurisdiction: string | null): number {
  const r = IRS_RATES.find((x) => x.from <= day) ?? (IRS_RATES.at(-1) as (typeof IRS_RATES)[number]);
  const outside = jurisdiction !== null && (!US_STATES.has(jurisdiction) || OUTSIDE_CONUS.has(jurisdiction));
  return (outside ? r.outside : r.us) * 100;
}

// The part of a day the IRS's own method takes for the first and last day.
const IRS_PARTIAL = 75;

export type Shares = { leaving: number; returning: number };
export const shareOf = (kind: AwayKind, s: Shares) => (kind === "full" ? 100 : s[kind]);

export const countsAs = (d: {
  found: AwayKind | null;
  correction: AwayCorrection | null;
}): AwayKind | null => (d.correction === null ? d.found : d.correction === "none" ? null : d.correction);

export type PaidDay = { day: string; kind: AwayKind; jurisdiction: string | null };

const part = (cents: number, share: number) => Math.round((cents * share) / 100);

// Per day: each day's share of the daily amount, and of the IRS rate. The same
// share for both is a method applied alike to every trip, which is what the
// IRS asks of one that is not its own (Rev. Proc. 2019-48, 6.04).
export function perDay(days: PaidDay[], dailyCents: number, shares: Shares) {
  const rows = days.map((d) => {
    const share = shareOf(d.kind, shares);
    return {
      ...d,
      share,
      paid: part(dailyCents, share),
      limit: part(irsRate(d.day, d.jurisdiction), share),
    };
  });
  return split(
    rows,
    rows.reduce((n, r) => n + r.paid, 0),
  );
}

// Per mile: the miles' amount against the days they took, with the IRS's own
// part for the first and last.
export function perMile(days: PaidDay[], paidMiles: number, perMileDollars: number) {
  const rows = days.map((d) => {
    const share = d.kind === "full" ? 100 : IRS_PARTIAL;
    return { ...d, share, limit: part(irsRate(d.day, d.jurisdiction), share) };
  });
  return split(rows, Math.round(Number((paidMiles * perMileDollars * 100).toFixed(4))));
}

function split<R extends { limit: number }>(rows: R[], total: number) {
  const limit = rows.reduce((n, r) => n + r.limit, 0);
  const taxFree = Math.min(total, limit);
  return { rows, total, limit, taxFree, excess: total - taxFree };
}
