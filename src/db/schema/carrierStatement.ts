import { type SQL, sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { truck } from "./asset.js";
import { customer } from "./customer.js";
import { document } from "./document.js";
import { EXPENSE_CATEGORIES, expense } from "./expense.js";
import { load, RATE_ITEM_TYPES } from "./load.js";
import { principal } from "./principal.js";
import { ADJUSTMENT_REASONS } from "./receivable.js";
import { TENANT_COLUMN, tenantId } from "./tenant.js";

// Statements a carrier sends an owner-operator leased to it (Landstar's weekly
// one, say): what each load paid, what was taken off, and what was sent
// (docs/design/carrier-statements.md, docs/STATE_MACHINES.md). Not the
// statements the company makes for its own drivers (settlement.ts). The
// carrier is a customer: its loads are what the statement pays. Written only
// by src/carrierStatements/store.ts.

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));
const money = (name: string) => numeric(name, { precision: 12, scale: 2 });

export const CARRIER_STATEMENT_STATUSES = ["draft", "recorded", "void"] as const;
export type CarrierStatementStatus = (typeof CARRIER_STATEMENT_STATUSES)[number];

export const CARRIER_LINE_KINDS = ["earning", "deduction"] as const;
export type CarrierLineKind = (typeof CARRIER_LINE_KINDS)[number];

// A deduction is a cost, in the expense categories, or money that is still the
// company's or was already: held in escrow, advanced, or paid off a loan.
export const CARRIER_HELD_CATEGORIES = ["escrow", "advance", "loan"] as const;
export type CarrierHeldCategory = (typeof CARRIER_HELD_CATEGORIES)[number];
export const CARRIER_DEDUCTION_CATEGORIES = [...EXPENSE_CATEGORIES, ...CARRIER_HELD_CATEGORIES] as const;
export const CARRIER_LINE_CATEGORIES = [
  ...new Set([...RATE_ITEM_TYPES, ...CARRIER_DEDUCTION_CATEGORIES]),
] as unknown as readonly [
  (typeof RATE_ITEM_TYPES)[number] | (typeof CARRIER_DEDUCTION_CATEGORIES)[number],
  ...Array<(typeof RATE_ITEM_TYPES)[number] | (typeof CARRIER_DEDUCTION_CATEGORIES)[number]>,
];
export type CarrierLineCategory = (typeof CARRIER_LINE_CATEGORIES)[number];

// Who chose a line's category: a person, the carrier's last recorded line
// with the same words, or a guess from the words.
export const CARRIER_CATEGORY_SOURCES = ["given", "remembered", "guessed"] as const;
export type CarrierCategorySource = (typeof CARRIER_CATEGORY_SOURCES)[number];

// What the money for a load does. apply: pays its invoice, and what is short
// stays owed. settle: the same, and what is short is written off as a short
// pay. extra: income of its own. counted: the payment is recorded already.
export const CARRIER_LOAD_TREATMENTS = ["apply", "settle", "extra", "counted"] as const;
export type CarrierLoadTreatment = (typeof CARRIER_LOAD_TREATMENTS)[number];

export const carrierStatement = pgTable(
  "carrier_statement",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customer.id),
    statementNumber: text("statement_number"),
    // The contractor or unit the carrier keeps the account under. Each has its
    // own running balance.
    accountRef: text("account_ref"),
    truckId: uuid("truck_id").references(() => truck.id, { onDelete: "set null" }),
    periodEnd: date("period_end", { mode: "string" }).notNull(),
    // Carried from the statement before; below zero: owed to the carrier.
    openingBalance: money("opening_balance").notNull().default("0"),
    // What the carrier sent. opening + the lines = net + closing.
    netPay: money("net_pay").notNull(),
    // Carried to the next one.
    closingBalance: money("closing_balance").notNull().default("0"),
    paidOn: date("paid_on", { mode: "string" }),
    paymentReference: text("payment_reference"),
    // As printed, for reference.
    escrowBalance: money("escrow_balance"),
    ytdEarnings: money("ytd_earnings"),
    notes: text("notes"),
    documentId: uuid("document_id").references(() => document.id, { onDelete: "set null" }),
    // For comparison only: an old statement whose money is in the records already.
    historyOnly: boolean("history_only").notNull().default(false),
    // The part of the opening balance that no recorded statement before it
    // carried over. Kept by the store.
    openingAdjustment: money("opening_adjustment").notNull().default("0"),
    recordedAt: timestamp("recorded_at", { withTimezone: true }),
    recordedBy: uuid("recorded_by").references(() => principal.id),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidedBy: uuid("voided_by").references(() => principal.id),
    voidReason: text("void_reason"),
    status: text("status", { enum: CARRIER_STATEMENT_STATUSES })
      .notNull()
      .generatedAlwaysAs(
        (): SQL =>
          sql`case when voided_at is not null then 'void' when recorded_at is not null then 'recorded' else 'draft' end`,
      ),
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
    uniqueIndex("carrier_statement_once")
      .on(
        t.customerId,
        t.periodEnd,
        sql`lower(coalesce(${t.accountRef}, ''))`,
        sql`lower(coalesce(${t.statementNumber}, ''))`,
      )
      .where(sql`${t.voidedAt} is null`),
    index("carrier_statement_period_idx").on(TENANT_COLUMN, t.periodEnd),
    // Finds what names a row that is deleted (src/tenancy/deletion.ts).
    index("carrier_statement_document_idx").on(t.documentId).where(sql`${t.documentId} is not null`),
    check("carrier_statement_net_pay", sql`${t.netPay} >= 0`),
    check("carrier_statement_recorded_whole", sql`(${t.recordedAt} is null) = (${t.recordedBy} is null)`),
    check("carrier_statement_void_recorded", sql`${t.voidedAt} is null or ${t.recordedAt} is not null`),
    check(
      "carrier_statement_void_whole",
      sql`(${t.voidedAt} is null) = (${t.voidedBy} is null) and (${t.voidedAt} is null) = (${t.voidReason} is null)`,
    ),
  ],
);

