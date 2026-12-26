import { eq, inArray, isNull } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  driver,
  type MinimumPayBasis,
  type MinimumPayPer,
  type MinimumPayWhenMissed,
  minimumPayTerms,
  payPlan,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { fleetToday, lockFleet } from "../fleet/common.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { Problem } from "../http/problems.js";
import { payBases } from "../payPlans/resolve.js";

// What pay is guaranteed: the company's terms, a pay plan's or a driver's own.
// The nearest set counts whole
// (docs/design/minimum-pay.md).

export const MINIMUM_PAY_TERMS_KIND = "minimum_pay_terms";
// How far back a guarantee may start, so the period under way can have it.
export const MAX_DAYS_BACK = 35;

type Read = Pick<Tx, "select">;
export type Level = { kind: "company" } | { kind: "plan"; id: string } | { kind: "crew"; id: string };

export type Terms = {
  basis: MinimumPayBasis;
  amount: number | null;
  miles: number | null;
  ratePerMile: number | null;
  per: MinimumPayPer;
  daysPerWeek: number;
  whenMissed: MinimumPayWhenMissed;
  countsEmptyMiles: boolean;
  countsStopPay: boolean;
  countsOtherPay: boolean;
  countsBonuses: boolean;
  creditsLaterTrips: boolean;
  startsOn: string;
};
export const TERMS_DEFAULTS = {
  per: "week",
  daysPerWeek: 5,
  whenMissed: "reduce",
  countsEmptyMiles: true,
  countsStopPay: true,
  countsOtherPay: true,
  countsBonuses: false,
  creditsLaterTrips: true,
} as const;
const FIELDS = [
  "basis",
  "amount",
  "miles",
  "ratePerMile",
  "per",
  "daysPerWeek",
  "whenMissed",
  "countsEmptyMiles",
  "countsStopPay",
  "countsOtherPay",
  "countsBonuses",
  "creditsLaterTrips",
  "startsOn",
] as const satisfies ReadonlyArray<keyof Terms>;
export const TERMS_FIELDS: ReadonlySet<string> = new Set(FIELDS);

export type TermsInput = { basis: MinimumPayBasis } & {
  [K in Exclude<keyof Terms, "basis">]?: Terms[K] | null | undefined;
};
type From = "own" | "plan" | "company";
export type TermsView = { own: Terms | null; effective: (Terms & { from: From }) | null };

const termsOf = (r: typeof minimumPayTerms.$inferSelect): Terms => ({
  basis: r.basis,
  amount: r.amount === null ? null : Number(r.amount),
  miles: r.miles,
  ratePerMile: r.ratePerMile === null ? null : Number(r.ratePerMile),
  per: r.per,
  daysPerWeek: r.daysPerWeek,
  whenMissed: r.whenMissed,
  countsEmptyMiles: r.countsEmptyMiles,
  countsStopPay: r.countsStopPay,
  countsOtherPay: r.countsOtherPay,
  countsBonuses: r.countsBonuses,
  creditsLaterTrips: r.creditsLaterTrips,
  startsOn: r.startsOn,
});

const whereOf = (l: Exclude<Level, { kind: "plan" }>) =>
  l.kind === "company" ? isNull(minimumPayTerms.driverId) : eq(minimumPayTerms.driverId, l.id);

async function ownTerms(db: Read, l: Level): Promise<Terms | null> {
  if (l.kind === "plan") {
    const [plan] = await db.select({ terms: payPlan.minimumPay }).from(payPlan).where(eq(payPlan.id, l.id));
    return (plan?.terms ?? null) as Terms | null;
  }
  const [row] = await db.select().from(minimumPayTerms).where(whereOf(l));
  return row ? termsOf(row) : null;
}

// The terms of a level and what applies there; undefined: no such driver. The
// company's and a plan's are for company drivers, and nothing applies to one who settles
// through another, whose statement their pay is on: whoever hires out their own truck has a
// guarantee only by terms of their own.
export async function readTerms(db: Read, l: Level): Promise<TermsView | undefined> {
  const own = await ownTerms(db, l);
  if (l.kind === "company") return { own, effective: own && { ...own, from: "company" } };
  if (l.kind === "plan") {
    if (!(await db.select({ id: payPlan.id }).from(payPlan).where(eq(payPlan.id, l.id))).length)
      return undefined;
    if (own) return { own, effective: { ...own, from: "own" } };
    const company = await ownTerms(db, { kind: "company" });
    return { own, effective: company && { ...company, from: "company" } };
  }
  return (await termsFor(db, [l.id])).get(l.id);
}

