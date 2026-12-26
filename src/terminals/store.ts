import { and, asc, eq, gt, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import { driver, facility, terminal, trailer, truck } from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { assertFeature } from "../features/gate.js";
import { lockFleet } from "../fleet/common.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { countOf, type Paging } from "../http/pagination.js";
import {
  defaultTerminal,
  facilityUnavailable,
  nameTaken,
  Problem,
  terminalInUse,
  timezoneMismatch,
} from "../http/problems.js";
import { type PayRatesPatch, payRateChanges } from "../pay/rates.js";
import { companyPlan } from "../payPlans/resolve.js";
import {
  createPlan,
  freePlanName,
  planOfTerminal,
  scheduleColumns,
  updatePlan,
  withPlanPay,
} from "../payPlans/store.js";
import type { PaySchedule } from "../settlements/schedule.js";

// Every write to the terminal table, except the time zone a facility hands on
// to the terminals at it (src/facilities/store.ts). Each runs in its caller's
// transaction and queues its events, which are written at commit.

export type TerminalRow = typeof terminal.$inferSelect;

export type TerminalInput = {
  name: string;
  facilityId?: string | null | undefined;
  timezone?: string | undefined;
  notes?: string | null | undefined;
  isDefault?: boolean | undefined;
  payRates?: PayRatesPatch | undefined;
  // Settlement periods for drivers based here (ST5); null: the fleet's.
  paySchedule?: PaySchedule | null | undefined;
};

export type TerminalPatch = { [K in keyof TerminalInput]?: TerminalInput[K] | undefined } & {
  archived?: boolean | undefined;
};

// Held until commit by every terminal write, so which terminal is the default
// is decided by one writer at a time: the first terminal becomes the default,
// and moving the default never leaves two or none.
export const TERMINAL_WRITE_LOCK = 0x6f6c6c7465;

export const lockTerminals = (tx: Tx) => lockForTenant(tx, TERMINAL_WRITE_LOCK);

const nameTakenProblem = () => nameTaken("Another terminal has this name");

async function guardName<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (err) {
    const { code, constraint } = pgErrorOf(err);
    if (code === UNIQUE_VIOLATION && constraint === "terminal_name_unique") throw nameTakenProblem();
    throw err;
  }
}

// The name check runs before the insert or update so the transaction is not
// spoiled by a unique violation; the index still decides a race.
async function assertNameFree(tx: Tx, name: string, except?: string) {
  const [clash] = await tx
    .select({ id: terminal.id })
    .from(terminal)
    .where(
      and(eq(sql`lower(${terminal.name})`, name.toLowerCase()), except ? ne(terminal.id, except) : undefined),
    )
    .limit(1);
  if (clash) throw nameTakenProblem();
}

// The default terminal other than the one given, made not the default. Its
// id, or null when there was none.
async function clearDefault(tx: Tx, except?: string): Promise<TerminalRow | null> {
  const [was] = await tx
    .update(terminal)
    .set({ isDefault: false })
    .where(and(eq(terminal.isDefault, true), except ? ne(terminal.id, except) : undefined))
    .returning();
  return was ?? null;
}

// The event for the terminal that stopped being the default.
const defaultCleared = (tx: Tx, actor: SignedIn, was: TerminalRow) =>
  event(
    tx,
    actor,
    "terminal.updated",
    was.id,
    changePayload("terminal", { ...was, isDefault: true }, was, ["isDefault"]),
  );

// The facility a terminal is at, or is to be at: it must exist and, when
// active is asked for, not be archived. Share locked, so archiving it or
// changing its time zone waits for this transaction, then sees the terminal.
async function facilityOf(tx: Tx, facilityId: string, active: boolean) {
  const [at] = await tx
    .select({ archivedAt: facility.archivedAt, timezone: facility.timezone })
    .from(facility)
    .where(eq(facility.id, facilityId))
    .for("share");
  if (!at) throw facilityUnavailable("No facility has this id");
  if (active && at.archivedAt !== null) {
    throw facilityUnavailable("The facility is archived; restore it first");
  }
  return at;
}

