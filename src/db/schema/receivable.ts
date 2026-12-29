import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  date,
  index,
  numeric,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { customer } from "./customer.js";
import { document } from "./document.js";
import { invoice } from "./load.js";
import { principal } from "./principal.js";
import { tenantId } from "./tenant.js";

// Money received from customers and what it paid (decisions RC4 to RC11,
// docs/operations/receivables.md, docs/STATE_MACHINES.md section 42). Every
// row is a fact that happened and is never edited: a mistake is reversed by
// marking the row reversed (or voided), which keeps it. Written only by
// src/receivables/store.ts.

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });
const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));
const money = (name: string) => numeric(name, { precision: 12, scale: 2 });

// paid_to_factor: a factored invoice's debtor paid the factor, as the
// factor reported (FC6).
export const PAYMENT_METHODS = ["check", "ach", "wire", "card", "cash", "other", "paid_to_factor"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

// A payment received: one check, ACH or wire, which may pay many invoices.
// What it has not paid (less refunds) is the payer's credit on account.
export const payment = pgTable(
  "payment",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customer.id),
    method: text("method", { enum: PAYMENT_METHODS }).notNull(),
    // A check number, an ACH trace or a wire reference.
    reference: text("reference"),
    receivedOn: date("received_on").notNull(),
    amount: money("amount").notNull(),
    notes: text("notes"),
    // The remittance advice, when one was uploaded (R24).
    documentId: uuid("document_id").references(() => document.id),
    // Made by PUT /v1/invoices/{id}/payment for one invoice's whole balance:
    // voided on its own once nothing of it is applied (RC7).
    shortcut: boolean("shortcut").notNull().default(false),
    // The carrier's statement it came with (carrierStatement.ts), and is voided
    // with. No foreign key: the two tables would then name each other.
    carrierStatementId: uuid("carrier_statement_id"),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidedBy: uuid("voided_by").references(() => principal.id),
    voidReason: text("void_reason"),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index("payment_customer_idx").on(t.customerId, t.receivedOn),
    index("payment_received_idx").on(t.receivedOn),
    // Finds what names a row that is deleted (src/tenancy/deletion.ts).
    index("payment_document_idx").on(t.documentId).where(sql`${t.documentId} is not null`),
    index("payment_carrier_statement_idx")
      .on(t.carrierStatementId)
      .where(sql`${t.carrierStatementId} is not null`),
    check("payment_amount_positive", sql`${t.amount} > 0`),
    check("payment_method_known", sql`${t.method} in (${listOf(PAYMENT_METHODS)})`),
    check(
      "payment_void_whole",
      sql`(${t.voidedAt} is null) = (${t.voidedBy} is null) and (${t.voidedAt} is null) = (${t.voidReason} is null)`,
    ),
  ],
);

// Part of a payment put against one invoice. Reversed (kept) when taken off.
export const paymentApplication = pgTable(
  "payment_application",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    paymentId: uuid("payment_id")
      .notNull()
      .references(() => payment.id),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => invoice.id),
    amount: money("amount").notNull(),
    // The day it counts from for aging: the payment's date unless given.
    appliedOn: date("applied_on").notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    reversedAt: timestamp("reversed_at", { withTimezone: true }),
    reversedBy: uuid("reversed_by").references(() => principal.id),
    reverseReason: text("reverse_reason"),
  },
  (t) => [
    index("payment_application_payment_idx").on(t.paymentId),
    index("payment_application_invoice_idx").on(t.invoiceId),
    check("payment_application_amount_positive", sql`${t.amount} > 0`),
    check("payment_application_reverse_whole", sql`(${t.reversedAt} is null) = (${t.reversedBy} is null)`),
  ],
);

// What lowers an invoice's balance without money: a short pay, a quick-pay
// discount, a write-off or bad debt (RC6).
export const ADJUSTMENT_KINDS = ["short_pay", "discount", "write_off", "bad_debt"] as const;
export type AdjustmentKind = (typeof ADJUSTMENT_KINDS)[number];
export const ADJUSTMENT_REASONS = [
  "rate_dispute",
  "accessorial_denied",
  "detention_denied",
  "lumper_not_reimbursed",
  "late_delivery",
  "damage_claim",
  "quick_pay_discount",
  "missing_documents",
  "other",
] as const;
export type AdjustmentReason = (typeof ADJUSTMENT_REASONS)[number];

export const invoiceAdjustment = pgTable(
  "invoice_adjustment",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => invoice.id),
    // The payment it was recorded with, for a short pay found on a remittance.
    paymentId: uuid("payment_id").references(() => payment.id),
    kind: text("kind", { enum: ADJUSTMENT_KINDS }).notNull(),
    reason: text("reason", { enum: ADJUSTMENT_REASONS }).notNull(),
    note: text("note"),
    amount: money("amount").notNull(),
    adjustedOn: date("adjusted_on").notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    reversedAt: timestamp("reversed_at", { withTimezone: true }),
    reversedBy: uuid("reversed_by").references(() => principal.id),
    reverseReason: text("reverse_reason"),
  },
  (t) => [
    index("invoice_adjustment_invoice_idx").on(t.invoiceId),
    index("invoice_adjustment_payment_idx").on(t.paymentId),
    check("invoice_adjustment_amount_positive", sql`${t.amount} > 0`),
    check("invoice_adjustment_kind_known", sql`${t.kind} in (${listOf(ADJUSTMENT_KINDS)})`),
    check("invoice_adjustment_reason_known", sql`${t.reason} in (${listOf(ADJUSTMENT_REASONS)})`),
    check("invoice_adjustment_other_noted", sql`${t.reason} <> 'other' or ${t.note} is not null`),
    check("invoice_adjustment_reverse_whole", sql`(${t.reversedAt} is null) = (${t.reversedBy} is null)`),
  ],
);

// Credit on account paid back to the payer.
export const paymentRefund = pgTable(
  "payment_refund",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    paymentId: uuid("payment_id")
      .notNull()
      .references(() => payment.id),
    amount: money("amount").notNull(),
    refundedOn: date("refunded_on").notNull(),
    reference: text("reference"),
    note: text("note"),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    reversedAt: timestamp("reversed_at", { withTimezone: true }),
    reversedBy: uuid("reversed_by").references(() => principal.id),
  },
  (t) => [
    index("payment_refund_payment_idx").on(t.paymentId),
    check("payment_refund_amount_positive", sql`${t.amount} > 0`),
    check("payment_refund_reverse_whole", sql`(${t.reversedAt} is null) = (${t.reversedBy} is null)`),
  ],
);

// A collections log on an invoice (RC11): never changed or deleted. The
// latest note's follow-up and promised dates are the ones that count.
export const invoiceCollectionNote = pgTable(
  "invoice_collection_note",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => invoice.id),
    note: text("note").notNull(),
    // Who was spoken to.
    contact: text("contact"),
    // The day the customer said it would pay.
    promisedOn: date("promised_on"),
    // The day to chase it again.
    followUpOn: date("follow_up_on"),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("invoice_collection_note_invoice_idx").on(t.invoiceId, t.createdAt)],
);

// A customer statement as sent or downloaded (RC10): its PDF is kept, so what
// a customer was told it owed can be shown again.
export const customerStatement = pgTable(
  "customer_statement",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customer.id),
    asOf: date("as_of").notNull(),
    pdf: bytea("pdf").notNull(),
    // Who it was emailed to; empty when only downloaded.
    recipients: text("recipients").array().notNull().default(sql`'{}'::text[]`),
    createdBy: uuid("created_by").references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("customer_statement_customer_idx").on(t.customerId, t.createdAt)],
);
