import { and, asc, desc, eq, inArray, isNull, lt, type SQL, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  driver,
  driverReimbursement,
  type ExpenseCategory,
  expense,
  reimbursedExpense,
  type SettlementPayMethod,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { fleetToday } from "../fleet/common.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
import { cents } from "../loads/store.js";
import { raiseNotification } from "../notifications/raise.js";
import { assertNotSettled } from "../settlements/lock.js";
import { addDays } from "../settlements/schedule.js";
import {
  badInput,
  EXPENSE_KIND,
  type ExpenseRecord,
  expenseState,
  findExpenses,
  payEffectOf,
  unavailable,
} from "./store.js";

// Reimbursements paid to a driver outside a settlement statement
// (docs/design/paid-outside.md, docs/STATE_MACHINES.md section 67). One payment
// covers any number of one driver's expenses, each in full. While it stands,
// no statement counts them and they don't change (assertNotSettled). Undoing it
// puts them back on the next statement. Each write puts one event on every
// expense it touches.

export type ReimbursementRow = typeof driverReimbursement.$inferSelect;
export type ReimbursementRecord = ReimbursementRow & {
  expenses: Array<{
    id: string;
    category: ExpenseCategory;
    vendor: string | null;
    incurredOn: string;
    amount: string;
  }>;
};

export type ReimbursementInput = {
  expenseIds: string[];
  paidOn: string;
  method: SettlementPayMethod;
  reference?: string | null | undefined;
  // What the caller believes they come to.
  amount?: number | undefined;
  inBooks?: boolean | undefined;
};

const label = (e: { category: string; vendor: string | null; incurredOn: string }) =>
  `The ${e.category.replace("_", " ")} expense of ${e.incurredOn}${e.vendor ? ` (${e.vendor})` : ""}`;

// The expenses, locked in id order as an approval locks them.
async function lockExpenses(tx: Tx, ids: string[]) {
  return tx.select().from(expense).where(inArray(expense.id, ids)).orderBy(asc(expense.id)).for("update");
}

function noteChange(tx: Tx, actor: SignedIn, before: ExpenseRecord[], after: ExpenseRecord[]) {
  for (const was of before) {
    const now = after.find((e) => e.id === was.id) as ExpenseRecord;
    writeEvent(tx, {
      type: `${EXPENSE_KIND}.updated`,
      entityKind: EXPENSE_KIND,
      entityId: was.id,
      actor,
      payload: changePayload(EXPENSE_KIND, was, now, ["reimbursement"]),
    });
  }
}

// A payment recorded this many days after it was made is an old one put on
// record, which the driver isn't told of.
const TELL_WITHIN_DAYS = 30;

// Tells the driver that a payment was recorded, or that it was undone, by the
// same rule for both. Nobody is told what they did themselves. A driver who
// settles through another isn't told: the money went to that other one.
async function tellDriver(tx: Tx, actor: SignedIn, row: ReimbursementRow, expenseIds: string[]) {
  if (row.paidOn < addDays(await fleetToday(tx, row.createdAt), -TELL_WITHIN_DAYS)) return;
  const [d] = await tx
    .select({ principalId: driver.principalId, through: driver.settlesThroughDriverId })
    .from(driver)
    .where(eq(driver.id, row.driverId));
  if (!d?.principalId || d.through !== null || d.principalId === actor.principalId) return;
  const undone = row.undoneAt !== null;
  raiseNotification(tx, {
    type: "expense.reimbursed",
    entity: { kind: "driver_reimbursement", id: row.id },
    data: {
      amount: Number(row.amount),
      paidOn: row.paidOn,
      method: row.method,
      expenses: expenseIds.length,
      expenseId: expenseIds.length === 1 ? expenseIds[0] : null,
      undone,
    },
    target: { kind: "principal", principalId: d.principalId },
    key: `expense.reimbursed:${row.id}${undone ? ":undone" : ""}`,
  });
}

// Record that one payment outside a statement paid these expenses back.
export async function recordReimbursement(
  tx: Tx,
  actor: SignedIn,
  input: ReimbursementInput,
  now = new Date(),
): Promise<ReimbursementRecord> {
  const ids = [...new Set(input.expenseIds)].sort();
  if (input.paidOn > (await fleetToday(tx, now))) {
    throw badInput("paidOn", "a payment is not dated in the future");
  }
  const locked = await lockExpenses(tx, ids);
  const missing = ids.find((id) => !locked.some((e) => e.id === id));
  if (missing) throw unavailable("expenseIds", `No expense ${missing}`);
  let total = 0;
  const lines: Array<{ expenseId: string; amount: string }> = [];
  for (const e of locked) {
    const effect = payEffectOf(e);
    if (effect?.kind !== "reimburse" || e.driverId === null) {
      const why =
        e.status !== "approved"
          ? `it is ${e.status}, not approved`
          : e.paidBy !== DRIVER_KIND
            ? "the company paid it"
            : e.driverId === null
              ? "it names no driver"
              : "the driver carries it";
      throw expenseState(`${label(e)} is not owed to a driver: ${why}`, { expenseId: e.id });
    }
    await assertNotSettled(tx, { expenseId: e.id }, `${label(e)} can't be marked paid`);
    if (e.incurredOn > input.paidOn) {
      throw badInput("paidOn", `${label(e)} is later than the payment`);
    }
    total += cents(effect.amount);
    lines.push({ expenseId: e.id, amount: effect.amount.toFixed(2) });
  }
  const driverId = locked[0]?.driverId as string;
  if (locked.some((e) => e.driverId !== driverId)) {
    throw badInput("expenseIds", "one payment pays one driver: these belong to several");
  }
  if (input.amount !== undefined && cents(input.amount) !== total) {
    throw expenseState(
      `These expenses come to ${(total / 100).toFixed(2)}, not ${input.amount.toFixed(2)}: check which ones the payment covered`,
      { amount: total / 100 },
    );
  }
  const before = await findExpenses(tx, ids);
  const [row] = await tx
    .insert(driverReimbursement)
    .values({
      driverId,
      paidOn: input.paidOn,
      method: input.method,
      reference: input.reference ?? null,
      amount: (total / 100).toFixed(2),
      inBooks: input.inBooks ?? false,
      recordedBy: actor.principalId,
      createdAt: now,
    })
    .returning();
  if (!row) throw new Error("recordReimbursement: insert returned no row");
  await tx.insert(reimbursedExpense).values(lines.map((l) => ({ ...l, reimbursementId: row.id })));
  noteChange(tx, actor, before, await findExpenses(tx, ids));
  await tellDriver(tx, actor, row, ids);
  return (await findReimbursement(tx, row.id)) as ReimbursementRecord;
}

// Take it back, with a reason: its expenses are owed again and go on the next
// statement. The row stays. One undone already is left as it is.
export async function undoReimbursement(
  tx: Tx,
  actor: SignedIn,
  id: string,
  reason: string,
  now = new Date(),
): Promise<ReimbursementRecord | undefined> {
  const [row] = await tx
    .select()
    .from(driverReimbursement)
    .where(eq(driverReimbursement.id, id))
    .for("update");
  if (!row) return undefined;
  if (row.undoneAt === null) {
    const ids = (
      await tx
        .select({ id: reimbursedExpense.expenseId })
        .from(reimbursedExpense)
        .where(eq(reimbursedExpense.reimbursementId, id))
    ).map((e) => e.id);
    await lockExpenses(tx, ids);
    const before = await findExpenses(tx, ids);
    await tx.update(reimbursedExpense).set({ live: false }).where(eq(reimbursedExpense.reimbursementId, id));
    const undone = { undoneAt: now, undoneBy: actor.principalId, undoReason: reason };
    await tx.update(driverReimbursement).set(undone).where(eq(driverReimbursement.id, id));
    // The reason stays on the payment: who reads the expense's history may not
    // be allowed to see how the driver was paid.
    noteChange(tx, actor, before, await findExpenses(tx, ids));
    await tellDriver(tx, actor, { ...row, ...undone }, ids);
  }
  return findReimbursement(tx, id);
}

async function withExpenses(
  db: Pick<Tx, "select">,
  rows: ReimbursementRow[],
): Promise<ReimbursementRecord[]> {
  if (!rows.length) return [];
  const lines = await db
    .select({
      reimbursementId: reimbursedExpense.reimbursementId,
      id: expense.id,
      category: expense.category,
      vendor: expense.vendor,
      incurredOn: expense.incurredOn,
      amount: reimbursedExpense.amount,
    })
    .from(reimbursedExpense)
    .innerJoin(expense, eq(expense.id, reimbursedExpense.expenseId))
    .where(
      inArray(
        reimbursedExpense.reimbursementId,
        rows.map((r) => r.id),
      ),
    )
    .orderBy(asc(expense.incurredOn), asc(expense.id));
  return rows.map((r) => ({
    ...r,
    expenses: lines.filter((l) => l.reimbursementId === r.id).map(({ reimbursementId: _, ...l }) => l),
  }));
}

export async function findReimbursement(
  db: Pick<Tx, "select">,
  id: string,
): Promise<ReimbursementRecord | undefined> {
  const rows = await db.select().from(driverReimbursement).where(eq(driverReimbursement.id, id));
  return (await withExpenses(db, rows))[0];
}

// Newest first, by when they were recorded.
export async function listReimbursements(
  db: Pick<Tx, "select">,
  q: Paging & { after?: string | undefined; driverId?: string | undefined; undone?: boolean | undefined },
): Promise<Listed<ReimbursementRecord>> {
  const undone: SQL | undefined =
    q.undone === undefined
      ? undefined
      : q.undone
        ? sql`${driverReimbursement.undoneAt} is not null`
        : isNull(driverReimbursement.undoneAt);
  const filters = and(q.driverId ? eq(driverReimbursement.driverId, q.driverId) : undefined, undone);
  const rows = await db
    .select()
    .from(driverReimbursement)
    .where(and(filters, q.after ? lt(driverReimbursement.id, q.after) : undefined))
    .orderBy(desc(driverReimbursement.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: await withExpenses(db, rows), total: await countOf(db, q, driverReimbursement, filters) };
}