// A terminal at a facility with a time zone has that time zone: one asked for
// must match it. Otherwise the terminal's own, which it must have.
function timezoneFor(asked: string | undefined, facilityTimezone: string | null, current?: string): string {
  if (facilityTimezone !== null) {
    if (asked !== undefined && asked !== facilityTimezone) {
      throw timezoneMismatch(
        `The terminal's facility is in ${facilityTimezone}; a terminal follows its facility's time zone`,
      );
    }
    return facilityTimezone;
  }
  const zone = asked ?? current;
  if (zone === undefined) {
    throw new Problem(
      400,
      "validation",
      "Validation Failed",
      "timezone is required unless the terminal is at a facility that has one",
    );
  }
  return zone;
}

// An active driver, truck or trailer based at a terminal keeps it from being
// archived. Their writes share lock the terminal row this transaction holds
// for update, so none slips past.
async function assertNothingBasedAt(tx: Tx, id: string) {
  for (const [table, what] of [
    [driver, "drivers"],
    [truck, "trucks"],
    [trailer, "trailers"],
  ] as const) {
    const [based] = await tx
      .select({ id: table.id })
      .from(table)
      .where(and(eq(table.terminalId, id), isNull(table.archivedAt)))
      .limit(1);
    if (based) throw terminalInUse(`Active ${what} are based at this terminal; move or archive them first`);
  }
}

const event = (tx: Tx, actor: SignedIn, type: string, id: string, payload: Record<string, unknown>) =>
  writeEvent(tx, { type, entityKind: "terminal", entityId: id, actor, payload });

// A new terminal. It is the default when asked, or when no terminal is.
export async function createTerminal(tx: Tx, actor: SignedIn, input: TerminalInput): Promise<TerminalRow> {
  // Before the terminals' own lock, as wherever both are taken.
  await lockFleet(tx);
  await lockTerminals(tx);
  await assertNameFree(tx, input.name);
  const at = input.facilityId ? await facilityOf(tx, input.facilityId, true) : null;
  const timezone = timezoneFor(input.timezone, at?.timezone ?? null);
  const [current] = await tx.select({ id: terminal.id }).from(terminal).where(eq(terminal.isDefault, true));
  const isDefault = input.isDefault === true || !current;
  if (input.paySchedule) await assertFeature(tx, "driver_pay");
  const replaced = isDefault ? await clearDefault(tx) : null;
  const { set: rates } = payRateChanges(null, input.payRates);
  // Once there are pay plans, pay settings given here (by a program from
  // before them) become a plan of the terminal's name.
  const paid = Object.values(rates).some((v) => v !== null) || Boolean(input.paySchedule);
  const planned = paid && (await companyPlan(tx)) !== undefined;
  const plan = planned
    ? await createPlan(tx, actor, {
        name: await freePlanName(tx, input.name),
        payRates: input.payRates,
        paySchedule: input.paySchedule,
      })
    : null;
  const [row] = await guardName(
    tx
      .insert(terminal)
      .values({
        name: input.name,
        facilityId: input.facilityId ?? null,
        timezone,
        notes: input.notes ?? null,
        isDefault,
        ...(plan ? { payPlanId: plan.id } : { ...rates, ...scheduleColumns(input.paySchedule ?? null) }),
        createdBy: actor.principalId,
      })
      .returning(),
  );
  if (!row) throw new Error("createTerminal: insert returned no row");
  if (replaced) defaultCleared(tx, actor, replaced);
  event(tx, actor, "terminal.created", row.id, { name: row.name, isDefault: row.isDefault });
  return shown(tx, row);
}

