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

// The days of a period a guarantee covers: those the driver was employed and
// that no earlier statement was for.
export function coveredDays(
  period: Days,
  d: { hiredOn: string | null; terminatedOn: string | null },
  settledTo: string | null,
): Days | null {
  const first = [d.hiredOn, settledTo && iso(ms(settledTo) + DAY_MS)].reduce<string>(
    (a, b) => (b ? later(a, b) : a),
    period.first,
  );
  const last = earlier(period.last, d.terminatedOn ?? period.last);
  return first <= last ? { first, last } : null;
}

// What a period guarantees: the part of it that is covered, less the
// days they weren't available out of those they were to work.
export function minimumFor(
  g: Guarantee,
  // The days that are theirs to be guaranteed; null: none.
  covered: Days | null,
  daysMissed: number,
  // The pay period a day is in on the driver's schedule. A statement for other
  // days, such as one off the schedule, guarantees its share of that period.
  periodOf: (day: string) => Days,
): { minimum: number; daysToWork: number } {
  if (!covered) return { minimum: 0, daysToWork: 0 };
  const days = daysIn(covered.first, covered.last);
  const daysToWork = (g.daysPerWeek * days) / 7;
  const lengthOf = (day: string) => {
    const p = periodOf(day);
    return daysIn(p.first, p.last);
  };
  const share =
    g.per === "week"
      ? days / 7
      : eachDay(covered.first, covered.last).reduce((n, d) => n + 1 / lengthOf(d), 0);
  const missed = Math.min(daysMissed, daysToWork);
  const kept = missed === 0 ? 1 : g.whenMissed === "lose" ? 0 : (daysToWork - missed) / daysToWork;
  return { minimum: g.value * share * kept, daysToWork };
}

// Its days are those it guaranteed, not its whole period.
export type EarlierTopUp = Days & {
  settlementId: string;
  number: string;
  // Of what it made up, in cents, what no later statement has given back.
  left: number;
};
export type PaidTrip = Days & {
  tripId: string;
  // What it pays at the full rates, in cents.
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
// up: had it been paid then, that much less would have been.
export function creditsFor(topUps: EarlierTopUp[], trips: PaidTrip[]): Credit[] {
  const credits: Credit[] = [];
  for (const s of topUps) {
    const credit: Credit = { settlementId: s.settlementId, number: s.number, cents: 0, trips: [] };
    let left = s.left;
    for (const t of trips) {
      const part = overlap(s, t) / daysIn(t.first, t.last);
      // Never more than that part of the trip pays at the full rates.
      const cents = Math.round(Math.min(left, t.worth(s.settlementId) * part, t.pay * part));
      if (cents <= 0) continue;
      left -= cents;
      credit.cents += cents;
      credit.trips.push({ tripId: t.tripId, cents });
    }
    if (credit.cents > 0) credits.push(credit);
  }
  return credits;
}
