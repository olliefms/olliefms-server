import { and, eq } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { bill, billLine, vendor } from "../db/schema/index.js";
import { accountingState } from "../http/problems.js";

// The bill lock (AP2): what a live bill counts doesn't change until the bill
// is void or no longer names it. Its own module so the expense store can use
// it without importing the payables store. The caller has locked the expense;
// a bill locks it too before naming it.
export async function assertNotBilled(tx: Pick<Tx, "select">, expenseId: string, what: string) {
  const [on] = await tx
    .select({ id: bill.id, number: bill.billNumber, vendor: vendor.name })
    .from(billLine)
    .innerJoin(bill, eq(bill.id, billLine.billId))
    .innerJoin(vendor, eq(vendor.id, bill.vendorId))
    .where(and(eq(billLine.expenseId, expenseId), eq(billLine.live, true)))
    .limit(1);
  if (on) {
    throw accountingState(
      `${what}: it is on bill ${on.number} from ${on.vendor}. Take it off that bill, or void the bill, first`,
      { billId: on.id },
    );
  }
}
