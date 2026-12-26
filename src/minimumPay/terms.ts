import { eq, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  driver,
  type MinimumPayBasis,
  type MinimumPayPer,
  type MinimumPayWhenMissed,
  minimumPayTerms,
  terminal,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { fleetToday, lockFleet } from "../fleet/common.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { Problem } from "../http/problems.js";

// What pay is guaranteed: the company's terms, a terminal's or a driver's own.
// Terms count whole, from the nearest level that has any
// (docs/design/minimum-pay.md).

export const MINIMUM_PAY_TERMS_KIND = "minimum_pay_terms";
// How far back a guarantee may start, so the period under way can have it.
export const MAX_DAYS_BACK = 35;

type Read = Pick<Tx, "select">;
export type Level = { kind: "company" } | { kind: "terminal"; id: string } | { kind: "crew"; id: string };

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
type From = "driver" | "terminal" | "company";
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

const whereOf = (l: Level) =>
  l.kind === "company"
    ? sql`${minimumPayTerms.terminalId} is null and ${minimumPayTerms.driverId} is null`
    : l.kind === "terminal"
      ? eq(minimumPayTerms.terminalId, l.id)
      : eq(minimumPayTerms.driverId, l.id);

async function ownTerms(db: Read, l: Level): Promise<Terms | null> {
  const [row] = await db.select().from(minimumPayTerms).where(whereOf(l));
  return row ? termsOf(row) : null;
}

// The terms of a level and what applies there; undefined: no such record. The
// company's and a terminal's are for company drivers: whoever hires out their
// own truck has a guarantee only by terms of their own.
export async function readTerms(db: Read, l: Level): Promise<TermsView | undefined> {
  const levels: Array<{ from: From; at: Level }> = [];
  if (l.kind === "crew") {
    const [d] = await db
      .select({ terminalId: driver.terminalId, classification: driver.classification })
      .from(driver)
      .where(eq(driver.id, l.id));
    if (!d) return undefined;
    levels.push({ from: "driver", at: l });
    if (d.classification === "company") {
      const [at] = await db
        .select({ id: terminal.id })
        .from(terminal)
        .where(d.terminalId ? eq(terminal.id, d.terminalId) : eq(terminal.isDefault, true));
      if (at) levels.push({ from: "terminal", at: { kind: "terminal", id: at.id } });
      levels.push({ from: "company", at: { kind: "company" } });
    }
  } else {
    if (l.kind === "terminal") {
      const [at] = await db.select({ id: terminal.id }).from(terminal).where(eq(terminal.id, l.id));
      if (!at) return undefined;
      levels.push({ from: "terminal", at: l });
    }
    levels.push({ from: "company", at: { kind: "company" } });
  }
  const own = await ownTerms(db, l);
  for (const { from, at } of levels) {
    const terms = at === l ? own : await ownTerms(db, at);
    if (terms) return { own, effective: { ...terms, from } };
  }
  return { own, effective: null };
}

const badInput = (detail: string, path: string) =>
  new Problem(400, "validation", "Bad Request", detail, { errors: [{ path, message: detail }] });

// Replaces a level's terms; null takes them away, so the level above counts.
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
  await tx.delete(minimumPayTerms).where(whereOf(l));
  if (next)
    await tx.insert(minimumPayTerms).values({
      ...next,
      amount: next.amount === null ? null : next.amount.toFixed(2),
      ratePerMile: next.ratePerMile === null ? null : next.ratePerMile.toFixed(4),
      terminalId: l.kind === "terminal" ? l.id : null,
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
