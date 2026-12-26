import { and, asc, eq, inArray, isNotNull, or } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import {
  driver,
  driverAwayDay,
  type PerDiemFunding,
  type PerDiemMethod,
  type SettlementLineKind,
  settlement,
  settlementLine,
  trip,
  tripPaySnapshot,
} from "../db/schema/index.js";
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
  // Out of a fixed total: what the pay for trips came down by.
  fromPay: number;
  // Days away that wait for the pay of their trip.
  waiting: string[];
};
// The line that takes it off the pay names it in its detail.
export const FROM_PAY = "perDiemFromPay";

type Given = {
  zone: string;
  // The driver's trips on the statement, those held over left out.
  trips: TripRecord[];
  // Their trips on earlier statements, with the percent of their rates paid
  // there (null: all).
  settledTrips: ReadonlyMap<string, number | null>;
  held: boolean;
  // Cents each of their trips on the statement comes to.
  tripPay: ReadonlyMap<string, number>;
};

const dollars = (cents: number) => cents / 100;
const DAY_MS = 86_400_000;
const nextDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
const daysBetween = (first: string, last: string) => {
  const out: string[] = [];
  for (let d = first; d <= last; d = nextDay(d)) out.push(d);
  return out;
};

// How a trip pays per diem: as it was dispatched, whatever the company has
// chosen since, so a change never mixes one trip's wages with another way's per
// diem. unpaid: sent at the full rates to a driver not on per diem, who now has
// it beside a lower rate.
type Way = PerDiemFunding | "unpaid";
function wayOf(sent: string | null, now: PerDiemFunding): Way {
  // From before it was kept: per diem was only ever on top.
  if (sent === null) return "on_top";
  if (sent === "none") return now === "lower_rate" ? "unpaid" : now;
  return sent as PerDiemFunding;
}

// Of these trips, those the driver is still on, and how they were sent. One
// from before that was kept and before their per diem began was sent without.
async function standing(
  db: Pick<Tx, "select">,
  driverId: string,
  tripIds: string[],
  began: { on: string | null; zone: string },
) {
  const ids = [...new Set(tripIds)];
  if (!ids.length) return new Map<string, string | null>();
  const rows = await db
    .select({ id: tripPaySnapshot.tripId, sent: tripPaySnapshot.perDiemFunding, at: trip.dispatchedAt })
    .from(tripPaySnapshot)
    .innerJoin(trip, eq(trip.id, tripPaySnapshot.tripId))
    .where(and(inArray(tripPaySnapshot.tripId, ids), eq(tripPaySnapshot.driverId, driverId)));
  return new Map(
    rows.map((x) => {
      const early = x.at !== null && began.on !== null && localDay(x.at, began.zone) < began.on;
      return [x.id, x.sent ?? (early ? "none" : null)];
    }),
  );
}

// The trip each day goes with. One that names none, or one the driver was taken
// off, goes with the day before it, else after it, in the same time away: the
// drive home after a last delivery is paid as the trip was.
export function tripsOf(
  days: Array<{ day: string; tripId: string | null } & Parameters<typeof countsAs>[0]>,
  stands: ReadonlyMap<string, unknown>,
): Map<string, string> {
  const out = new Map<string, string>();
  const away = days.filter((d) => countsAs(d) !== null);
  for (const d of days) if (d.tripId !== null && stands.has(d.tripId)) out.set(d.day, d.tripId);
  const spread = (list: typeof away, next: (a: string, b: string) => boolean) => {
    for (const [i, d] of list.entries()) {
      const before = list[i - 1];
      const trip = before && next(before.day, d.day) ? out.get(before.day) : undefined;
      if (trip && !out.has(d.day)) out.set(d.day, trip);
    }
  };
  spread(away, (a, b) => nextDay(a) === b);
  spread([...away].reverse(), (a, b) => nextDay(b) === a);
  return out;
}

