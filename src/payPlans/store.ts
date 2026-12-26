import { and, asc, count, eq, gt, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { driver, fleet, payPlan, terminal } from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { assertFeature } from "../features/gate.js";
import { lockFleet } from "../fleet/common.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { countOf, type Paging } from "../http/pagination.js";
import { nameTaken, payPlanInUse, payPlansInUse, payPlanUnavailable } from "../http/problems.js";
import { type PayRatesPatch, payRateChanges } from "../pay/rates.js";
import { keepingFirstDays } from "../perDiem/terms.js";
import { checkSchedule, type PaySchedule } from "../settlements/schedule.js";
import { companyPlan, type PayPlanRow } from "./resolve.js";

// Every write to the pay_plan table but its per diem and minimum pay terms
// (src/perDiem/terms.ts, src/minimumPay/terms.ts), and which plan a terminal's
// pay settings now are. Who is on which plan is a column of the driver's and
// the fleet's own record. All of them take the fleet lock first.

export const PAY_PLAN_KIND = "pay_plan";
export type PayPlanInput = {
  name: string;
  notes?: string | null | undefined;
  payRates?: PayRatesPatch | undefined;
  // Null: the company's.
  paySchedule?: PaySchedule | null | undefined;
  isDefault?: boolean | undefined;
  // Everything not given is as in this plan.
  copyOf?: string | undefined;
};
export type PayPlanPatch = { [K in keyof Omit<PayPlanInput, "copyOf">]?: PayPlanInput[K] | undefined } & {
  archived?: boolean | undefined;
};
// Active drivers paid by it now, whoever chose it, and the fleets that name it.
export type PayPlanWithUse = PayPlanRow & { drivers: number; fleets: number };

const taken = () => nameTaken("Another pay plan has this name");
async function guardName<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (err) {
    const { code, constraint } = pgErrorOf(err);
    if (code === UNIQUE_VIOLATION && constraint === "pay_plan_name_unique") throw taken();
    throw err;
  }
}
async function assertNameFree(tx: Tx, name: string, except?: string) {
  const [clash] = await tx
    .select({ id: payPlan.id })
    .from(payPlan)
    .where(
      and(eq(sql`lower(${payPlan.name})`, name.toLowerCase()), except ? ne(payPlan.id, except) : undefined),
    );
  if (clash) throw taken();
}

