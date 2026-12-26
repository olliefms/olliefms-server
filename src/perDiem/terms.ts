import { eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  driver,
  facility,
  type PerDiemFunding,
  type PerDiemMethod,
  payPlan,
  perDiemTerms,
  terminal,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { fleetToday, lockFleet } from "../fleet/common.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { Problem } from "../http/problems.js";
import { payBases } from "../payPlans/resolve.js";
import type { Place } from "./days.js";
import { queuePerDiemCount } from "./queue.js";

// What per diem pays: the company's terms, a pay plan's (a terminal's, in a
// company with no plans yet: once there are plans those rows count for nothing) and a driver's own,
// each field from the nearest that sets it (docs/design/per-diem.md).

export const PER_DIEM_TERMS_KIND = "per_diem_terms";
// How far back per diem may start: as far as days are counted.
export const MAX_DAYS_BACK = 35;

type Read = Pick<Tx, "select">;
export type Level =
  | { kind: "company" }
  | { kind: "plan"; id: string }
  | { kind: "terminal"; id: string }
  | { kind: "crew"; id: string };

export type TermsFields = {
  method: PerDiemMethod | null;
  dailyAmount: number | null;
  amountPerMile: number | null;
  leavingShare: number | null;
  returningShare: number | null;
  funding: PerDiemFunding | null;
  wagePercent: number | null;
  driversChoose: boolean | null;
  joined: boolean | null;
  startsOn: string | null;
  homeMiles: number | null;
  homeFacilityId: string | null;
};
export type Effective = {
  method: PerDiemMethod;
  dailyAmount: number | null;
  amountPerMile: number | null;
  leavingShare: number;
  returningShare: number;
  funding: PerDiemFunding;
  wagePercent: number | null;
  driversChoose: boolean;
  startsOn: string | null;
  homeMiles: number;
};
const NONE: TermsFields = {
  method: null,
  dailyAmount: null,
  amountPerMile: null,
  leavingShare: null,
  returningShare: null,
  funding: null,
  wagePercent: null,
  driversChoose: null,
  joined: null,
  startsOn: null,
  homeMiles: null,
  homeFacilityId: null,
};
const DEFAULTS = { method: "none", leavingShare: 75, returningShare: 75, homeMiles: 25 } as const;

export const fieldsOf = (r: typeof perDiemTerms.$inferSelect | undefined): TermsFields =>
  r
    ? {
        method: r.method,
        dailyAmount: r.dailyAmount === null ? null : Number(r.dailyAmount),
        amountPerMile: r.amountPerMile === null ? null : Number(r.amountPerMile),
        leavingShare: r.leavingShare,
        returningShare: r.returningShare,
        funding: r.funding,
        wagePercent: r.wagePercent === null ? null : Number(r.wagePercent),
        driversChoose: r.driversChoose,
        joined: r.joined,
        startsOn: r.startsOn,
        homeMiles: r.homeMiles,
        homeFacilityId: r.homeFacilityId,
      }
    : NONE;

export const isSet = (t: TermsFields) => Object.values(t).some((v) => v !== null);

// A plan's, as it keeps them; a field added since is not set.
export const ofPlan = (terms: unknown): TermsFields => ({ ...NONE, ...((terms ?? {}) as TermsFields) });

// The nearest first.
export function resolve(levels: TermsFields[]): Effective {
  const first = <K extends keyof TermsFields>(key: K) =>
    levels.map((l) => l[key]).find((v) => v !== null) ?? null;
  return {
    method: first("method") ?? DEFAULTS.method,
    dailyAmount: first("dailyAmount"),
    amountPerMile: first("amountPerMile"),
    leavingShare: first("leavingShare") ?? DEFAULTS.leavingShare,
    returningShare: first("returningShare") ?? DEFAULTS.returningShare,
    funding: first("funding") ?? "on_top",
    wagePercent: first("wagePercent"),
    driversChoose: first("driversChoose") ?? false,
    startsOn: first("startsOn"),
    homeMiles: first("homeMiles") ?? DEFAULTS.homeMiles,
  };
}

// What applies to a driver: nothing until they join, where drivers choose.
function resolveCrew(own: TermsFields, higher: TermsFields[]): Effective {
  const terms = resolve([own, ...higher]);
  return terms.driversChoose && own.joined !== true ? { ...terms, method: "none" } : terms;
}
const resolveAt = (l: Level, own: TermsFields, higher: TermsFields[]) =>
  l.kind === "crew" ? resolveCrew(own, higher) : resolve([own, ...higher]);

const whereOf = (l: Exclude<Level, { kind: "plan" }>) =>
  l.kind === "company"
    ? sql`${perDiemTerms.terminalId} is null and ${perDiemTerms.driverId} is null`
    : l.kind === "terminal"
      ? eq(perDiemTerms.terminalId, l.id)
      : eq(perDiemTerms.driverId, l.id);

async function ownTerms(db: Read, l: Level): Promise<TermsFields> {
  if (l.kind === "plan") {
    const [plan] = await db.select({ terms: payPlan.perDiem }).from(payPlan).where(eq(payPlan.id, l.id));
    return ofPlan(plan?.terms);
  }
  const [row] = await db.select().from(perDiemTerms).where(whereOf(l));
  return fieldsOf(row);
}

// Whether anyone here is paid per diem.
export async function perDiemOn(db: Read): Promise<boolean> {
  const [row] = await db
    .select({ id: perDiemTerms.id })
    .from(perDiemTerms)
    .where(sql`${perDiemTerms.method} <> 'none'`)
    .limit(1);
  if (row) return true;
  const plans = await db.select({ terms: payPlan.perDiem }).from(payPlan).where(isNotNull(payPlan.perDiem));
  return plans.some((p) => (ofPlan(p.terms).method ?? "none") !== "none");
}

export type CrewTerms = { terms: Effective; homes: Place[]; paid: boolean; classification: string };

// What applies to each of these drivers, and the places that are home to them:
// their terminal's (the default terminal's when they have none) and their own.
export async function termsFor(db: Read, driverIds: string[]): Promise<Map<string, CrewTerms>> {
  const out = new Map<string, CrewTerms>();
  if (!driverIds.length) return out;
  const rows = await db.select().from(perDiemTerms);
  const crew = await db
    .select({
      id: driver.id,
      terminalId: driver.terminalId,
      classification: driver.classification,
      through: driver.settlesThroughDriverId,
    })
    .from(driver)
    .where(inArray(driver.id, driverIds));
  const terminals = await db
    .select({ id: terminal.id, isDefault: terminal.isDefault, lat: facility.lat, lng: facility.lng })
    .from(terminal)
    .leftJoin(facility, eq(facility.id, terminal.facilityId));
  const ownHomes = rows.flatMap((r) => (r.homeFacilityId ? [r.homeFacilityId] : []));
  const places = ownHomes.length
    ? await db
        .select({ id: facility.id, lat: facility.lat, lng: facility.lng })
        .from(facility)
        .where(inArray(facility.id, ownHomes))
    : [];
  const bases = await payBases(db, driverIds);
  const company = fieldsOf(rows.find((r) => r.terminalId === null && r.driverId === null));
  for (const d of crew) {
    const at = terminals.find((t) => (d.terminalId ? t.id === d.terminalId : t.isDefault));
    const own = fieldsOf(rows.find((r) => r.driverId === d.id));
    const plan = bases.get(d.id)?.plan;
    const theirs = plan
      ? ofPlan(plan.perDiem)
      : fieldsOf(at ? rows.find((r) => r.terminalId === at.id) : undefined);
    const homes = [at, places.find((p) => p.id === own.homeFacilityId)].flatMap((p) =>
      p && p.lat !== null && p.lng !== null ? [{ lat: p.lat, lng: p.lng }] : [],
    );
    const terms = resolveCrew(own, [theirs, company]);
    out.set(d.id, {
      terms,
      homes,
      classification: d.classification,
      // Only a company driver, on their own statement.
      paid: terms.method !== "none" && d.classification === "company" && d.through === null,
    });
  }
  return out;
}

// How a trip is paid to each of these drivers when dispatched now: where their
// per diem comes from and, beside a lower rate, the percent of their rates. One
// not on per diem is left out.
export type Sent = { funding: PerDiemFunding; wagePercent: number | null };
export async function sentNow(db: Read, driverIds: string[], now = new Date()) {
  const out = new Map<string, Sent>();
  if (!driverIds.length || !(await perDiemOn(db))) return out;
  const today = await fleetToday(db, now);
  for (const [id, { terms, paid }] of await termsFor(db, driverIds))
    if (paid && terms.startsOn !== null && terms.startsOn <= today)
      out.set(id, {
        funding: terms.funding,
        wagePercent: terms.funding === "lower_rate" ? (terms.wagePercent ?? 100) : null,
      });
  return out;
}

const badInput = (detail: string, path: string) =>
  new Problem(400, "validation", "Bad Request", detail, { errors: [{ path, message: detail }] });

// The levels above this one, nearest first.
async function above(db: Read, l: Level): Promise<TermsFields[]> {
  if (l.kind === "company") return [];
  const company = await ownTerms(db, { kind: "company" });
  if (l.kind !== "crew") return [company];
  const plan = (await payBases(db, [l.id])).get(l.id)?.plan;
  if (plan) return [ofPlan(plan.perDiem), company];
  const [d] = await db.select({ terminalId: driver.terminalId }).from(driver).where(eq(driver.id, l.id));
  const [at] = await db
    .select({ id: terminal.id })
    .from(terminal)
    .where(d?.terminalId ? eq(terminal.id, d.terminalId) : eq(terminal.isDefault, true));
  return at ? [await ownTerms(db, { kind: "terminal", id: at.id }), company] : [company];
}

export type TermsView = { own: TermsFields; effective: Effective };

async function exists(db: Read, l: Level): Promise<boolean> {
  if (l.kind === "company") return true;
  const table = l.kind === "plan" ? payPlan : l.kind === "terminal" ? terminal : driver;
  return (await db.select({ id: table.id }).from(table).where(eq(table.id, l.id))).length > 0;
}

export async function readTerms(db: Read, l: Level): Promise<TermsView | undefined> {
  if (!(await exists(db, l))) return undefined;
  const own = await ownTerms(db, l);
  return { own, effective: resolveAt(l, own, await above(db, l)) };
}

// What the terms need and don't have.
function gapIn(on: Effective): "dailyAmount" | "amountPerMile" | "wagePercent" | null {
  if (on.method === "per_day" && on.dailyAmount === null) return "dailyAmount";
  if (on.method === "per_mile" && on.amountPerMile === null) return "amountPerMile";
  if (on.funding === "lower_rate" && on.wagePercent === null) return "wagePercent";
  return null;
}

// Plans (terminals, without plans) and drivers with a method of their own take the rest from above:
// a change there may not leave one with no amount, and one left with no first
// day keeps the one it had.
async function settleBelow(tx: Tx, l: Level, startsOn: string) {
  if (l.kind === "crew") return;
  const rows = await tx
    .select({ row: perDiemTerms, name: driver.name, at: terminal.name })
    .from(perDiemTerms)
    .leftJoin(driver, eq(driver.id, perDiemTerms.driverId))
    .leftJoin(terminal, eq(terminal.id, perDiemTerms.terminalId))
    .where(sql`${perDiemTerms.terminalId} is not null or ${perDiemTerms.driverId} is not null`);
  const plans = await tx.select().from(payPlan);
  const below: Array<{ level: Level; name: string | null }> = [
    ...plans
      .filter((p) => p.perDiem)
      .map((p) => ({ level: { kind: "plan" as const, id: p.id }, name: p.name })),
    ...rows
      .filter(({ row }) => row.driverId || !plans.length)
      .map(({ row, name, at }) => ({
        level: row.driverId
          ? { kind: "crew" as const, id: row.driverId }
          : { kind: "terminal" as const, id: row.terminalId as string },
        name: name ?? at,
      })),
  ];
  for (const { level, name } of below) {
    const on = (await readTerms(tx, level))?.effective;
    if (!on || on.method === "none") continue;
    const gap = gapIn(on);
    if (gap === "wagePercent")
      throw badInput(`${name} is paid at a lower rate and takes the percent from here`, gap);
    if (gap)
      throw badInput(
        `${name} is paid ${on.method} by terms of their own and takes the amount from here`,
        gap,
      );
    if (on.startsOn === null)
      if (level.kind === "plan")
        await tx
          .update(payPlan)
          .set({ perDiem: { ...(await ownTerms(tx, level)), startsOn } })
          .where(eq(payPlan.id, level.id));
      else if (level.kind !== "company")
        await tx.update(perDiemTerms).set({ startsOn }).where(whereOf(level));
  }
}

export type TermsInput = { [K in keyof TermsFields]?: TermsFields[K] | undefined } & {
  acceptTaxRisk?: boolean | undefined;
};

// Left out, these stay: an app from before them would change how people are
// paid by saving an amount.
const KEPT: Array<keyof TermsFields> = ["funding", "wagePercent", "driversChoose", "joined"];

// Replaces the terms of one level: what is left out goes back to the level above.
export async function putTerms(
  tx: Tx,
  actor: SignedIn,
  l: Level,
  input: TermsInput,
  now = new Date(),
): Promise<TermsView | undefined> {
  // One writer at a time, and none while a statement is approved by the terms.
  await lockFleet(tx);
  const was = await readTerms(tx, l);
  if (!was) return undefined;
  const next: TermsFields = { ...NONE };
  for (const key of Object.keys(NONE) as Array<keyof TermsFields>)
    (next as Record<string, unknown>)[key] =
      input[key] === undefined && KEPT.includes(key) ? was.own[key] : (input[key] ?? null);
  const today = await fleetToday(tx, now);
  const higher = await above(tx, l);
  if (next.startsOn !== null && (next.startsOn !== was.own.startsOn || was.effective.method === "none")) {
    const first = new Date(Date.parse(`${today}T00:00:00Z`) - MAX_DAYS_BACK * 86_400_000);
    if (next.startsOn < first.toISOString().slice(0, 10))
      throw badInput(`startsOn may be at most ${MAX_DAYS_BACK} days back`, "startsOn");
  }
  // No longer for the drivers who joined only. The others start today, never
  // from when the first ones did, and those paid already keep their first day.
  const everyone = was.effective.driversChoose && !resolveAt(l, next, higher).driversChoose;
  // Switched on here: nobody is paid from a first day left from an earlier time
  // on per diem.
  const switchedOn = was.effective.method === "none" && resolveAt(l, next, higher).method !== "none";
  const crew =
    (everyone || switchedOn) && l.kind !== "crew"
      ? (await tx.select({ id: driver.id }).from(driver)).map((d) => d.id)
      : [];
  const before = await termsFor(tx, crew);
  if (everyone && crew.length && (next.startsOn === null || next.startsOn === was.own.startsOn))
    next.startsOn = today;
  const on = resolveAt(l, next, higher);
  // Switched on without a day: from today, never from whenever the level above
  // began. Already on: as it was, so days waiting for a statement stay payable.
  if (on.method !== "none" && next.startsOn === null) {
    if (was.effective.method === "none") next.startsOn = today;
    else next.startsOn = was.own.startsOn ?? (on.startsOn === null ? today : null);
  }
  if (on.method === "per_day" && on.dailyAmount === null)
    throw badInput("Per day needs a dailyAmount", "dailyAmount");
  if (on.method === "per_mile" && on.amountPerMile === null)
    throw badInput("Per mile needs an amountPerMile", "amountPerMile");
  if (on.funding === "lower_rate" && on.wagePercent === null)
    throw badInput("A lower rate needs a wagePercent", "wagePercent");
  if (next.funding === "from_total" && was.effective.funding !== "from_total" && input.acceptTaxRisk !== true)
    throw badInput(
      "The IRS can treat per diem taken out of a fixed total as wages, all of it (Rev. Rul. 2012-25). Ask your accountant, then send acceptTaxRisk true",
      "acceptTaxRisk",
    );
  if (next.homeFacilityId !== null && next.homeFacilityId !== was.own.homeFacilityId) {
    const [f] = await tx
      .select({ lat: facility.lat })
      .from(facility)
      .where(eq(facility.id, next.homeFacilityId))
      .for("share");
    if (!f) throw badInput("No such facility", "homeFacilityId");
  }
  const changed = (Object.keys(NONE) as Array<keyof TermsFields>).filter((k) => next[k] !== was.own[k]);
  if (!changed.length) return was;
  const any = isSet(next);
  if (l.kind === "plan")
    await tx
      .update(payPlan)
      .set({ perDiem: any ? next : null })
      .where(eq(payPlan.id, l.id));
  else await tx.delete(perDiemTerms).where(whereOf(l));
  if (any && l.kind !== "plan") {
    await tx.insert(perDiemTerms).values({
      ...next,
      dailyAmount: next.dailyAmount === null ? null : next.dailyAmount.toFixed(2),
      amountPerMile: next.amountPerMile === null ? null : next.amountPerMile.toFixed(4),
      wagePercent: next.wagePercent === null ? null : next.wagePercent.toFixed(4),
      terminalId: l.kind === "terminal" ? l.id : null,
      driverId: l.kind === "crew" ? l.id : null,
      updatedBy: actor.principalId,
    });
  }
  await settleBelow(tx, l, was.effective.startsOn ?? today);
  const first = next.startsOn ?? on.startsOn;
  for (const [id, { terms }] of await termsFor(tx, crew)) {
    const had = before.get(id)?.terms;
    if (terms.method === "none" || !had || had.startsOn === null) continue;
    const joined = had.method !== "none";
    // A first day still to come stands.
    if (!everyone && (joined || (first !== null && had.startsOn > first))) continue;
    // Not under this level, or paid from before already.
    if (joined && terms.startsOn !== null && terms.startsOn <= had.startsOn) continue;
    const startsOn = joined ? had.startsOn : first;
    if (startsOn === null || startsOn === terms.startsOn) continue;
    const own = await tx
      .update(perDiemTerms)
      .set({ startsOn })
      .where(eq(perDiemTerms.driverId, id))
      .returning();
    if (!own.length)
      await tx.insert(perDiemTerms).values({ driverId: id, startsOn, updatedBy: actor.principalId });
  }
  writeEvent(tx, {
    type: `${PER_DIEM_TERMS_KIND}.updated`,
    entityKind: PER_DIEM_TERMS_KIND,
    entityId: l.kind === "company" ? "company" : l.id,
    actor,
    payload: {
      ...changePayload(PER_DIEM_TERMS_KIND, was.own, next, changed),
      level: l.kind === "crew" ? DRIVER_KIND : l.kind,
    },
  });
  await queuePerDiemCount(tx, { full: true });
  return { own: next, effective: resolveAt(l, next, higher) };
}

// Runs a change of who is on which plan. A driver it puts on per diem starts
// today, never from when the others on the plan did; one already on it keeps
// their first day. Days gone by never become payable by it. As with a change of
// terms, the days not yet on an approved statement are paid as the new plan has
// it, so nothing when it has no per diem.
export async function keepingFirstDays<T>(
  tx: Tx,
  actor: SignedIn,
  driverIds: string[],
  change: () => Promise<T>,
  now = new Date(),
): Promise<T> {
  const before = await termsFor(tx, driverIds);
  const out = await change();
  const today = await fleetToday(tx, now);
  let any = false;
  for (const [id, { terms }] of await termsFor(tx, driverIds)) {
    if (JSON.stringify(terms) !== JSON.stringify(before.get(id)?.terms)) any = true;
    if (terms.method === "none") continue;
    const gap = gapIn(terms);
    if (gap) {
      const [who] = await tx.select({ name: driver.name }).from(driver).where(eq(driver.id, id));
      throw badInput(
        `${who?.name} has per diem terms of their own that take the ${gap === "wagePercent" ? "percent" : "amount"} from the pay plan, and the new one has none`,
        gap,
      );
    }
    const had = before.get(id)?.terms;
    const startsOn =
      had && had.method !== "none" && had.startsOn !== null
        ? had.startsOn
        : terms.startsOn !== null && terms.startsOn > today
          ? terms.startsOn
          : today;
    if (startsOn === terms.startsOn) continue;
    const own = await tx
      .update(perDiemTerms)
      .set({ startsOn })
      .where(eq(perDiemTerms.driverId, id))
      .returning();
    if (!own.length)
      await tx.insert(perDiemTerms).values({ driverId: id, startsOn, updatedBy: actor.principalId });
  }
  if (any) await queuePerDiemCount(tx, { full: true });
  return out;
}
