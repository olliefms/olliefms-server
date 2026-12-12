import { z } from "@hono/zod-openapi";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { EXPENSE_CATEGORIES } from "../db/schema/index.js";
import { mayReadAllExpenses } from "../policy/expenses.js";
import { billableExpensesOf, expenseSummary } from "./store.js";

// The expense figures a trip or load read carries (decision E10), for a
// caller who reads every expense: approved spending by category, and on a
// load the billable expenses with whether a revenue line bills each back.

export const ExpenseSummary = z
  .object({
    total: z.number().openapi({ description: "Approved expenses, US dollars" }),
    byCategory: z.record(z.string(), z.number()),
  })
  .openapi("ExpenseSummary", {
    description: "Approved expenses on it. Shown on a single read, with expenses:read",
  });

export const BillableExpense = z
  .object({
    id: z.string(),
    category: z.enum(EXPENSE_CATEGORIES),
    amount: z.number().openapi({ description: "The approved amount" }),
    billed: z.boolean().openapi({
      description: "The load has a revenue line of the type that bills it back (lumper, accessorial)",
    }),
  })
  .openapi("BillableExpense");

const dollars = (n: number) => n / 100;

export async function expensesOf(
  db: Pick<Tx, "select">,
  p: SignedIn,
  on: { tripId: string } | { loadId: string },
) {
  if (!mayReadAllExpenses(p)) return {};
  const s = await expenseSummary(db, on);
  const expenses = {
    total: dollars(s.total),
    byCategory: Object.fromEntries(Object.entries(s.byCategory).map(([k, v]) => [k, dollars(v)])),
  };
  if (!("loadId" in on)) return { expenses };
  return { expenses, billableExpenses: await billableExpensesOf(db, on.loadId) };
}
