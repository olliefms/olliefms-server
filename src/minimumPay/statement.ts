import { and, asc, eq, gte, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { driver, type MinimumPayBasis, settlement, settlementLine } from "../db/schema/index.js";
import { localDay } from "../ifta/distance.js";
import { payBases } from "../payPlans/resolve.js";
import { crewTrips } from "../perDiem/trips.js";
import type { DriverPayView } from "../policy/trips.js";
import {
  coveredDays,
  creditsFor,
  type Days,
  daysIn,
  type EarlierTopUp,
  eachDay,
  minimumFor,
  overlap,
  type PaidTrip,
} from "./amounts.js";
import { readTerms, type Terms } from "./terms.js";

// What minimum pay adds to a statement (docs/design/minimum-pay.md): a line
// making up what the driver's own work fell short of the minimum by, and one
// for each earlier line that a trip paid now makes too much of.

type Read = Pick<Tx, "select">;
type Kept = Pick<Terms, "basis" | "countsEmptyMiles" | "countsStopPay">;

export type MinimumPayWorked = {
  basis: MinimumPayBasis;
  // Dollars or miles, as the basis has it.
  minimum: number;
  counted: number;
  short: number;
  ratePerMile: number | null;
  topUp: number;
  // Taken back of earlier statements' top-ups.
  credited: number;
  daysToWork: number;
  daysMissed: number | null;
  daysWithoutTrip: string[];
  // Theirs and driven in the period, and on no statement yet: paid later.
  tripsToCome: string[];
  // Fewer days on a trip than a full week's, and nobody said how many were missed.
  needsReview: boolean;
  // Miles are short and there is no rate to pay them at.
  rateMissing: boolean;
};

export type OwnTrip = {
  tripId: string;
  tripNumber: string;
  on: string;
  cancelled: boolean;
  // At the driver's full rates, before per diem took from them.
  pay: DriverPayView;
};
type Line = {
  kind: "minimum_pay" | "minimum_pay_credit";
  occurredOn: string;
  description: string;
  amount: number;
  itemKey: string;
  detail: Record<string, unknown>;
};
type Frame = { id: string; driverId: string; periodStart: string; periodEnd: string };

const DAY_MS = 86_400_000;
const c = (n: number) => Math.round(n * 100);
const usd = (cents: number) =>
  `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const tenth = (n: number) => Math.round(n * 10) / 10;
const num = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 1 });

// What a trip counts for: dollars in cents, or miles. Null: not known yet.
function countOf(t: OwnTrip, k: Kept): number | null {
  if (k.basis === "miles") {
    const loaded = t.cancelled ? 0 : t.pay.loaded.miles;
    const empty = k.countsEmptyMiles ? (t.pay.deadhead.miles ?? (t.cancelled ? 0 : null)) : 0;
    return loaded === null || empty === null ? null : loaded + empty;
  }
  if (t.pay.total === null) return null;
  const stops = k.countsStopPay ? 0 : (t.pay.extraStops.amount ?? 0) + (t.pay.detention.amount ?? 0);
  return c(t.pay.total) - c(stops);
}

// The driver's rate per loaded mile, their own or their pay plan's.
async function mileRateOf(db: Read, driverId: string): Promise<number | null> {
  const [r] = await db.select({ own: driver.loadedRatePerMile }).from(driver).where(eq(driver.id, driverId));
  const theirs = (await payBases(db, [driverId])).get(driverId)?.rates?.loadedRatePerMile;
  // A driver not paid by the mile may have it at 0, which is no rate either.
  return Number(r?.own ?? theirs ?? 0) || null;
}

type Earlier = EarlierTopUp & {
  terms: Kept;
  rate: number | null;
  // Whether trips paid later give back of it, as its terms were then.
  gives: boolean;
};

// The approved statements that made this driver's pay up, in or after the
// period some day falls in, and what is left of each.
async function earlierTopUps(db: Read, s: Frame, since: string): Promise<Earlier[]> {
  const rows = await db
    .select({
      id: settlement.id,
      number: settlement.settlementNumber,
      amount: settlementLine.amount,
      detail: settlementLine.detail,
    })
    .from(settlementLine)
    .innerJoin(settlement, eq(settlement.id, settlementLine.settlementId))
    .where(
      and(
        eq(settlementLine.kind, "minimum_pay"),
        eq(settlementLine.driverId, s.driverId),
        isNotNull(settlement.approvedAt),
        gte(settlement.periodEnd, since),
      ),
    )
    .orderBy(asc(settlement.periodEnd));
  const open = rows.filter((r) => r.id !== s.id);
  if (!open.length) return [];
  const back = await db
    .select({
      of: sql<string>`${settlementLine.detail} ->> 'settlementId'`,
      amount: settlementLine.amount,
    })
    .from(settlementLine)
    .innerJoin(settlement, eq(settlement.id, settlementLine.settlementId))
    .where(
      and(
        eq(settlementLine.kind, "minimum_pay_credit"),
        eq(settlementLine.driverId, s.driverId),
        isNotNull(settlement.approvedAt),
        inArray(
          sql<string>`${settlementLine.detail} ->> 'settlementId'`,
          open.map((r) => r.id),
        ),
      ),
    );
  return open.map((r) => ({
    settlementId: r.id,
    number: r.number ?? "",
    first: r.detail?.coveredFrom as string,
    last: r.detail?.coveredTo as string,
    left:
      c(Number(r.amount)) + back.filter((b) => b.of === r.id).reduce((n, b) => n + c(Number(b.amount)), 0),
    terms: {
      basis: r.detail?.basis as MinimumPayBasis,
      countsEmptyMiles: r.detail?.countsEmptyMiles as boolean,
      countsStopPay: r.detail?.countsStopPay as boolean,
    },
    rate: (r.detail?.ratePerMile ?? null) as number | null,
    gives: r.detail?.creditsLaterTrips !== false,
  }));
}

export async function minimumPayOf(
  db: Read,
  s: Frame & { minimumPayDaysMissed?: string | null },
  given: {
    zone: string;
    // The driver's own trips on this statement, without what is held.
    trips: OwnTrip[];
    // Their other pay on it, in dollars.
    otherPay: number;
    bonuses: number;
    periodOf: (day: string) => Days;
  },
  now = new Date(),
): Promise<{
  lines: Line[];
  worked: MinimumPayWorked | null;
  // Trips on the statement with no miles, so what they count for isn't known.
  withoutMiles: string[];
}> {
  const terms = (await readTerms(db, { kind: "crew", id: s.driverId }))?.effective ?? null;
  const on = terms && terms.basis !== "none" && s.periodStart >= terms.startsOn ? terms : null;
  // Nothing made up before, and nothing to make up now: the usual case.
  if (!on) {
    const [any] = await db
      .select({ id: settlementLine.id })
      .from(settlementLine)
      .where(and(eq(settlementLine.kind, "minimum_pay"), eq(settlementLine.driverId, s.driverId)))
      .limit(1);
    if (!any) return { lines: [], worked: null, withoutMiles: [] };
  }

  // When each trip was driven, from its first stop to its last.
  const oldest = given.trips.reduce((d, t) => (t.on < d ? t.on : d), s.periodStart);
  const crew = await crewTrips(db, s.driverId, new Date(Date.parse(`${oldest}T00:00:00Z`) - 2 * DAY_MS), now);
  const spans = crew.flatMap((t) =>
    t.began === null
      ? []
      : [
          {
            id: t.id,
            present: t.present,
            // The last day it fills: none when it was called off before it got
            // anywhere, and one nobody closed doesn't fill weeks.
            fills:
              t.lastStopAt === null
                ? null
                : localDay(new Date(t.open ? Math.min(t.to, t.lastStopAt + 7 * DAY_MS) : t.to), given.zone),
            first: localDay(new Date(t.began), given.zone),
            last: localDay(new Date(t.to), given.zone),
          },
        ],
  );
  const driven = (t: OwnTrip) => {
    const span = spans.find((x) => x.id === t.tripId);
    return { first: span && span.first < t.on ? span.first : t.on, last: t.on };
  };

  const days = given.trips.map((t) => ({ trip: t, ...driven(t) }));
  const since = days.reduce((d, t) => (t.first < d ? t.first : d), s.periodStart);
  const topUps = await earlierTopUps(db, s, since);
  const giving = topUps.filter((x) => x.gives);
  const paid: PaidTrip[] = days
    .filter((t) => t.trip.pay.total !== null)
    .map(({ trip, first, last }) => ({
      tripId: trip.tripId,
      first,
      last,
      pay: c(trip.pay.total as number),
      worth: (id) => {
        const from = giving.find((x) => x.settlementId === id);
        const n = from ? countOf(trip, from.terms) : null;
        if (!from || n === null) return 0;
        return from.terms.basis === "miles" ? n * (from.rate ?? 0) * 100 : n;
      },
    }));
  const withoutMiles = days
    .filter(({ trip, ...span }) =>
      giving.some(
        (x) =>
          x.left > 0 && x.terms.basis === "miles" && overlap(x, span) > 0 && countOf(trip, x.terms) === null,
      ),
    )
    .map((t) => t.trip.tripId);
  const credits = creditsFor(giving, paid);
  const numberOf = (id: string) => given.trips.find((t) => t.tripId === id)?.tripNumber ?? "";
  const lines: Line[] = credits.map((k) => ({
    kind: "minimum_pay_credit",
    occurredOn: s.periodStart,
    description: `Minimum pay already paid on ${k.number} for trip${k.trips.length === 1 ? "" : "s"} ${k.trips
      .map((t) => numberOf(t.tripId))
      .join(", ")}`,
    amount: -k.cents / 100,
    itemKey: "",
    detail: {
      settlementId: k.settlementId,
      settlementNumber: k.number,
      trips: k.trips.map((t) => ({
        tripId: t.tripId,
        tripNumber: numberOf(t.tripId),
        amount: t.cents / 100,
      })),
    },
  }));
  const credited = credits.reduce((n, k) => n + k.cents, 0) / 100;
  if (!on) return { lines, worked: null, withoutMiles };

  const [d] = await db
    .select({ hiredOn: driver.hiredOn, terminatedOn: driver.terminatedOn })
    .from(driver)
    .where(eq(driver.id, s.driverId));
  // Paid up to the last statement with anything of theirs on it, that of
  // whoever they settled through included.
  const [last] = await db
    .select({ end: sql<string | null>`max(${settlement.periodEnd})::text` })
    .from(settlement)
    .where(
      and(
        or(
          eq(settlement.driverId, s.driverId),
          inArray(
            settlement.id,
            db
              .select({ id: settlementLine.settlementId })
              .from(settlementLine)
              .where(eq(settlementLine.driverId, s.driverId)),
          ),
        ),
        isNotNull(settlement.approvedAt),
        ne(settlement.id, s.id),
      ),
    );
  const period = { first: s.periodStart, last: s.periodEnd };
  const covered = coveredDays(
    period,
    { hiredOn: d?.hiredOn ?? null, terminatedOn: d?.terminatedOn ?? null },
    last?.end ?? null,
  );
  const daysMissed = s.minimumPayDaysMissed == null ? null : Number(s.minimumPayDaysMissed);
  const miles = on.basis === "miles";
  const { minimum: exact, daysToWork } = minimumFor(
    { value: miles ? (on.miles as number) : c(on.amount as number), ...on },
    covered,
    daysMissed ?? 0,
    given.periodOf,
  );
  const minimum = miles ? tenth(exact) : Math.round(exact);

  // Pay goes by the trip and a minimum by the days: the part of a trip driven
  // before this statement's days belongs to theirs, and gave back above. Where
  // pay was made up then, the terms of that time say whether it did.
  const share = (t: Days) => {
    if (!covered) return 1;
    const counts = eachDay(t.first, t.last).filter((day) => {
      if (day >= covered.first) return true;
      const then = topUps.find((x) => x.first <= day && day <= x.last);
      return !(then ? then.gives : on.creditsLaterTrips);
    });
    return counts.length / daysIn(t.first, t.last);
  };
  let known = true;
  let sum = 0;
  for (const t of days) {
    const n = countOf(t.trip, on);
    if (n === null) {
      known = false;
      if (miles) withoutMiles.push(t.trip.tripId);
      continue;
    }
    sum += n * share(t);
  }
  if (!miles) {
    if (on.countsOtherPay) sum += c(given.otherPay);
    if (on.countsBonuses) sum += c(given.bonuses);
  }
  const counted = miles ? tenth(sum) : Math.round(sum);
  const short = known ? Math.max(0, miles ? tenth(minimum - counted) : minimum - counted) : 0;
  const rate = miles ? (on.ratePerMile ?? (await mileRateOf(db, s.driverId))) : null;
  const topUp = miles ? Math.round(short * (rate ?? 0) * 100) : short;

  const inPeriod = spans.filter((t) => t.first <= s.periodEnd && t.last >= s.periodStart);
  const withTrip = new Set([
    ...inPeriod.flatMap((t) => (t.fills === null ? [] : eachDay(t.first, t.fills))),
    ...given.trips.filter((t) => !t.cancelled || t.pay.total !== 0).map((t) => t.on),
  ]);
  const theirs = covered ? eachDay(covered.first, covered.last) : [];
  const daysWithoutTrip = theirs.filter((day) => !withTrip.has(day));
  const worked = theirs.length - daysWithoutTrip.length;
  const elsewhere = inPeriod.filter((t) => t.present && !given.trips.some((x) => x.tripId === t.id));
  const settled = elsewhere.length
    ? await db
        .select({ tripId: settlementLine.tripId })
        .from(settlementLine)
        .where(
          and(
            eq(settlementLine.driverId, s.driverId),
            inArray(
              settlementLine.tripId,
              elsewhere.map((t) => t.id),
            ),
          ),
        )
    : [];
  const out = (n: number) => (miles ? n : n / 100);
  const result: MinimumPayWorked = {
    basis: on.basis,
    minimum: out(minimum),
    counted: out(counted),
    short: out(short),
    ratePerMile: rate,
    topUp: topUp / 100,
    credited,
    daysToWork: tenth(daysToWork),
    daysMissed,
    daysWithoutTrip,
    tripsToCome: elsewhere.filter((t) => !settled.some((x) => x.tripId === t.id)).map((t) => t.id),
    needsReview: short > 0 && daysMissed === null && worked < Math.max(1, Math.floor(daysToWork)),
    rateMissing: miles && short > 0 && rate === null,
  };
  if (topUp > 0) {
    const missed = daysMissed ? `, ${num(daysMissed)} day${daysMissed === 1 ? "" : "s"} not available` : "";
    const { from: _, ...frozen } = on;
    lines.push({
      kind: "minimum_pay",
      occurredOn: s.periodEnd,
      description: miles
        ? `Minimum of ${num(minimum)} miles${missed}: ${num(counted)} counted, ${num(short)} short at $${String(rate)} a mile`
        : `Minimum pay of ${usd(minimum)}${missed}: ${usd(counted)} counted`,
      amount: topUp / 100,
      itemKey: "",
      detail: {
        ...frozen,
        ...result,
        coveredFrom: covered?.first,
        coveredTo: covered?.last,
        terms: on.from,
        value: on.miles ?? on.amount,
        ratePerMile: rate,
      },
    });
  }
  return { lines, worked: result, withoutMiles };
}
