import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { driver } from "./driver.js";
import { expense } from "./expense.js";
import { principal } from "./principal.js";
import { SETTLEMENT_PAY_METHODS } from "./settlement.js";
import { tenantId } from "./tenant.js";

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

// One payment, made outside any settlement statement, that paid a driver back
// for expenses (docs/design/paid-outside.md, docs/STATE_MACHINES.md section 67).
// It says what happened and moves no money. Never edited or deleted: a mistake
// is undone and recorded again. Written only by src/expenses/reimbursements.ts.
export const driverReimbursement = pgTable(
  "driver_reimbursement",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    driverId: uuid("driver_id")
      .notNull()
      .references(() => driver.id),
    paidOn: date("paid_on", { mode: "string" }).notNull(),
    method: text("method", { enum: SETTLEMENT_PAY_METHODS }).notNull(),
    // A check or trace number, or a link to the bank's transaction.
    reference: text("reference"),
    // What its expenses come to.
    amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
    // The books post it like any payment. False: it posts nothing, and the
    // books go on showing the expenses as owed to the driver.
    inBooks: boolean("in_books").notNull().default(false),
    recordedBy: uuid("recorded_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    undoneAt: timestamp("undone_at", { withTimezone: true }),
    undoneBy: uuid("undone_by").references(() => principal.id),
    undoReason: text("undo_reason"),
  },
  (t) => [
    index("driver_reimbursement_driver_idx").on(t.driverId, t.id),
    check("driver_reimbursement_amount", sql`${t.amount} > 0`),
    check("driver_reimbursement_method_known", sql`${t.method} in (${listOf(SETTLEMENT_PAY_METHODS)})`),
    check(
      "driver_reimbursement_undo_whole",
      sql`(${t.undoneAt} is null) = (${t.undoneBy} is null) and (${t.undoneAt} is null) = (${t.undoReason} is null)`,
    ),
  ],
);

// The expenses a payment paid back. live: it is not undone, so no statement
// and no other payment counts the expense.
export const reimbursedExpense = pgTable(
  "reimbursed_expense",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    reimbursementId: uuid("reimbursement_id")
      .notNull()
      .references(() => driverReimbursement.id),
    expenseId: uuid("expense_id")
      .notNull()
      .references(() => expense.id),
    // The part of the expense approved, which is what was paid back.
    amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
    live: boolean("live").notNull().default(true),
  },
  (t) => [
    uniqueIndex("reimbursed_expense_live").on(t.expenseId).where(sql`${t.live}`),
    index("reimbursed_expense_expense_idx").on(t.expenseId),
    index("reimbursed_expense_payment_idx").on(t.reimbursementId),
    check("reimbursed_expense_amount", sql`${t.amount} > 0`),
  ],
);
