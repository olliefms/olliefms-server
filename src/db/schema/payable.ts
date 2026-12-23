import { type SQL, sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { ledgerAccount } from "./accounting.js";
import { document } from "./document.js";
import { expense } from "./expense.js";
import { principal } from "./principal.js";
import { TENANT_COLUMN, tenantId } from "./tenant.js";

// What the fleet owes its vendors (decisions AP1 to AP4,
// docs/operations/accounting.md, docs/STATE_MACHINES.md section 49). Written
// only by src/accounting/payables.ts; the ledger follows by trigger.

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

// The box of Form 1099 a vendor's payments go in; null: not reported.
export const FORM_1099_BOXES = ["nonemployee_compensation", "rents", "other_income"] as const;
export type Form1099Box = (typeof FORM_1099_BOXES)[number];

const stamps = {
  createdBy: uuid("created_by")
    .notNull()
    .references(() => principal.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};
const voided = {
  voidedAt: timestamp("voided_at", { withTimezone: true }),
  voidedBy: uuid("voided_by").references(() => principal.id),
  voidReason: text("void_reason"),
};
const voidWhole = (t: { voidedAt: unknown; voidedBy: unknown; voidReason: unknown }): SQL =>
  sql`(${t.voidedAt} is null) = (${t.voidedBy} is null) and (${t.voidedAt} is null) = (${t.voidReason} is null)`;

// Who the fleet buys from. A taxpayer number is not kept: filing 1099s stays
// outside (AP4), and whoever files them holds the W-9.
export const vendor = pgTable(
  "vendor",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    name: text("name").notNull(),
    // The fleet's customer number with them.
    accountNumber: text("account_number"),
    email: text("email"),
    phone: text("phone"),
    remitTo: text("remit_to"),
    // Days from a bill's date until it is due, when the bill says nothing.
    termsDays: integer("terms_days").notNull().default(30),
    // Where a bill line goes when it names no account.
    defaultAccountId: uuid("default_account_id").references(() => ledgerAccount.id),
    form1099: text("form_1099", { enum: FORM_1099_BOXES }),
    w9ReceivedOn: date("w9_received_on", { mode: "string" }),
    notes: text("notes"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    ...stamps,
  },
  (t) => [
    uniqueIndex("vendor_name_live")
      .on(TENANT_COLUMN, sql`lower(${t.name})`)
      .where(sql`${t.archivedAt} is null`),
    check("vendor_terms", sql`${t.termsDays} between 0 and 365`),
    check(
      "vendor_form_1099_known",
      sql`${t.form1099} is null or ${t.form1099} in (${listOf(FORM_1099_BOXES)})`,
    ),
  ],
);

export const bill = pgTable(
  "bill",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    vendorId: uuid("vendor_id")
      .notNull()
      .references(() => vendor.id),
    // The vendor's own invoice number: one live bill each, so none is paid twice.
    billNumber: text("bill_number").notNull(),
    billedOn: date("billed_on", { mode: "string" }).notNull(),
    dueOn: date("due_on", { mode: "string" }).notNull(),
    // The sum of its lines.
    total: numeric("total", { precision: 12, scale: 2 }).notNull(),
    memo: text("memo"),
    documentId: uuid("document_id").references(() => document.id, { onDelete: "set null" }),
    ...voided,
    ...stamps,
  },
  (t) => [
    uniqueIndex("bill_number_live")
      .on(t.vendorId, sql`lower(${t.billNumber})`)
      .where(sql`${t.voidedAt} is null`),
    index("bill_due_idx").on(t.tenantId, t.dueOn),
    // Finds what names a row that is deleted (src/tenancy/deletion.ts).
    index("bill_document_idx").on(t.documentId).where(sql`${t.documentId} is not null`),
    check("bill_total_positive", sql`${t.total} > 0`),
    check("bill_due_after", sql`${t.dueOn} >= ${t.billedOn}`),
    check("bill_void_whole", voidWhole(t)),
  ],
);

// A cost of its own (account_id), or an expense recorded before, whose cost is
// in the books already (account_id null): the bill then only turns "unpaid
// purchases" into a debt to this vendor. What a line is about is plain ids, as
// on a ledger line.
export const billLine = pgTable(
  "bill_line",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    billId: uuid("bill_id")
      .notNull()
      .references(() => bill.id),
    position: integer("position").notNull(),
    accountId: uuid("account_id").references(() => ledgerAccount.id),
    expenseId: uuid("expense_id").references(() => expense.id, { onDelete: "set null" }),
    // The expense's day: its cost and what it credited are dated then.
    expenseOn: date("expense_on", { mode: "string" }),
    // Less than zero: something taken off the same bill (a core returned).
    amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
    description: text("description"),
    truckId: uuid("truck_id"),
    trailerId: uuid("trailer_id"),
    tripId: uuid("trip_id"),
    loadId: uuid("load_id"),
    // False once the bill is void: its expense may go on another.
    live: boolean("live").notNull().default(true),
  },
  (t) => [
    uniqueIndex("bill_line_position").on(t.billId, t.position),
    uniqueIndex("bill_line_expense_live")
      .on(t.expenseId)
      .where(sql`${t.live} and ${t.expenseId} is not null`),
    check("bill_line_amount_nonzero", sql`${t.amount} <> 0`),
    check("bill_line_one_kind", sql`(${t.accountId} is null) = (${t.expenseOn} is not null)`),
  ],
);

// vendor_credit: no money moves; the vendor owed the fleet (AP1).
export const BILL_PAYMENT_METHODS = [
  "check",
  "ach",
  "wire",
  "card",
  "cash",
  "other",
  "vendor_credit",
] as const;
export type BillPaymentMethod = (typeof BILL_PAYMENT_METHODS)[number];

export const billPayment = pgTable(
  "bill_payment",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    vendorId: uuid("vendor_id")
      .notNull()
      .references(() => vendor.id),
    paidOn: date("paid_on", { mode: "string" }).notNull(),
    method: text("method", { enum: BILL_PAYMENT_METHODS }).notNull(),
    // Where the money came from, or what a vendor's credit takes back. Null:
    // the account the `bank` rule names.
    accountId: uuid("account_id").references(() => ledgerAccount.id),
    reference: text("reference"),
    // The sum of what it paid on each bill.
    amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
    notes: text("notes"),
    ...voided,
    ...stamps,
  },
  (t) => [
    index("bill_payment_vendor_idx").on(t.vendorId, t.paidOn),
    check("bill_payment_method_known", sql`${t.method} in (${listOf(BILL_PAYMENT_METHODS)})`),
    check("bill_payment_amount_positive", sql`${t.amount} > 0`),
    check("bill_payment_credit_account", sql`${t.method} <> 'vendor_credit' or ${t.accountId} is not null`),
    check("bill_payment_void_whole", voidWhole(t)),
  ],
);

export const billPaymentApplication = pgTable(
  "bill_payment_application",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    paymentId: uuid("payment_id")
      .notNull()
      .references(() => billPayment.id),
    billId: uuid("bill_id")
      .notNull()
      .references(() => bill.id),
    amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
    // What of it paid each of the bill's lines, in cents, in their order:
    // worked out once against what was paid then, for the cash basis.
    shares: bigint("shares", { mode: "number" }).array().notNull(),
  },
  (t) => [
    uniqueIndex("bill_payment_application_once").on(t.paymentId, t.billId),
    index("bill_payment_application_bill_idx").on(t.billId),
    check("bill_payment_application_positive", sql`${t.amount} > 0`),
  ],
);