// The days a statement to that day closes for a driver it pays no per diem: not
// those of a trip still to be paid, which may yet pay a lower rate and per diem
// beside it.
export async function daysToClose(
  db: Pick<Tx, "select">,
  driverId: string,
  s: { id: string; periodEnd: string },
): Promise<string[]> {
  const all = await db.select().from(driverAwayDay).where(eq(driverAwayDay.driverId, driverId));
  all.sort((a, b) => a.day.localeCompare(b.day));
  const ids = all.flatMap((r) => (r.tripId ? [r.tripId] : []));
  const stands = await standing(db, driverId, ids, { on: null, zone: "UTC" });
  const paid = ids.length
    ? await db
        .select({ tripId: settlementLine.tripId })
        .from(settlementLine)
        .innerJoin(settlement, eq(settlement.id, settlementLine.settlementId))
        .where(
          and(
            inArray(settlementLine.tripId, ids),
            eq(settlementLine.driverId, driverId),
            or(eq(settlement.id, s.id), isNotNull(settlement.approvedAt)),
          ),
        )
    : [];
  const trips = tripsOf(all, stands);
  return all
    .filter((r) => {
      const id = trips.get(r.day);
      const toCome = id && stands.get(id) === "lower_rate" && !paid.some((p) => p.tripId === id);
      return r.day <= s.periodEnd && r.settlementId === null && !toCome;
    })
    .map((r) => r.day);
}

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
    fromPay: 0,
    waiting: [],
  };
  const nothing = { lines: [], worked };
  if (!(await perDiemOn(db))) return nothing;
  // Every day away, those an earlier statement paid too.
  const all = await db
    .select()
    .from(driverAwayDay)
    .where(eq(driverAwayDay.driverId, s.driverId))
    .orderBy(asc(driverAwayDay.day));
  // Its own too: a server from before per diem reopens a statement and leaves them.
  const rows = all.filter(
    (r) => r.day <= s.periodEnd && (r.settlementId === null || r.settlementId === s.id),
  );
  const [who] = await db
    .select({ classification: driver.classification, through: driver.settlesThroughDriverId })
    .from(driver)
    .where(eq(driver.id, s.driverId));
  const crew = (await termsFor(db, [s.driverId])).get(s.driverId);
  if (!who || !crew) return nothing;
  const { terms, homes } = crew;
  const stands = await standing(
    db,
    s.driverId,
    [...all.flatMap((r) => (r.tripId ? [r.tripId] : [])), ...given.trips.map((t) => t.id)],
    { on: terms.startsOn, zone: given.zone },
  );
  const trips = tripsOf(all, stands);
  const ready = new Set([...given.trips.map((t) => t.id), ...given.settledTrips.keys()]);
  // Sent at a lower rate, and its pay on no statement yet.
  const lowerToCome = (tripId: string | null) =>
    tripId !== null && stands.get(tripId) === "lower_rate" && !ready.has(tripId);
  if (terms.method === "none" || who.classification !== "company" || who.through !== null) {
    // Closed with the statement, paying nothing: per diem switched on for them
    // later doesn't reach back over what is settled. Days of a trip still to be
    // paid stay with it: it may yet pay the lower rate.
    worked.claims = rows.filter((r) => !lowerToCome(trips.get(r.day) ?? null)).map((r) => r.day);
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
  const tripOf = (r: { day: string }) => trips.get(r.day) ?? null;
  const way = (tripId: string | null): Way => {
    if (tripId === null || !stands.has(tripId)) return terms.funding;
    // Settled at the full rates while the driver was off per diem.
    if (stands.get(tripId) === "lower_rate" && given.settledTrips.get(tripId) === null) return "unpaid";
    return wayOf(stands.get(tripId) ?? null, terms.funding);
  };
  // The pay a fixed total takes per diem from, in cents.
  const pool = Math.max(
    0,
    given.trips.reduce((n, t) => (way(t.id) === "from_total" ? n + (given.tripPay.get(t.id) ?? 0) : n), 0),
  );
  // Wages and per diem of a trip go together, or the per diem after: a driver
  // who leaves in between is paid the full rates. A fixed total needs pay to
  // take it from as well.
  const waits = (tripId: string | null) =>
    lowerToCome(tripId) ||
    (way(tripId) === "from_total" &&
      (pool === 0 || (tripId !== null && stands.has(tripId) && !ready.has(tripId))));
  // A trip paid at the lower rate has its per diem, even when the driver was
  // taken off since and is back from a later day.
  const begun = (day: string, tripId: string | null) =>
    day >= from || (tripId !== null && stands.get(tripId) === "lower_rate" && way(tripId) !== "unpaid");
  const earned = rows.filter((r) => begun(r.day, tripOf(r)));
  const open = earned.filter((r) => !waits(tripOf(r)));
  worked.waiting = earned.filter((r) => waits(tripOf(r)) && countsAs(r) !== null).map((r) => r.day);
  const due = open.filter((r) => way(tripOf(r)) !== "unpaid");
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
    whole: { total: number; taxFree: number; excess: number; limit: number },
    // What it pays (days, miles), and the rate of each.
    what: string,
    each: string,
    itemKey: string,
    detail: Record<string, unknown>,
    fixedTotal: boolean,
  ): Line[] => {
    // A fixed total holds no more than the pay it is taken from, and what is
    // over the limit stays the pay it is.
    const r = fixedTotal ? { ...whole, taxFree: Math.min(whole.taxFree, pool), excess: 0 } : whole;
    const takes = fixedTotal ? r.taxFree : 0;
    // The rate only where it makes the amount: not when the IRS limit or the pay does.
    const says = `Per diem, ${what}${r.taxFree === r.total ? ` at ${each}` : ""}`;
    if (!(given.held && itemKey)) {
      const plus = (was: number, cents: number) => dollars(Math.round(was * 100) + cents);
      worked.fromPay = plus(worked.fromPay, takes);
      worked.taxFree = plus(worked.taxFree, r.taxFree);
      worked.overLimit = plus(worked.overLimit, r.excess);
    }
    const base = { occurredOn: s.periodEnd, itemKey, detail: { ...detail, irsLimit: dollars(r.limit) } };
    return [
      ...(r.taxFree > 0
        ? [
            {
              ...base,
              kind: "per_diem" as const,
              description: says,
              amount: dollars(r.taxFree),
            },
          ]
        : []),
      ...(r.excess > 0
        ? [
            {
              ...base,
              kind: "per_diem_excess" as const,
              description: "Per diem over IRS limit, taxable",
              amount: dollars(r.excess),
            },
          ]
        : []),
      ...(takes > 0
        ? [
            {
              ...base,
              kind: "adjustment" as const,
              description: "Less per diem",
              amount: -dollars(takes),
              detail: { [FROM_PAY]: true },
            },
          ]
        : []),
    ];
  };
  // Days and trips paid out of a fixed total have lines apart from the rest.
  const split = <T>(list: T[], by: (x: T) => string | null) =>
    [false, true].map((fixed) => ({
      fixed,
      list: list.filter((x) => (way(by(x)) === "from_total") === fixed),
    }));
  const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

  if (terms.method === "per_day") {
    if (!given.held) {
      worked.claims = open.map((r) => r.day);
      worked.toReview = review(due);
    }
    const lines = split(due, tripOf).flatMap(({ fixed, list }) => {
      const paid = asPaid(list);
      const r = perDay(paid, Math.round(amount * 100), {
        leaving: terms.leavingShare,
        returning: terms.returningShare,
      });
      const units = r.rows.reduce((n, x) => n + x.share, 0) / 100;
      return linesFor(
        r,
        plural(units, "day"),
        `$${amount.toFixed(2)}`,
        `per_diem:${s.driverId}`,
        { method: "per_day", dailyAmount: terms.dailyAmount, days: r.rows.map(dayDetail) },
        fixed,
      );
    });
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
  const claimed = open.filter(
    (r) => ours.some((t) => holds(t, r.day)) || !later.some((t) => holds(t, r.day)),
  );
  const today = localDay(now, given.zone);
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
  const tripDetail: Array<{ tripId: string; tripNumber: string; miles: number; paidMiles: number }> = [];
  const reviewed = new Set<string>();
  for (const t of included) {
    const span = ours.find((x) => x.id === t.id);
    if (!span || way(t.id) === "unpaid") continue;
    const out = (day: string) => all.some((r) => r.day === day && countsAs(r) !== null);
    if (span.last >= today && (span.first < today || out(yesterday))) worked.notOver.push(t.id);
    const during = all.filter((r) => holds(span, r.day));
    for (const day of review(
      during.filter((r) => (r.settlementId === null || r.settlementId === s.id) && begun(r.day, t.id)),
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
        !begun(day, t.id) ||
        during.some((r) => r.day === day && r.settledMethod === "per_day" && r.settlementId !== s.id),
    ).length;
    const miles = Number(t.loadedMiles) + Number(t.deadheadMiles);
    const mine = Math.round(((miles * (days.length - gone)) / days.length) * 10) / 10;
    tripDetail.push({ tripId: t.id, tripNumber: t.tripNumber, miles, paidMiles: mine });
  }
  const earning = claimed.filter((r) => way(tripOf(r)) !== "unpaid");
  for (const day of review(earning)) reviewed.add(day);
  worked.toReview = [...reviewed].sort();
  if (!tripDetail.length) {
    // No nights on these trips: nothing to pay, so nothing to look at. The days
    // of those sent at full rates are closed with them.
    if (!worked.withoutMiles.length) worked.toReview = [];
    worked.claims = claimed
      .filter((r) => way(tripOf(r)) === "unpaid" && included.some((t) => t.id === tripOf(r)))
      .map((r) => r.day);
    return { lines: [], worked };
  }
  worked.claims = claimed.map((r) => r.day);
  const daysBy = split(earning, tripOf);
  const lines = split(tripDetail, (t) => t.tripId).flatMap(({ fixed, list }) => {
    const miles = Math.round(list.reduce((n, t) => n + t.paidMiles, 0) * 10) / 10;
    const days = asPaid(daysBy.find((d) => d.fixed === fixed)?.list ?? []);
    const r = perMile(days, miles, amount);
    return linesFor(
      r,
      `${miles.toLocaleString("en-US")} miles`,
      `$${amount.toFixed(4).replace(/0{1,2}$/, "")}`,
      "",
      {
        method: "per_mile",
        amountPerMile: terms.amountPerMile,
        miles,
        trips: list,
        days: r.rows.map(dayDetail),
      },
      fixed,
    );
  });
  return { lines, worked };
}
