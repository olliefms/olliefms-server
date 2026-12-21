import { and, eq, isNull } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import {
  customerFactoring,
  factor,
  factoringSchedule,
  factoringScheduleInvoice,
} from "../db/schema/index.js";

// The factor a new invoice for this customer is assigned to (FC2, FC3): the
// customer's named factor, else the default one, when the customer is
// factored; null otherwise, or when that factor is archived. Imports no store,
// so the invoice store can call it.
export async function factorForCustomer(db: Pick<Tx, "select">, customerId: string): Promise<string | null> {
  const [setting] = await db
    .select()
    .from(customerFactoring)
    .where(eq(customerFactoring.customerId, customerId));
  if (setting?.mode !== "factored") return null;
  const [chosen] = await db
    .select({ id: factor.id })
    .from(factor)
    .where(
      and(
        setting.factorId ? eq(factor.id, setting.factorId) : eq(factor.isDefault, true),
        isNull(factor.archivedAt),
      ),
    )
    // Held until the issue commits, so an archive can't slip between.
    .for("share");
  return chosen?.id ?? null;
}

// The schedule an invoice is on (not rejected from), with its number and
// status, if any: such an invoice is the factor's to collect or reject first.
export async function liveScheduleOf(db: Pick<Tx, "select">, invoiceId: string) {
  const [row] = await db
    .select({ number: factoringSchedule.scheduleNumber, status: factoringSchedule.status })
    .from(factoringScheduleInvoice)
    .innerJoin(factoringSchedule, eq(factoringSchedule.id, factoringScheduleInvoice.scheduleId))
    .where(
      and(eq(factoringScheduleInvoice.invoiceId, invoiceId), isNull(factoringScheduleInvoice.rejectedAt)),
    );
  return row;
}
