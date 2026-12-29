import { isDeepStrictEqual } from "node:util";
import { asc, eq, inArray } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import {
  type BonusPeriod,
  bonusAward,
  bonusProgram,
  bonusProgramVersion,
  driver,
  fleet,
  payPlan,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { fleetZone } from "../fleet/common.js";
import { Problem } from "../http/problems.js";
import { today } from "./facts.js";
import { type BonusRules, type Fault, faultsOf, periodAt, plusDays, rulesOn } from "./rules.js";

// Every write to a bonus program (docs/design/bonuses.md).

// One decision at a time in a company, so that none is made twice.
export const BONUS_LOCK = 0x626f6e7573;
export const BONUS_PROGRAM_KIND = "bonus_program";
export type ProgramRow = typeof bonusProgram.$inferSelect;
export type ProgramVersion = { effectiveFrom: string; rules: BonusRules };
export type Program = ProgramRow & { versions: ProgramVersion[] };

type Db = Pick<Tx, "select">;
// How far back a program may begin, for a bonus agreed before it was set up here.
export const MAX_DAYS_BACK = 400;

export const refuse = (faults: Fault[]) =>
  new Problem(400, "validation", "Bad Request", faults.map((f) => `${f.path}: ${f.message}`).join("; "), {
    errors: faults,
  });
const programState = (detail: string) => new Problem(409, "bonus-program-state", "Conflict", detail);

// What was added later is missing from rules stored before it, and asks nothing.
const whole = (r: BonusRules): BonusRules => ({
  ...r,
  who: { ...r.who, payPlanIds: r.who.payPlanIds ?? null },
  musts: r.musts.map((m) => ({ ...m, days: m.days ?? null })),
});

export async function listPrograms(db: Db, id?: string): Promise<Program[]> {
  const rows = await db
    .select()
    .from(bonusProgram)
    .where(id ? eq(bonusProgram.id, id) : undefined)
    .orderBy(asc(bonusProgram.name), asc(bonusProgram.id));
  if (!rows.length) return [];
  const versions = await db
    .select()
    .from(bonusProgramVersion)
    .where(
      inArray(
        bonusProgramVersion.programId,
        rows.map((r) => r.id),
      ),
    )
    .orderBy(asc(bonusProgramVersion.effectiveFrom));
  return rows.map((r) => ({
    ...r,
    versions: versions
      .filter((v) => v.programId === r.id)
      .map(({ effectiveFrom, rules }) => ({ effectiveFrom, rules: whole(rules) })),
  }));
}
export const findProgram = async (db: Db, id: string) => (await listPrograms(db, id))[0];

// The rules in force on a day; before the first day, the first ones.
export const rulesNow = (p: Program, day: string) =>
  (rulesOn(p.versions, day) ?? (p.versions[0] as ProgramVersion)).rules;
export const nextRules = (p: Program, day: string) =>
  p.startsOn > day ? undefined : p.versions.find((v) => v.effectiveFrom > day);

async function check(tx: Tx, period: BonusPeriod, rules: BonusRules) {
  const faults = faultsOf(period, rules);
  const named = rules.who.driverIds;
  if (named?.length) {
    const known = await tx.select({ id: driver.id }).from(driver).where(inArray(driver.id, named));
    if (known.length !== new Set(named).size)
      faults.push({ path: "rules.who.driverIds", message: "no such driver" });
  }
  const { fleetIds } = rules.who;
  if (fleetIds?.length) {
    const known = await tx.select({ id: fleet.id }).from(fleet).where(inArray(fleet.id, fleetIds));
    if (known.length !== new Set(fleetIds).size)
      faults.push({ path: "rules.who.fleetIds", message: "no such fleet" });
  }
  const { payPlanIds } = rules.who;
  if (payPlanIds?.length) {
    const known = await tx.select({ id: payPlan.id }).from(payPlan).where(inArray(payPlan.id, payPlanIds));
    if (known.length !== new Set(payPlanIds).size)
      faults.push({ path: "rules.who.payPlanIds", message: "no such pay plan" });
  }
  if (faults.length) throw refuse(faults);
}

function checkSpan(period: BonusPeriod, startsOn: string, endsOn: string | null) {
  const faults: Fault[] = [];
  if (period !== "event" && period !== "pay_period") {
    if (periodAt(period, startsOn).from !== startsOn)
      faults.push({ path: "startsOn", message: `must be the first day of a ${period}` });
    if (endsOn && periodAt(period, endsOn).to !== endsOn)
      faults.push({ path: "endsOn", message: `must be the last day of a ${period}` });
  }
  if (endsOn && endsOn < startsOn) faults.push({ path: "endsOn", message: "is before startsOn" });
  if (faults.length) throw refuse(faults);
}

export type ProgramInput = {
  name: string;
  category: ProgramRow["category"];
  description: string | null;
  period: BonusPeriod;
  startsOn: string;
  endsOn: string | null;
  rules: BonusRules;
};

export async function createProgram(tx: Tx, actor: SignedIn, input: ProgramInput, now = new Date()) {
  const day = today(await fleetZone(tx), now);
  checkSpan(input.period, input.startsOn, input.endsOn);
  if (input.startsOn < plusDays(day, -MAX_DAYS_BACK))
    throw refuse([{ path: "startsOn", message: `at most ${MAX_DAYS_BACK} days back` }]);
  await check(tx, input.period, input.rules);
  const { rules, ...columns } = input;
  const [row] = (await tx
    .insert(bonusProgram)
    .values({ ...columns, createdBy: actor.principalId })
    .returning()) as [ProgramRow];
  await tx
    .insert(bonusProgramVersion)
    .values({ programId: row.id, effectiveFrom: input.startsOn, rules, updatedBy: actor.principalId });
  writeEvent(tx, {
    type: `${BONUS_PROGRAM_KIND}.created`,
    entityKind: BONUS_PROGRAM_KIND,
    entityId: row.id,
    actor,
    payload: { name: row.name },
  });
  return findProgram(tx, row.id);
}

export type ProgramPatch = {
  [K in "name" | "category" | "description" | "endsOn" | "rules"]?: ProgramInput[K] | undefined;
};

// New rules count from the next period (for a program paid by the event, from
// tomorrow; by the pay period, for periods that begin from tomorrow), and a
// calendar program ends with a period: what drivers are working towards now
// stays as they were told.
export async function updateProgram(
  tx: Tx,
  actor: SignedIn,
  id: string,
  patch: ProgramPatch,
  now = new Date(),
) {
  const [locked] = await tx.select().from(bonusProgram).where(eq(bonusProgram.id, id)).for("update");
  const before = locked && (await findProgram(tx, id));
  if (!before) return undefined;
  const day = today(await fleetZone(tx), now);
  const begun = before.startsOn <= day;
  const changed: string[] = [];
  const set: Partial<ProgramRow> = {};
  for (const key of ["name", "category", "description", "endsOn"] as const) {
    const v = patch[key];
    if (v === undefined || v === before[key]) continue;
    (set as Record<string, unknown>)[key] = v;
    changed.push(key);
  }
  if (set.endsOn !== undefined) {
    checkSpan(before.period, before.startsOn, set.endsOn);
    if (before.endsOn && before.endsOn < day) throw programState("This program has ended. Set up a new one");
    if (set.endsOn && begun && set.endsOn < day)
      throw programState("A program that is running ends today at the earliest, or with the period it is in");
  }
  if (patch.rules !== undefined) {
    await check(tx, before.period, patch.rules);
    const from = !begun
      ? before.startsOn
      : before.period === "event" || before.period === "pay_period"
        ? plusDays(day, 1)
        : plusDays(periodAt(before.period, day).to, 1);
    const last = before.versions.at(-1);
    // The database keeps them with their keys in another order.
    if (!isDeepStrictEqual(last?.rules, patch.rules)) {
      const end = set.endsOn === undefined ? before.endsOn : set.endsOn;
      if (end && from > end)
        throw programState("This program ends before new rules would begin. Set up a new one");
      const values = { rules: patch.rules, updatedBy: actor.principalId, updatedAt: now };
      await tx
        .insert(bonusProgramVersion)
        .values({ programId: id, effectiveFrom: from, ...values })
        .onConflictDoUpdate({
          target: [bonusProgramVersion.programId, bonusProgramVersion.effectiveFrom],
          set: values,
        });
      changed.push("rules");
    }
  }
  if (!changed.length) return before;
  await tx
    .update(bonusProgram)
    .set({ ...set, updatedAt: now })
    .where(eq(bonusProgram.id, id));
  const after = (await findProgram(tx, id)) as Program;
  writeEvent(tx, {
    type: `${BONUS_PROGRAM_KIND}.updated`,
    entityKind: BONUS_PROGRAM_KIND,
    entityId: id,
    actor,
    payload: changePayload(BONUS_PROGRAM_KIND, before, after, changed),
  });
  return after;
}

// Only one set up by mistake: once a bonus of it was decided, it ends instead.
export async function deleteProgram(tx: Tx, actor: SignedIn, id: string): Promise<boolean> {
  await lockForTenant(tx, BONUS_LOCK);
  const [row] = await tx.select().from(bonusProgram).where(eq(bonusProgram.id, id)).for("update");
  if (!row) return false;
  const [used] = await tx
    .select({ id: bonusAward.id })
    .from(bonusAward)
    .where(eq(bonusAward.programId, id))
    .limit(1);
  if (used)
    throw programState(
      "Bonuses of this program were approved or declined, so it stays. Give it a last day instead",
    );
  await tx.delete(bonusProgram).where(eq(bonusProgram.id, id));
  writeEvent(tx, {
    type: `${BONUS_PROGRAM_KIND}.deleted`,
    entityKind: BONUS_PROGRAM_KIND,
    entityId: id,
    actor,
    payload: { name: row.name },
  });
  return true;
}
