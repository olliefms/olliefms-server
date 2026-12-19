import { and, eq, isNotNull } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { settlement, settlementLine } from "../db/schema/index.js";
import { Problem } from "../http/problems.js";

// The settlement lock (ST9): what an approved statement counts doesn't change
// until the statement is reopened. Its own module so the trip and expense
// stores can use it without importing the settlement store.

export async function settlementOf(
  tx: Pick<Tx, "select">,
  where: ReturnType<typeof eq>,
): Promise<{ id: string; number: string | null } | undefined> {
  const [row] = await tx
    .select({ id: settlement.id, number: settlement.settlementNumber })
    .from(settlementLine)
    .innerJoin(settlement, eq(settlement.id, settlementLine.settlementId))
    .where(and(where, isNotNull(settlement.approvedAt)))
    .limit(1);
  return row;
}

// Refuses a change to something an approved statement counts. Called by the
// trip, expense and adjustment writers after they lock their row; approval
// takes the fleet lock and then locks the expense and adjustment rows it
// counts, so the two never interleave.
export async function assertNotSettled(
  tx: Pick<Tx, "select">,
  source: { tripId: string } | { expenseId: string } | { adjustmentId: string },
  what: string,
) {
  const where =
    "tripId" in source
      ? eq(settlementLine.tripId, source.tripId)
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