export const carrierStatementLine = pgTable(
  "carrier_statement_line",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    statementId: uuid("statement_id")
      .notNull()
      .references(() => carrierStatement.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    kind: text("kind", { enum: CARRIER_LINE_KINDS }).notNull(),
    // Null until someone chooses it.
    category: text("category", { enum: CARRIER_LINE_CATEGORIES }),
    categorySource: text("category_source", { enum: CARRIER_CATEGORY_SOURCES }),
    description: text("description").notNull(),
    // What it does to the net: below zero is taken off.
    amount: money("amount").notNull(),
    occurredOn: date("occurred_on", { mode: "string" }),
    // The carrier's number for the load, as printed.
    freightBill: text("freight_bill"),
    loadId: uuid("load_id").references(() => load.id),
    truckId: uuid("truck_id").references(() => truck.id, { onDelete: "set null" }),
    // The load's rate and the company's share of it, when the line prints them.
    gross: money("gross"),
    percent: numeric("percent", { precision: 6, scale: 3 }),
    // Of something taken off over many statements: what it was, and what is left.
    originalBalance: money("original_balance"),
    remainingBalance: money("remaining_balance"),
  },
  (t) => [
    uniqueIndex("carrier_statement_line_position").on(t.statementId, t.position),
    index("carrier_statement_line_load_idx").on(t.loadId).where(sql`${t.loadId} is not null`),
    check("carrier_statement_line_amount", sql`${t.amount} <> 0`),
    check("carrier_statement_line_kind", sql`${t.kind} in (${listOf(CARRIER_LINE_KINDS)})`),
    check(
      "carrier_statement_line_category",
      sql`${t.category} is null
        or (${t.kind} = 'earning' and ${t.category} in (${listOf(RATE_ITEM_TYPES)}))
        or (${t.kind} = 'deduction' and ${t.category} in (${listOf(CARRIER_DEDUCTION_CATEGORIES)}))`,
    ),
    check("carrier_statement_line_source", sql`(${t.category} is null) = (${t.categorySource} is null)`),
  ],
);

// What was chosen for a load's money on a draft and, once recorded, what
// became of it. Its earnings are the lines that name it.
export const carrierStatementLoad = pgTable(
  "carrier_statement_load",
  {
    tenantId: tenantId(),
    statementId: uuid("statement_id")
      .notNull()
      .references(() => carrierStatement.id, { onDelete: "cascade" }),
    loadId: uuid("load_id")
      .notNull()
      .references(() => load.id),
    treatment: text("treatment", { enum: CARRIER_LOAD_TREATMENTS }).notNull(),
    reason: text("reason", { enum: ADJUSTMENT_REASONS }),
    note: text("note"),
    applied: money("applied").notNull().default("0"),
    // No invoice yet: the carrier's credit, until one is issued.
    onAccount: money("on_account").notNull().default("0"),
    shortPaid: money("short_paid").notNull().default("0"),
    extra: money("extra").notNull().default("0"),
    counted: money("counted").notNull().default("0"),
  },
  (t) => [
    primaryKey({ columns: [t.statementId, t.loadId] }),
    index("carrier_statement_load_load_idx").on(t.loadId),
    check("carrier_statement_load_treatment", sql`${t.treatment} in (${listOf(CARRIER_LOAD_TREATMENTS)})`),
  ],
);

// The expense behind a deduction: one entered before that the statement paid,
// or one the statement made. live: the statement is recorded and not void, so
// nothing else may count the expense.
export const carrierStatementExpense = pgTable(
  "carrier_statement_expense",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    statementId: uuid("statement_id")
      .notNull()
      .references(() => carrierStatement.id, { onDelete: "cascade" }),
    lineId: uuid("line_id")
      .notNull()
      .references(() => carrierStatementLine.id, { onDelete: "cascade" }),
    expenseId: uuid("expense_id").references(() => expense.id, { onDelete: "set null" }),
    made: boolean("made").notNull().default(false),
    live: boolean("live").notNull().default(false),
    // The expense's own, so the books can undo what it posted that day.
    amount: money("amount").notNull(),
    expenseOn: date("expense_on", { mode: "string" }).notNull(),
  },
  (t) => [
    uniqueIndex("carrier_statement_expense_live").on(t.expenseId).where(sql`${t.live}`),
    index("carrier_statement_expense_expense_idx").on(t.expenseId),
    index("carrier_statement_expense_statement_idx").on(t.statementId),
    index("carrier_statement_expense_line_idx").on(t.lineId),
    check("carrier_statement_expense_amount", sql`${t.amount} > 0`),
  ],
);
