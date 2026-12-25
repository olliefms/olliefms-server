import { and, asc, eq, isNull, lte, or } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { driver, driverAwayDay, type PerDiemMethod, type SettlementLineKind } from "../db/schema/index.js";
import { localDay } from "../ifta/distance.js";
import type { TripRecord } from "../trips/store.js";
import { countsAs, type PaidDay, perDay, perMile } from "./amounts.js";
import { perDiemOn, termsFor } from "./terms.js";
import { crewTrips } from "./trips.js";

// Per diem on a pay statement (docs/design/per-diem.md): one line up to the
// IRS limit and, when it comes to more, one for the rest, which is pay. For the
// statement's own driver, and only a company driver: money paid to a contractor
// is income to them whatever it is called.

type Line = {
  kind: SettlementLineKind;
  occurredOn: string;
  description: string;
  amount: number;
  itemKey: string;
  detail: Record<string, unknown>;
};
export type PerDiemWorked = {
  method: PerDiemMethod;
  // Dollars: paid tax-free, and what is over the limit.
  taxFree: number;
  overLimit: number;
  // The days approval marks as on the statement.
  claims: string[];
  // Days somebody has to look at first.
  toReview: string[];
  // No home place with coordinates, so no days can be counted.
  homeMissing: boolean;
  // The terms name a method and no amount, or no first day.
  termsIncomplete: boolean;
  // Trips paid per mile whose last day is not over: their days aren't known yet.
  notOver: string[];
  withoutMiles: string[];
};

type Given = {
  zone: string;
  // The driver's trips on the statement, those held over left out.
  trips: TripRecord[];
  // Their trips on earlier statements.
  settledTrips: ReadonlySet<string>;
  held: boolean;
};

const dollars = (cents: number) => cents / 100;
const DAY_MS = 86_400_000;
const nextDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
const daysBetween = (first: string, last: string) => {
  const out: string[] = [];
  for (let d = first; d <= last; d = nextDay(d)) out.push(d);
  return out;
};

