import { and, eq, inArray, isNotNull, type SQL, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { driverReimbursement, reimbursedExpense, settlement, settlementLine } from "../db/schema/index.js";
import { Problem } from "../http/problems.js";

// The settlement lock (ST9): what an approved statement counts doesn't change
// until the statement is reopened. Its own module so the trip and expense
// stores can use it without importing the settlement store.

export async function settlementOf(
  tx: Pick<Tx, "select">,
  where: SQL | undefined,
): Promise<{ id: string; number: string | null } | undefined> {
  const [row] = await tx
    .select({ id: settlement.id, number: settlement.settlementNumber })
    .from(settlementLine)
    .innerJoin(settlement, eq(settlement.id, settlementLine.settlementId))
    .where(and(where, isNotNull(settlement.approvedAt)))
    .limit(1);
  return row;
}

// The approved statement that paid a percentage for one of these trips.
export const sharesSettledOn = async (tx: Pick<Tx, "select">, tripIds: string[]) =>
  tripIds.length
    ? settlementOf(
        tx,
        and(
          inArray(settlementLine.tripId, tripIds),
          eq(settlementLine.kind, "trip_pay"),
          sql`${settlementLine.detail}->>'method' = 'percent'`,
        ),
      )
    : undefined;

// Refuses new loaded miles for a trip when an approved statement paid a
// percentage of a load it shares with another trip (a relay): the share paid
// there was worked out from these miles.
export async function assertSharesNotSettled(tx: Pick<Tx, "select">, otherTripIds: string[], what: string) {
  const on = await sharesSettledOn(tx, otherTripIds);
  if (on) {
    throw new Problem(
      409,
      "settled",
      "Conflict",
      `${what}: statement ${on.number} paid a percentage of a load this trip shares, by these miles. Reopen that statement first, or correct the pay with adjustments`,
      { settlementId: on.id },
    );
  }
}

// Refuses a change to an expense a payment outside a statement paid back.
async function assertNotPaidOutside(tx: Pick<Tx, "select">, expenseId: string, what: string) {
  const [on] = await tx
    .select({ id: driverReimbursement.id, paidOn: driverReimbursement.paidOn })
    .from(reimbursedExpense)
    .innerJoin(driverReimbursement, eq(driverReimbursement.id, reimbursedExpense.reimbursementId))
    .where(and(eq(reimbursedExpense.expenseId, expenseId), eq(reimbursedExpense.live, true)))
    .limit(1);
  if (on) {
    throw new Problem(
      409,
      "expense-state",
      "Conflict",
      `${what}: it was paid back on ${on.paidOn}, outside a statement. Undo that payment first`,
      { reimbursementId: on.id },
    );
  }
}

// Refuses a change to something an approved statement counts, or to an expense
// paid back outside one. Called by the
// trip, expense and adjustment writers after they lock their row; approval
// takes the fleet lock and then locks the expense and adjustment rows it
// counts, so the two never interleave.
export async function assertNotSettled(
  tx: Pick<Tx, "select">,
  // A trip alone: any of its drivers' pay; with a driver: that driver's.
  source: { tripId: string; driverId?: string } | { expenseId: string } | { adjustmentId: string },
  what: string,
) {
  if ("expenseId" in source) await assertNotPaidOutside(tx, source.expenseId, what);
  const where =
    "tripId" in source
      ? and(
          eq(settlementLine.tripId, source.tripId),
          source.driverId === undefined ? undefined : eq(settlementLine.driverId, source.driverId),
        )
      : "expenseId" in source
        ? eq(settlementLine.expenseId, source.expenseId)
        : eq(settlementLine.adjustmentId, source.adjustmentId);
  const on = await settlementOf(tx, where);
  if (on) {
    throw new Problem(
      409,
      "settled",
      "Conflict",
      `${what}: statement ${on.number} counts it. Reopen the statement first, or correct it with an adjustment on the next one`,
      { settlementId: on.id },
    );
  }
}