// The same for many drivers at once; one there is no driver for is left out.
export async function termsFor(db: Read, driverIds: string[]): Promise<Map<string, TermsView>> {
  const out = new Map<string, TermsView>();
  if (!driverIds.length) return out;
  const crew = await db
    .select({
      id: driver.id,
      classification: driver.classification,
      through: driver.settlesThroughDriverId,
    })
    .from(driver)
    .where(inArray(driver.id, driverIds));
  const rows = await db.select().from(minimumPayTerms);
  const bases = await payBases(db, driverIds);
  const company = rows.find((r) => r.driverId === null);
  const resolve = (d: (typeof crew)[number], own: Terms | null): TermsView["effective"] => {
    if (d.through) return null;
    if (own) return { ...own, from: "own" };
    if (d.classification !== "company") return null;
    const plan = bases.get(d.id)?.plan?.minimumPay as Terms | null | undefined;
    if (plan) return { ...plan, from: "plan" };
    return company ? { ...termsOf(company), from: "company" } : null;
  };
  for (const d of crew) {
    const row = rows.find((r) => r.driverId === d.id);
    const own = row ? termsOf(row) : null;
    out.set(d.id, { own, effective: resolve(d, own) });
  }
  return out;
}

const badInput = (detail: string, path: string) =>
  new Problem(400, "validation", "Bad Request", detail, { errors: [{ path, message: detail }] });

// Replaces a level's terms; null takes them away, so a driver has the company's.
export async function putTerms(
  tx: Tx,
  actor: SignedIn,
  l: Level,
  input: TermsInput | null,
  now = new Date(),
): Promise<TermsView | undefined> {
  // One writer at a time, and none while a statement is approved by the terms.
  await lockFleet(tx);
  const was = await readTerms(tx, l);
  if (!was) return undefined;
  let next: Terms | null = null;
  if (input) {
    const today = await fleetToday(tx, now);
    const on = was.effective && was.effective.basis !== "none" ? was.effective : null;
    // Already guaranteed: from when it was, so a period under way keeps it.
    const startsOn = input.startsOn ?? on?.startsOn ?? today;
    if (startsOn !== was.effective?.startsOn || !on) {
      const first = new Date(Date.parse(`${today}T00:00:00Z`) - MAX_DAYS_BACK * 86_400_000);
      if (startsOn < first.toISOString().slice(0, 10))
        throw badInput(`startsOn may be at most ${MAX_DAYS_BACK} days back`, "startsOn");
    }
    // There is one set of terms: with a later day, the statements before it
    // that aren't approved yet would lose the minimum they have.
    if (on && on.startsOn <= today && input.basis !== "none" && startsOn > on.startsOn)
      throw badInput(
        `A minimum already applies since ${on.startsOn}: a change counts on every statement not yet approved, so leave startsOn out, and approve the ones it shouldn't reach first`,
        "startsOn",
      );
    if (input.basis === "pay" && input.amount == null)
      throw badInput("Minimum pay needs an amount", "amount");
    if (input.basis === "miles" && input.miles == null) throw badInput("Minimum miles needs miles", "miles");
    next = {
      basis: input.basis,
      amount: input.basis === "pay" ? (input.amount as number) : null,
      miles: input.basis === "miles" ? (input.miles as number) : null,
      ratePerMile: input.basis === "miles" ? (input.ratePerMile ?? null) : null,
      per: input.per ?? TERMS_DEFAULTS.per,
      daysPerWeek: input.daysPerWeek ?? TERMS_DEFAULTS.daysPerWeek,
      whenMissed: input.whenMissed ?? TERMS_DEFAULTS.whenMissed,
      countsEmptyMiles: input.countsEmptyMiles ?? TERMS_DEFAULTS.countsEmptyMiles,
      countsStopPay: input.countsStopPay ?? TERMS_DEFAULTS.countsStopPay,
      countsOtherPay: input.countsOtherPay ?? TERMS_DEFAULTS.countsOtherPay,
      countsBonuses: input.countsBonuses ?? TERMS_DEFAULTS.countsBonuses,
      creditsLaterTrips: input.creditsLaterTrips ?? TERMS_DEFAULTS.creditsLaterTrips,
      startsOn,
    };
  }
  const changed = FIELDS.filter((k) => (next?.[k] ?? null) !== (was.own?.[k] ?? null));
  if (!changed.length) return was;
  if (l.kind === "plan") await tx.update(payPlan).set({ minimumPay: next }).where(eq(payPlan.id, l.id));
  else await tx.delete(minimumPayTerms).where(whereOf(l));
  if (next && l.kind !== "plan")
    await tx.insert(minimumPayTerms).values({
      ...next,
      amount: next.amount === null ? null : next.amount.toFixed(2),
      ratePerMile: next.ratePerMile === null ? null : next.ratePerMile.toFixed(4),
      driverId: l.kind === "crew" ? l.id : null,
      updatedBy: actor.principalId,
    });
  writeEvent(tx, {
    type: `${MINIMUM_PAY_TERMS_KIND}.updated`,
    entityKind: MINIMUM_PAY_TERMS_KIND,
    entityId: l.kind === "company" ? "company" : l.id,
    actor,
    payload: {
      ...changePayload(MINIMUM_PAY_TERMS_KIND, viewOf(was.own), viewOf(next), changed),
      level: l.kind === "crew" ? DRIVER_KIND : l.kind,
    },
  });
  return readTerms(tx, l);
}

export type TermsFields = { [K in keyof Terms]: Terms[K] | null };
const viewOf = (t: Terms | null) => Object.fromEntries(FIELDS.map((k) => [k, t?.[k] ?? null])) as TermsFields;
