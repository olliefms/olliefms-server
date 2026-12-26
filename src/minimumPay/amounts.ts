import type { MinimumPayPer, MinimumPayWhenMissed } from "../db/schema/index.js";

// Minimum pay worked out, with no database (docs/design/minimum-pay.md).

const DAY_MS = 86_400_000;
const ms = (day: string) => Date.parse(`${day}T00:00:00Z`);
const iso = (at: number) => new Date(at).toISOString().slice(0, 10);
// Days from one to another, both counted; none when the second is earlier.
export const daysIn = (from: string, to: string) => Math.max(0, Math.round((ms(to) - ms(from)) / DAY_MS) + 1);
export const eachDay = (from: string, to: string) =>
  Array.from({ length: daysIn(from, to) }, (_, i) => iso(ms(from) + i * DAY_MS));
const later = (a: string, b: string) => (a > b ? a : b);
const earlier = (a: string, b: string) => (a < b ? a : b);
export const overlap = (a: Days, b: Days) => daysIn(later(a.first, b.first), earlier(a.last, b.last));

export type Days = { first: string; last: string };

export type Guarantee = {
  // Dollars or miles, for a week or for the whole pay period.
  value: number;
  per: MinimumPayPer;
  daysPerWeek: number;
  whenMissed: MinimumPayWhenMissed;
};

// What a period guarantees: the part of it the driver was employed, less the
// days they weren't available out of those they were to work.
export function minimumFor(
  g: Guarantee,
  period: Days,
  employed: { hiredOn: string | null; terminatedOn: string | null },
  daysMissed: number,
): { minimum: number; daysToWork: number } {
  const covered = daysIn(
    later(period.first, employed.hiredOn ?? period.first),
    earlier(period.last, employed.terminatedOn ?? period.last),
  );
  if (covered === 0) return { minimum: 0, daysToWork: 0 };
  const daysToWork = (g.daysPerWeek * covered) / 7;
  const full = (g.value * covered) / (g.per === "week" ? 7 : daysIn(period.first, period.last));
  const missed = Math.min(daysMissed, daysToWork);
  const share = missed === 0 ? 1 : g.whenMissed === "lose" ? 0 : (daysToWork - missed) / daysToWork;
  return { minimum: full * share, daysToWork };
}

export type EarlierTopUp = Days & {
  settlementId: string;
  number: string;
  // Of what it made up, in cents, what no later statement has given back.
  left: number;
};
export type PaidTrip = Days & {
  tripId: string;
  // What it pays, in cents.
  pay: number;
  // What it would have counted for on an earlier statement, in cents.
  worth: (settlementId: string) => number;
};
export type Credit = {
  settlementId: string;
  number: string;
  cents: number;
  trips: Array<{ tripId: string; cents: number }>;
};

// A trip paid now that was driven, all or part, in a period whose pay was made
// up: had it been paid then, that much less would have been. Each part of a
// trip counts towards one period only, so what is given back here no longer
// counts on this statement (`used`, a share of each trip).
export function creditsFor(
  topUps: EarlierTopUp[],
  trips: PaidTrip[],
): { credits: Credit[]; used: Map<string, number> } {
  const used = new Map<string, number>();
  const credits: Credit[] = [];
  for (const s of topUps) {
    const credit: Credit = { settlementId: s.settlementId, number: s.number, cents: 0, trips: [] };
    let left = s.left;
    for (const t of trips) {
      const part = overlap(s, t) / daysIn(t.first, t.last);
      const worth = t.worth(s.settlementId);
      if (left <= 0 || part <= 0 || worth <= 0 || t.pay <= 0) continue;
      const want = Math.min(left, worth * part);
      // Never more than that part of the trip pays.
      const cents = Math.round(Math.min(want, t.pay * part));
      if (cents <= 0) continue;
      used.set(t.tripId, (used.get(t.tripId) ?? 0) + want / worth);
      left -= cents;
      credit.cents += cents;
      credit.trips.push({ tripId: t.tripId, cents });
    }
    if (credit.cents > 0) credits.push(credit);
  }
  return { credits, used };
}