// The terminal as it is after the patch, or undefined when there is none. A
// patch that changes nothing writes nothing.
export async function updateTerminal(
  tx: Tx,
  actor: SignedIn,
  id: string,
  patch: TerminalPatch,
  now = new Date(),
): Promise<TerminalRow | undefined> {
  const paid = patch.payRates !== undefined || patch.paySchedule !== undefined;
  if (paid) await lockFleet(tx);
  await lockTerminals(tx);
  const [stored] = await tx.select().from(terminal).where(eq(terminal.id, id)).for("update");
  if (!stored) return undefined;
  const planned = paid && (await companyPlan(tx)) !== undefined;
  // With its plan's pay, once there are plans; its own columns are unread then.
  const before = planned ? await shown(tx, stored) : stored;
  const archived = patch.archived ?? before.archivedAt !== null;
  const isDefault = patch.isDefault ?? before.isDefault;
  if (before.isDefault && !isDefault) {
    throw defaultTerminal("A terminal stops being the default only when another becomes it");
  }
  if (isDefault && archived) {
    throw defaultTerminal(
      before.isDefault
        ? "The default terminal cannot be archived; make another terminal the default first"
        : "An archived terminal cannot be the default; restore it first",
    );
  }
  const next: Partial<TerminalRow> = {};
  if (patch.name !== undefined && patch.name !== before.name) next.name = patch.name;
  const facilityId = patch.facilityId === undefined ? before.facilityId : patch.facilityId;
  const moving = facilityId !== before.facilityId;
  const restoring = !archived && before.archivedAt !== null;
  if (moving) next.facilityId = facilityId;
  // A terminal moved to or restored onto a facility needs an active one.
  const at = facilityId ? await facilityOf(tx, facilityId, moving || restoring) : null;
  const timezone = timezoneFor(patch.timezone, at?.timezone ?? null, before.timezone);
  if (timezone !== before.timezone) next.timezone = timezone;
  if (patch.notes !== undefined && patch.notes !== before.notes) next.notes = patch.notes;
  if (isDefault !== before.isDefault) next.isDefault = isDefault;
  if (archived !== (before.archivedAt !== null)) {
    if (archived) await assertNothingBasedAt(tx, id);
    next.archivedAt = archived ? now : null;
  }
  if (patch.paySchedule !== undefined) {
    const cols = scheduleColumns(patch.paySchedule);
    if (
      cols.payFrequency !== before.payFrequency ||
      cols.payPeriodAnchor !== before.payPeriodAnchor ||
      cols.payDayOffsetDays !== before.payDayOffsetDays
    ) {
      await assertFeature(tx, "driver_pay");
      Object.assign(next, cols);
    }
  }
  const rates = payRateChanges(before, patch.payRates);
  if (planned) {
    // Only what differs, so saving a terminal's name in a program from before
    // plans is not a change of pay.
    const schedule = PAY_SCHEDULE_COLUMNS.some((k) => k in next);
    for (const k of PAY_SCHEDULE_COLUMNS) delete next[k];
    if (schedule || rates.changed.length) {
      const planId = await planOfTerminal(tx, actor, stored);
      if (planId)
        await updatePlan(tx, actor, planId, {
          payRates: patch.payRates,
          ...(schedule ? { paySchedule: patch.paySchedule } : {}),
        });
    }
    rates.changed = [];
  } else Object.assign(next, rates.set);
  const scheduleKeys: readonly string[] = PAY_SCHEDULE_COLUMNS;
  const changed = Object.keys(next)
    .filter((key) => !(rates.changed as string[]).includes(key) && !scheduleKeys.includes(key))
    .map((key) => (key === "archivedAt" ? "archived" : key));
  if (scheduleKeys.some((k) => k in next)) changed.push("paySchedule");
  if (rates.changed.length) changed.push("payRates");
  if (!changed.length) return findTerminal(tx, id);
  // A change of case alone is the same name to the index, and allowed.
  if (next.name !== undefined) await assertNameFree(tx, next.name, id);
  const replaced = next.isDefault ? await clearDefault(tx, id) : null;
  const [row] = await guardName(tx.update(terminal).set(next).where(eq(terminal.id, id)).returning());
  if (!row) throw new Error("updateTerminal: update returned no row");
  if (replaced) defaultCleared(tx, actor, replaced);
  event(tx, actor, "terminal.updated", row.id, changePayload("terminal", before, row, changed));
  return shown(tx, row);
}

const PAY_SCHEDULE_COLUMNS = ["payFrequency", "payPeriodAnchor", "payDayOffsetDays"] as const;

// As its plan has its pay, once there are plans.
const shown = async (tx: Tx, row: TerminalRow) => (await withPlanPay(tx, [row]))[0] ?? row;

export const findTerminal = async (tx: Pick<Tx, "select">, id: string) =>
  (await withPlanPay(tx, await tx.select().from(terminal).where(eq(terminal.id, id))))[0];

export async function listTerminals(
  db: Pick<Tx, "select">,
  q: Paging & { after?: string | undefined; archived: "false" | "true" | "any" },
) {
  const filters = and(
    q.archived === "false" ? isNull(terminal.archivedAt) : undefined,
    q.archived === "true" ? isNotNull(terminal.archivedAt) : undefined,
  );
  const rows = await db
    .select()
    .from(terminal)
    .where(and(filters, q.after ? gt(terminal.id, q.after) : undefined))
    .orderBy(asc(terminal.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: await withPlanPay(db, rows), total: await countOf(db, q, terminal, filters) };
}