export async function perDiemOf(
  db: Pick<Tx, "select">,
  s: { id: string; driverId: string; periodEnd: string },
  given: Given,
  now = new Date(),
): Promise<{ lines: Line[]; worked: PerDiemWorked }> {
  const worked: PerDiemWorked = {
    method: "none",
    taxFree: 0,
    overLimit: 0,
    claims: [],
    toReview: [],
    homeMissing: false,
    termsIncomplete: false,
    notOver: [],
    withoutMiles: [],
  };
  const nothing = { lines: [], worked };
  if (!(await perDiemOn(db))) return nothing;
  const rows = await db
    .select()
    .from(driverAwayDay)
    .where(
      and(
        eq(driverAwayDay.driverId, s.driverId),
        lte(driverAwayDay.day, s.periodEnd),
        // Its own too: a server from before per diem reopens a statement and
        // leaves them.
        or(isNull(driverAwayDay.settlementId), eq(driverAwayDay.settlementId, s.id)),
      ),
    )
    .orderBy(asc(driverAwayDay.day));
  const [who] = await db
    .select({ classification: driver.classification, through: driver.settlesThroughDriverId })
    .from(driver)
    .where(eq(driver.id, s.driverId));
  const crew = (await termsFor(db, [s.driverId])).get(s.driverId);
  if (!who || !crew) return nothing;
  const { terms, homes } = crew;
  if (terms.method === "none" || who.classification !== "company" || who.through !== null) {
    // Closed with the statement, paying nothing: per diem switched on for them
    // later doesn't reach back over what is settled.
    worked.claims = rows.map((r) => r.day);
    return nothing;
  }
  worked.method = terms.method;
  worked.homeMissing = homes.length === 0;
  const amount = terms.method === "per_day" ? terms.dailyAmount : terms.amountPerMile;
  const from = terms.startsOn;
  if (amount === null || from === null) {
    worked.termsIncomplete = true;
    return nothing;
  }
  const due = rows.filter((r) => r.day >= from);
  const asPaid = (list: typeof due): PaidDay[] =>
    list.flatMap((r) => {
      const kind = countsAs(r);
      return kind ? [{ day: r.day, kind, jurisdiction: r.jurisdiction }] : [];
    });
  const review = (list: typeof due) =>
    list.filter((r) => r.unclear && r.correction === null).map((r) => r.day);
  const placeOf = new Map(rows.map((r) => [r.day, { place: r.place, tripId: r.tripId }]));
  const dayDetail = <R extends PaidDay & { share: number; limit: number; paid?: number }>(r: R) => ({
    day: r.day,
    counts: r.kind,
    share: r.share,
    ...(r.paid === undefined ? {} : { amount: dollars(r.paid) }),
    limit: dollars(r.limit),
    ...placeOf.get(r.day),
    jurisdiction: r.jurisdiction,
  });
  const linesFor = (
    r: { total: number; taxFree: number; excess: number; limit: number },
    what: string,
    itemKey: string,
    detail: Record<string, unknown>,
  ): Line[] => {
    worked.taxFree = given.held && itemKey ? 0 : dollars(r.taxFree);
    worked.overLimit = given.held && itemKey ? 0 : dollars(r.excess);
    const base = { occurredOn: s.periodEnd, itemKey, detail: { ...detail, irsLimit: dollars(r.limit) } };
    return [
      ...(r.taxFree > 0
        ? [
            {
              ...base,
              kind: "per_diem" as const,
              description: `Per diem, ${what}`,
              amount: dollars(r.taxFree),
            },
          ]
        : []),
      ...(r.excess > 0
        ? [
            {
              ...base,
              kind: "per_diem_excess" as const,
              description: `Per diem over the IRS limit of $${dollars(r.limit).toFixed(2)}, taxable`,
              amount: dollars(r.excess),
            },
          ]
        : []),
    ];
  };
  const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

  if (terms.method === "per_day") {
    const paid = asPaid(due);
    if (!given.held) {
      worked.claims = due.map((r) => r.day);
      worked.toReview = review(due);
    }
    const r = perDay(paid, Math.round(amount * 100), {
      leaving: terms.leavingShare,
      returning: terms.returningShare,
    });
    const units = r.rows.reduce((n, x) => n + x.share, 0) / 100;
    const lines = linesFor(
      r,
      `${plural(paid.length, "day")} away paid as ${units} at $${amount.toFixed(2)}`,
      `per_diem:${s.driverId}`,
      { method: "per_day", dailyAmount: terms.dailyAmount, days: r.rows.map(dayDetail) },
    );
    return { lines, worked };
  }

  // Per mile. Its amount goes with its trips, so it is held by holding them.
  const included = given.trips.filter((t) => t.completedAt !== null && t.cancelledAt === null);
  if (!included.length) return { lines: [], worked };
  const oldest = new Date(
    Math.min(
      // One dispatched on paper after it was driven ended before that.
      ...included.map((t) => (t.deliveredAt ?? t.completedAt ?? now).getTime()),
      ...rows.map((r) => r.awayFrom.getTime()),
    ) - DAY_MS,
  );
  // By when they began: one dispatched ahead has nothing to do with the days until then.
  const spans = (await crewTrips(db, s.driverId, oldest, now)).flatMap((t) =>
    t.present && t.began !== null
      ? [
          {
            id: t.id,
            first: localDay(new Date(t.began), given.zone),
            last: localDay(new Date(t.to), given.zone),
          },
        ]
      : [],
  );
  const holds = (t: { first: string; last: string }, day: string) => t.first <= day && day <= t.last;
  const ours = spans.filter((t) => included.some((x) => x.id === t.id));
  // Theirs to come: held over, still running, or after this period.
  const later = spans.filter((t) => !ours.includes(t) && !given.settledTrips.has(t.id));
  const claimed = due.filter((r) => ours.some((t) => holds(t, r.day)) || !later.some((t) => holds(t, r.day)));
  // Every day away, those an earlier statement paid too.
  const all = await db
    .select()
    .from(driverAwayDay)
    .where(eq(driverAwayDay.driverId, s.driverId))
    .orderBy(asc(driverAwayDay.day));
  const today = localDay(now, given.zone);
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
  const tripDetail: Array<Record<string, unknown>> = [];
  let paidMiles = 0;
  const reviewed = new Set<string>();
  for (const t of included) {
    const span = ours.find((x) => x.id === t.id);
    if (!span) continue;
    const out = (day: string) => all.some((r) => r.day === day && countsAs(r) !== null);
    if (span.last >= today && (span.first < today || out(yesterday))) worked.notOver.push(t.id);
    const during = all.filter((r) => holds(span, r.day));
    for (const day of review(
      during.filter((r) => (r.settlementId === null || r.settlementId === s.id) && r.day >= from),
    ))
      reviewed.add(day);
    if (!during.some((r) => countsAs(r) !== null)) continue;
    if (t.loadedMiles === null || t.deadheadMiles === null) {
      worked.withoutMiles.push(t.id);
      continue;
    }
    // Days before per diem began, or paid by the day before the company
    // changed to miles, take their part of the trip's miles off.
    const days = daysBetween(span.first, span.last);
    const gone = days.filter(
      (day) =>
        day < from ||
        during.some((r) => r.day === day && r.settledMethod === "per_day" && r.settlementId !== s.id),
    ).length;
    const miles = Number(t.loadedMiles) + Number(t.deadheadMiles);
    const mine = Math.round(((miles * (days.length - gone)) / days.length) * 10) / 10;
    paidMiles += mine;
    tripDetail.push({ tripId: t.id, tripNumber: t.tripNumber, miles, paidMiles: mine });
  }
  for (const day of review(claimed)) reviewed.add(day);
  worked.toReview = [...reviewed].sort();
  if (!tripDetail.length) {
    // No nights on these trips: nothing to pay, so nothing to look at.
    if (!worked.withoutMiles.length) worked.toReview = [];
    return { lines: [], worked };
  }
  worked.claims = claimed.map((r) => r.day);
  const r = perMile(asPaid(claimed), paidMiles, amount);
  const rounded = Math.round(paidMiles * 10) / 10;
  const lines = linesFor(
    r,
    `${rounded.toLocaleString("en-US")} miles at $${amount.toFixed(4).replace(/0{1,2}$/, "")}`,
    "",
    {
      method: "per_mile",
      amountPerMile: terms.amountPerMile,
      miles: rounded,
      trips: tripDetail,
      days: r.rows.map(dayDetail),
    },
  );
  return { lines, worked };
}