// A name no plan has: the one wanted, else with a number.
export async function freePlanName(tx: Tx, wanted: string): Promise<string> {
  const used = new Set(
    (await tx.select({ name: payPlan.name }).from(payPlan)).map((p) => p.name.toLowerCase()),
  );
  let name = wanted;
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${wanted.slice(0, 190)} (${n})`;
  return name;
}

export function scheduleColumns(s: PaySchedule | null) {
  checkSchedule(s);
  if (s === null) return { payFrequency: null, payPeriodAnchor: null, payDayOffsetDays: null };
  return {
    payFrequency: s.frequency,
    payPeriodAnchor: s.frequency === "weekly" || s.frequency === "biweekly" ? (s.anchor ?? null) : null,
    payDayOffsetDays: s.payDayOffsetDays,
  };
}
const SCHEDULE = ["payFrequency", "payPeriodAnchor", "payDayOffsetDays"] as const;

export const planEvent = (
  tx: Tx,
  actor: SignedIn,
  type: "created" | "updated",
  id: string,
  payload: Record<string, unknown>,
) =>
  writeEvent(tx, {
    type: `${PAY_PLAN_KIND}.${type}`,
    entityKind: PAY_PLAN_KIND,
    entityId: id,
    actor,
    payload,
  });

// The plan a driver or fleet is put on: it must exist and be in use.
export async function assertPlanOpen(tx: Tx, id: string): Promise<void> {
  const [plan] = await tx.select({ archivedAt: payPlan.archivedAt }).from(payPlan).where(eq(payPlan.id, id));
  if (!plan) throw payPlanUnavailable("No pay plan has this id");
  if (plan.archivedAt !== null) throw payPlanUnavailable("The pay plan is archived; restore it first");
}

async function withUse(db: Pick<Tx, "select">, rows: PayPlanRow[]): Promise<PayPlanWithUse[]> {
  if (!rows.length) return [];
  const company = (await companyPlan(db))?.id ?? null;
  const crew = await db
    .select({ own: driver.payPlanId, group: fleet.payPlanId, n: count() })
    .from(driver)
    .leftJoin(fleet, eq(fleet.id, driver.fleetId))
    .where(isNull(driver.archivedAt))
    .groupBy(driver.payPlanId, fleet.payPlanId);
  const fleets = await db
    .select({ id: fleet.payPlanId, n: count() })
    .from(fleet)
    .where(and(isNotNull(fleet.payPlanId), isNull(fleet.archivedAt)))
    .groupBy(fleet.payPlanId);
  return rows.map((r) => ({
    ...r,
    drivers: crew.filter((c) => (c.own ?? c.group ?? company) === r.id).reduce((sum, c) => sum + c.n, 0),
    fleets: fleets.find((f) => f.id === r.id)?.n ?? 0,
  }));
}

const event = (tx: Tx, actor: SignedIn, before: PayPlanRow, after: PayPlanRow, changed: string[]) =>
  planEvent(tx, actor, "updated", after.id, changePayload(PAY_PLAN_KIND, before, after, changed));

// Runs a change that makes another plan the company's, for the drivers on it by
// no choice of their own or their fleet's.
async function changingDefault<T>(tx: Tx, actor: SignedIn, changes: boolean, work: () => Promise<T>) {
  if (!changes) return work();
  const crew = await tx
    .select({ id: driver.id })
    .from(driver)
    .leftJoin(fleet, eq(fleet.id, driver.fleetId))
    .where(and(isNull(driver.payPlanId), isNull(fleet.payPlanId)));
  return keepingFirstDays(
    tx,
    actor,
    crew.map((d) => d.id),
    work,
  );
}

// The plan that was the company's until now, made not so.
async function clearDefault(tx: Tx, actor: SignedIn) {
  const was = await companyPlan(tx);
  if (!was) return;
  const [now] = await tx.update(payPlan).set({ isDefault: false }).where(eq(payPlan.id, was.id)).returning();
  if (now) event(tx, actor, was, now, ["isDefault"]);
}

// The caller has moved the company to plans (src/payPlans/move.ts).
export async function createPlan(tx: Tx, actor: SignedIn, input: PayPlanInput): Promise<PayPlanWithUse> {
  await lockFleet(tx);
  await assertNameFree(tx, input.name);
  let from: Partial<PayPlanRow> = {};
  if (input.copyOf) {
    const [source] = await tx.select().from(payPlan).where(eq(payPlan.id, input.copyOf));
    if (!source) throw payPlanUnavailable("No pay plan has the id in copyOf");
    const {
      id: _i,
      name: _n,
      isDefault: _d,
      archivedAt: _a,
      createdBy: _b,
      createdAt: _c,
      updatedAt: _u,
      ...kept
    } = source;
    from = kept;
  }
  if (input.paySchedule) await assertFeature(tx, "driver_pay");
  const insert = async () => {
    if (input.isDefault) await clearDefault(tx, actor);
    return guardName(
      tx
        .insert(payPlan)
        .values({
          ...from,
          name: input.name,
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
          ...payRateChanges(null, input.payRates).set,
          ...(input.paySchedule !== undefined ? scheduleColumns(input.paySchedule) : {}),
          isDefault: input.isDefault ?? false,
          createdBy: actor.principalId,
        })
        .returning(),
    );
  };
  const [row] = await changingDefault(tx, actor, input.isDefault === true, insert);
  if (!row) throw new Error("createPlan: insert returned no row");
  planEvent(tx, actor, "created", row.id, { name: row.name, isDefault: row.isDefault });
  return (await withUse(tx, [row]))[0] as PayPlanWithUse;
}

export async function updatePlan(
  tx: Tx,
  actor: SignedIn,
  id: string,
  patch: PayPlanPatch,
  now = new Date(),
): Promise<PayPlanWithUse | undefined> {
  await lockFleet(tx);
  const [before] = await tx.select().from(payPlan).where(eq(payPlan.id, id)).for("update");
  if (!before) return undefined;
  const archived = patch.archived ?? before.archivedAt !== null;
  const isDefault = patch.isDefault ?? before.isDefault;
  if (before.isDefault && !isDefault)
    throw payPlanInUse("A plan stops being the company's only when another becomes it");
  if (isDefault && archived)
    throw payPlanInUse("The company's plan cannot be archived; make another one it first");
  const next: Partial<PayPlanRow> = {};
  if (patch.name !== undefined && patch.name !== before.name) next.name = patch.name;
  if (patch.notes !== undefined && patch.notes !== before.notes) next.notes = patch.notes;
  if (isDefault !== before.isDefault) next.isDefault = isDefault;
  if (archived !== (before.archivedAt !== null)) {
    if (archived) {
      await assertUnused(tx, id);
      // A terminal it once was the pay of: whoever is hired there is on the
      // company's plan now, and it shows that one.
      await tx.update(terminal).set({ payPlanId: null }).where(eq(terminal.payPlanId, id));
    }
    next.archivedAt = archived ? now : null;
  }
  const changed = Object.keys(next).map((k) => (k === "archivedAt" ? "archived" : k));
  if (patch.paySchedule !== undefined) {
    const cols = scheduleColumns(patch.paySchedule);
    if (SCHEDULE.some((k) => cols[k] !== before[k])) {
      await assertFeature(tx, "driver_pay");
      Object.assign(next, cols);
      changed.push("paySchedule");
    }
  }
  const rates = payRateChanges(before, patch.payRates);
  Object.assign(next, rates.set);
  if (rates.changed.length) changed.push("payRates");
  if (changed.length) {
    if (next.name !== undefined) await assertNameFree(tx, next.name, id);
    const write = async () => {
      if (next.isDefault) await clearDefault(tx, actor);
      return guardName(tx.update(payPlan).set(next).where(eq(payPlan.id, id)).returning());
    };
    const [row] = await changingDefault(tx, actor, next.isDefault === true, write);
    if (!row) throw new Error("updatePlan: update returned no row");
    event(tx, actor, before, row, changed);
    return (await withUse(tx, [row]))[0];
  }
  return (await withUse(tx, [before]))[0];
}

async function assertUnused(tx: Tx, id: string) {
  const [crew] = await tx
    .select({ id: driver.id })
    .from(driver)
    .where(and(eq(driver.payPlanId, id), isNull(driver.archivedAt)))
    .limit(1);
  const [group] = await tx
    .select({ id: fleet.id })
    .from(fleet)
    .where(and(eq(fleet.payPlanId, id), isNull(fleet.archivedAt)))
    .limit(1);
  if (crew || group)
    throw payPlanInUse("Active drivers or fleets are on this plan; put them on another first");
}

export const findPlan = async (db: Pick<Tx, "select">, id: string) =>
  (await withUse(db, await db.select().from(payPlan).where(eq(payPlan.id, id))))[0];

export async function listPlans(
  db: Pick<Tx, "select">,
  q: Paging & { after?: string | undefined; archived: "false" | "true" | "any" },
) {
  const filters = and(
    q.archived === "false" ? isNull(payPlan.archivedAt) : undefined,
    q.archived === "true" ? isNotNull(payPlan.archivedAt) : undefined,
  );
  const rows = await db
    .select()
    .from(payPlan)
    .where(and(filters, q.after ? gt(payPlan.id, q.after) : undefined))
    .orderBy(asc(payPlan.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: await withUse(db, rows), total: await countOf(db, q, payPlan, filters) };
}

// ---------------------------------------------------------------------------
// A terminal's pay settings, for programs from before plans: once there are
// plans they are the settings of the plan the terminal became.

type TerminalPay = Pick<
  typeof terminal.$inferSelect,
  (typeof SCHEDULE)[number] | keyof ReturnType<typeof payRateChanges>["set"]
>;

// The terminals with their plan's rates and schedule in place of their own:
// the company's plan where none is linked, which pays whoever is hired there.
export async function withPlanPay<T extends TerminalPay & { payPlanId: string | null }>(
  db: Pick<Tx, "select">,
  rows: T[],
): Promise<T[]> {
  const ids = [...new Set(rows.flatMap((r) => (r.payPlanId ? [r.payPlanId] : [])))];
  if (!rows.length) return rows;
  const plans = await db
    .select()
    .from(payPlan)
    .where(or(eq(payPlan.isDefault, true), ids.length ? inArray(payPlan.id, ids) : undefined));
  const company = plans.find((p) => p.isDefault);
  return rows.map((r) => {
    const plan = plans.find((p) => p.id === r.payPlanId) ?? company;
    if (!plan) return r;
    const own = Object.fromEntries(
      Object.keys(plan)
        .filter((k) => k in r && !OWN_COLUMNS.has(k))
        .map((k) => [k, plan[k as keyof PayPlanRow]]),
    );
    return { ...r, ...own };
  });
}
const OWN_COLUMNS: ReadonlySet<string> = new Set([
  "id",
  "tenantId",
  "name",
  "notes",
  "isDefault",
  "archivedAt",
  "createdBy",
  "createdAt",
  "updatedAt",
]);

export async function planShownFor(db: Pick<Tx, "select">, terminalId: string): Promise<string | null> {
  const [at] = await db
    .select({ planId: terminal.payPlanId })
    .from(terminal)
    .where(eq(terminal.id, terminalId));
  return at ? (at.planId ?? (await companyPlan(db))?.id ?? null) : null;
}

export async function planToChangeFor(tx: Tx, actor: SignedIn, terminalId: string): Promise<string | null> {
  await lockFleet(tx);
  const [at] = await tx
    .select({ id: terminal.id, payPlanId: terminal.payPlanId })
    .from(terminal)
    .where(eq(terminal.id, terminalId));
  return at ? planOfTerminal(tx, actor, at) : null;
}

// The plan a write to this terminal's pay settings goes to; null: there are
// no plans yet, and it goes to the terminal. Refused when the plan is not this
// terminal's alone, since others' pay would change with it.
export async function planOfTerminal(
  tx: Tx,
  actor: SignedIn,
  at: { id: string; payPlanId: string | null },
): Promise<string | null> {
  const company = await companyPlan(tx);
  if (!company) return null;
  if (at.payPlanId === null) {
    const [based] = await tx
      .select({ id: driver.id })
      .from(driver)
      .where(and(eq(driver.terminalId, at.id), isNull(driver.archivedAt)))
      .limit(1);
    if (based) throw payPlansInUse("Pay is set in pay plans now: change the plan its drivers are on");
    const [named] = await tx.select({ name: terminal.name }).from(terminal).where(eq(terminal.id, at.id));
    const plan = await createPlan(tx, actor, {
      name: await freePlanName(tx, named?.name ?? "Terminal"),
      copyOf: company.id,
    });
    await tx.update(terminal).set({ payPlanId: plan.id }).where(eq(terminal.id, at.id));
    return plan.id;
  }
  const [other] = await tx
    .select({ id: terminal.id })
    .from(terminal)
    .where(and(eq(terminal.payPlanId, at.payPlanId), ne(terminal.id, at.id)))
    .limit(1);
  const [group] = await tx
    .select({ id: fleet.id })
    .from(fleet)
    .where(eq(fleet.payPlanId, at.payPlanId))
    .limit(1);
  const [away] = await tx
    .select({ id: driver.id })
    .from(driver)
    .leftJoin(fleet, eq(fleet.id, driver.fleetId))
    .where(
      and(
        isNull(driver.archivedAt),
        eq(sql`coalesce(${driver.payPlanId}, ${fleet.payPlanId}, ${company.id}::uuid)`, at.payPlanId),
        or(isNull(driver.terminalId), ne(driver.terminalId, at.id)),
      ),
    )
    .limit(1);
  if (other || group || away)
    throw payPlansInUse("Drivers elsewhere are on this terminal's pay plan too: change the plan itself");
  return at.payPlanId;
}

// ---------------------------------------------------------------------------
// Who is on which plan.

// Whether putting these drivers in this fleet (null: in none) puts any of them
// on another plan, which takes the right to change pay.
export async function fleetChangesPlan(tx: Tx, driverIds: string[], fleetId: string | null) {
  await lockFleet(tx);
  const company = (await companyPlan(tx))?.id;
  if (!company || !driverIds.length) return false;
  const [to] = fleetId
    ? await tx.select({ planId: fleet.payPlanId }).from(fleet).where(eq(fleet.id, fleetId))
    : [];
  const crew = await tx
    .select({ planId: fleet.payPlanId, fleetId: driver.fleetId })
    .from(driver)
    .leftJoin(fleet, eq(fleet.id, driver.fleetId))
    .where(and(inArray(driver.id, driverIds), isNull(driver.payPlanId)));
  return crew.some((d) => (d.planId ?? company) !== (to?.planId ?? company));
}

// The plan of a driver created without one named: their terminal's, where the
// terminal became a plan other than the company's and they are in no fleet. So
// a program from before plans still sets a driver's pay by their terminal.
export async function planForNew(
  tx: Tx,
  at: { terminalId: string | null; fleetId: string | null },
): Promise<string | null> {
  if (!at.terminalId || at.fleetId) return null;
  const [found] = await tx
    .select({ id: payPlan.id, isDefault: payPlan.isDefault, archivedAt: payPlan.archivedAt })
    .from(terminal)
    .innerJoin(payPlan, eq(payPlan.id, terminal.payPlanId))
    .where(eq(terminal.id, at.terminalId));
  return !found || found.isDefault || found.archivedAt !== null ? null : found.id;
}
