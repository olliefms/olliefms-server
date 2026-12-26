import { type SQL, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { document } from "./document.js";
import { driver } from "./driver.js";
import { expense } from "./expense.js";
import { principal } from "./principal.js";
import { TENANT_COLUMN, tenantId } from "./tenant.js";
import { trip } from "./trip.js";

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

// Driver settlements (decisions ST5 to ST16). A statement counts what a driver
// earned and owes up to its period's end; nothing in OllieFMS moves money.
// src/settlements/ is the code that writes every table here.

// How often a terminal pays (ST5). weekly and biweekly count from an anchor
// date (a period's first day); semimonthly is the 1st to the 15th and the 16th
// to the month's end; monthly the calendar month.
export const PAY_FREQUENCIES = ["weekly", "biweekly", "semimonthly", "monthly"] as const;
export type PayFrequency = (typeof PAY_FREQUENCIES)[number];

// One-off pay items (ST11). bonus, other_earning and escrow_withdrawal add to
// pay; advance, chargeback and other_deduction take from it.
export const PAY_ADJUSTMENT_KINDS = [
  "bonus",
  "other_earning",
  "escrow_withdrawal",
  "advance",
  "chargeback",
  "other_deduction",
] as const;
export type PayAdjustmentKind = (typeof PAY_ADJUSTMENT_KINDS)[number];
export const EARNING_ADJUSTMENTS: readonly PayAdjustmentKind[] = [
  "bonus",
  "other_earning",
  "escrow_withdrawal",
];

// Recurring deductions (ST12). loan and escrow_deposit are optional: taken
// only as far as the statement's pay allows (ST10).
export const PAY_DEDUCTION_KINDS = [
  "insurance",
  "eld",
  "truck_lease",
  "trailer_rent",
  "plates_permits",
  "loan",
  "escrow_deposit",
  "other",
] as const;
export type PayDeductionKind = (typeof PAY_DEDUCTION_KINDS)[number];
export const OPTIONAL_DEDUCTIONS: readonly PayDeductionKind[] = ["loan", "escrow_deposit"];
export const PAY_DEDUCTION_FREQUENCIES = ["every_statement", "monthly"] as const;
export type PayDeductionFrequency = (typeof PAY_DEDUCTION_FREQUENCIES)[number];

export const SETTLEMENT_STATUSES = ["draft", "approved", "paid"] as const;
export type SettlementStatus = (typeof SETTLEMENT_STATUSES)[number];
export const SETTLEMENT_PAY_METHODS = ["ach", "check", "cash", "card", "other"] as const;
export type SettlementPayMethod = (typeof SETTLEMENT_PAY_METHODS)[number];

// What a statement line is (ST6).
export const SETTLEMENT_LINE_KINDS = [
  "trip_pay",
  "reimbursement",
  "expense_deduction",
  "adjustment",
  "deduction",
  "carried_balance",
  // Per diem: up to the IRS limit, and what is over it, which is pay.
  "per_diem",
  "per_diem_excess",
  // What made the driver's pay up to the minimum, and what a trip paid later
  // gives back of it.
  "minimum_pay",
  "minimum_pay_credit",
] as const;
export type SettlementLineKind = (typeof SETTLEMENT_LINE_KINDS)[number];

export const ESCROW_ENTRY_KINDS = ["deposit", "withdrawal", "interest", "opening"] as const;
export type EscrowEntryKind = (typeof ESCROW_ENTRY_KINDS)[number];

// A one-off pay item for a driver (ST11): a bonus, an advance given, a
// chargeback. It waits for the driver's next statement (dated on or before its
// period's end), or is put straight onto a draft statement. One that fixes a
// paid statement names it. Voided, never deleted once on an approved one.
export const payAdjustment = pgTable(
  "pay_adjustment",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    driverId: uuid("driver_id")
      .notNull()
      .references(() => driver.id),
    kind: text("kind", { enum: PAY_ADJUSTMENT_KINDS }).notNull(),
    // Always positive; the kind says which way it goes.
    amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
    // The day it happened, in the driver's terminal's time zone.
    occurredOn: date("occurred_on", { mode: "string" }).notNull(),
    note: text("note").notNull(),
    // An advance's code or check number, a chargeback's invoice number.
    reference: text("reference"),
    // The draft statement it was put on; null: the next one.
    settlementId: uuid("settlement_id").references((): AnyPgColumn => settlement.id, {
      onDelete: "set null",
    }),
    // The paid statement it corrects (ST8).
    correctsSettlementId: uuid("corrects_settlement_id").references((): AnyPgColumn => settlement.id),
    // For an escrow withdrawal: the account it draws on.
    escrowAccountId: uuid("escrow_account_id").references((): AnyPgColumn => escrowAccount.id),
    // The paper behind a chargeback (376.12(h)), or why there is none.
    documentId: uuid("document_id").references(() => document.id),
    documentsWaivedReason: text("documents_waived_reason"),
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
    index("pay_adjustment_driver_idx").on(t.driverId, t.occurredOn),
    // Finds what names a row that is deleted (src/tenancy/deletion.ts).
    index("pay_adjustment_document_idx").on(t.documentId).where(sql`${t.documentId} is not null`),
    index("pay_adjustment_settlement_idx").on(t.settlementId).where(sql`${t.settlementId} is not null`),
    check("pay_adjustment_kind_known", sql`${t.kind} in (${listOf(PAY_ADJUSTMENT_KINDS)})`),
    check("pay_adjustment_amount_positive", sql`${t.amount} > 0`),
    check(
      "pay_adjustment_escrow",
      sql`(${t.kind} = 'escrow_withdrawal') = (${t.escrowAccountId} is not null)`,
    ),
    check(
      "pay_adjustment_void_whole",
      sql`(${t.voidedAt} is null) = (${t.voidedBy} is null) and (${t.voidedAt} is null) = (${t.voidReason} is null)`,
    ),
  ],
);

// A deduction taken from every statement or once a month (ST12): insurance,
// a truck lease, a loan paid off in installments (with a total owed, it stops
// at zero), an escrow deposit (into its account).
export const payDeduction = pgTable(
  "pay_deduction",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    driverId: uuid("driver_id")
      .notNull()
      .references(() => driver.id),
    kind: text("kind", { enum: PAY_DEDUCTION_KINDS }).notNull(),
    description: text("description"),
    amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
    frequency: text("frequency", { enum: PAY_DEDUCTION_FREQUENCIES }).notNull(),
    // The total owed (a loan, a deposit target); null: no end but endsOn.
    totalAmount: numeric("total_amount", { precision: 12, scale: 2 }),
    // Already repaid before it was recorded here.
    startingPaid: numeric("starting_paid", { precision: 12, scale: 2 }).notNull().default("0"),
    startsOn: date("starts_on", { mode: "string" }).notNull(),
    endsOn: date("ends_on", { mode: "string" }),
    // The lease clause it comes from (376.12(h)).
    leaseReference: text("lease_reference"),
    escrowAccountId: uuid("escrow_account_id").references((): AnyPgColumn => escrowAccount.id),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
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
    index("pay_deduction_driver_idx").on(t.driverId),
    check("pay_deduction_kind_known", sql`${t.kind} in (${listOf(PAY_DEDUCTION_KINDS)})`),
    check("pay_deduction_frequency_known", sql`${t.frequency} in (${listOf(PAY_DEDUCTION_FREQUENCIES)})`),
    check("pay_deduction_amount_positive", sql`${t.amount} > 0`),
    check("pay_deduction_total_positive", sql`${t.totalAmount} is null or ${t.totalAmount} > 0`),
    check("pay_deduction_starting_paid", sql`${t.startingPaid} >= 0`),
    check("pay_deduction_dates", sql`${t.endsOn} is null or ${t.endsOn} >= ${t.startsOn}`),
    check("pay_deduction_escrow", sql`(${t.kind} = 'escrow_deposit') = (${t.escrowAccountId} is not null)`),
  ],
);

// A driver's escrow fund (ST13, 49 CFR 376.12(k)): its own ledger, with
// deposits and withdrawals from approved statements, interest the office
// posts, and the balance shown on every statement.
export const escrowAccount = pgTable(
  "escrow_account",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    driverId: uuid("driver_id")
      .notNull()
      .references(() => driver.id),
    name: text("name").notNull(),
    targetAmount: numeric("target_amount", { precision: 12, scale: 2 }),
    minimumAmount: numeric("minimum_amount", { precision: 12, scale: 2 }),
    closedOn: date("closed_on", { mode: "string" }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("escrow_account_driver_idx").on(t.driverId),
    uniqueIndex("escrow_account_name").on(TENANT_COLUMN, t.driverId, sql`lower(${t.name})`),
  ],
);

export const escrowEntry = pgTable(
  "escrow_entry",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    accountId: uuid("account_id")
      .notNull()
      .references(() => escrowAccount.id),
    kind: text("kind", { enum: ESCROW_ENTRY_KINDS }).notNull(),
    // Signed: deposits and interest in, withdrawals out.
    amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
    occurredOn: date("occurred_on", { mode: "string" }).notNull(),
    note: text("note"),
    // The approved statement that made it; reopening that statement removes it.
    settlementId: uuid("settlement_id").references((): AnyPgColumn => settlement.id, { onDelete: "cascade" }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("escrow_entry_account_idx").on(t.accountId, t.occurredOn),
    // Finds what names a row that is deleted (src/tenancy/deletion.ts).
    index("escrow_entry_settlement_idx").on(t.settlementId),
    check("escrow_entry_kind_known", sql`${t.kind} in (${listOf(ESCROW_ENTRY_KINDS)})`),
    check("escrow_entry_amount_nonzero", sql`${t.amount} <> 0`),
  ],
);

// A driver's statement for a pay period (ST8): a draft is worked out live from
// what is payable; approval gives it a number and freezes its lines, which
// locks what they count (ST9); paid records when and how the money went.
export const settlement = pgTable(
  "settlement",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    driverId: uuid("driver_id")
      .notNull()
      .references(() => driver.id),
    periodStart: date("period_start", { mode: "string" }).notNull(),
    periodEnd: date("period_end", { mode: "string" }).notNull(),
    payDate: date("pay_date", { mode: "string" }).notNull(),
    // Given at the first approval and kept through a reopen (ST-<year>-<n>).
    settlementNumber: text("settlement_number"),
    driverNotes: text("driver_notes"),
    internalNotes: text("internal_notes"),
    // Days the driver wasn't available, which lower the minimum pay. Null:
    // nobody has said.
    minimumPayDaysMissed: numeric("minimum_pay_days_missed", { precision: 4, scale: 1 }),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    approvedBy: uuid("approved_by").references(() => principal.id),
    // Frozen at approval: what was earned, taken, carried in and out, and paid.
    earnings: numeric("earnings", { precision: 12, scale: 2 }),
    deductions: numeric("deductions", { precision: 12, scale: 2 }),
    netPay: numeric("net_pay", { precision: 12, scale: 2 }),
    carriedOut: numeric("carried_out", { precision: 12, scale: 2 }),
    paidOn: date("paid_on", { mode: "string" }),
    paidMethod: text("paid_method", { enum: SETTLEMENT_PAY_METHODS }),
    paidReference: text("paid_reference"),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    paidBy: uuid("paid_by").references(() => principal.id),
    status: text("status", { enum: SETTLEMENT_STATUSES })
      .notNull()
      .generatedAlwaysAs(
        (): SQL =>
          sql`case when paid_on is not null then 'paid' when approved_at is not null then 'approved' else 'draft' end`,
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
    index("settlement_driver_idx").on(t.driverId, t.periodEnd),
    index("settlement_status_idx").on(t.status, t.id),
    // One draft per driver at a time: what is payable goes to it.
    uniqueIndex("settlement_one_draft").on(t.driverId).where(sql`${t.approvedAt} is null`),
    uniqueIndex("settlement_number_unique")
      .on(TENANT_COLUMN, sql`lower(${t.settlementNumber})`)
      .where(sql`${t.settlementNumber} is not null`),
    check("settlement_minimum_pay_days", sql`${t.minimumPayDaysMissed} >= 0`),
    check("settlement_period", sql`${t.periodEnd} >= ${t.periodStart}`),
    check(
      "settlement_paid_method_known",
      sql`${t.paidMethod} is null or ${t.paidMethod} in (${listOf(SETTLEMENT_PAY_METHODS)})`,
    ),
    check(
      "settlement_approval_whole",
      sql`(${t.approvedAt} is null) = (${t.approvedBy} is null)
        and (${t.approvedAt} is null) = (${t.netPay} is null)
        and (${t.approvedAt} is null) = (${t.earnings} is null)
        and (${t.approvedAt} is null) = (${t.deductions} is null)
        and (${t.approvedAt} is null) = (${t.carriedOut} is null)
        and (${t.approvedAt} is null or ${t.settlementNumber} is not null)`,
    ),
    check(
      "settlement_paid_whole",
      sql`(${t.paidOn} is null) = (${t.paidAt} is null) and (${t.paidOn} is null) = (${t.paidBy} is null)
        and (${t.paidOn} is null) = (${t.paidMethod} is null)
        and (${t.paidOn} is null or ${t.approvedAt} is not null)`,
    ),
  ],
);

// An approved statement's lines, frozen. Each names what it came from; a
// source is on at most one approved statement (the unique indexes), which is
// the lock of ST9. A draft's lines are worked out on read and never stored.
export const settlementLine = pgTable(
  "settlement_line",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    settlementId: uuid("settlement_id")
      .notNull()
      .references(() => settlement.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    kind: text("kind", { enum: SETTLEMENT_LINE_KINDS }).notNull(),
    // The driver who earned or owes it: the statement's, or a hired driver
    // who settles through them (ST7).
    driverId: uuid("driver_id")
      .notNull()
      .references(() => driver.id),
    occurredOn: date("occurred_on", { mode: "string" }).notNull(),
    description: text("description").notNull(),
    // Signed: earnings positive, deductions negative.
    amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
    tripId: uuid("trip_id").references(() => trip.id),
    expenseId: uuid("expense_id").references(() => expense.id),
    adjustmentId: uuid("adjustment_id").references(() => payAdjustment.id),
    deductionId: uuid("deduction_id").references(() => payDeduction.id),
    carriedFromId: uuid("carried_from_id").references((): AnyPgColumn => settlement.id),
    // The trip's pay as it was worked out, deduction balances, and the like.
    detail: jsonb("detail").$type<Record<string, unknown>>(),
  },
  (t) => [
    // What was made up to a minimum, and given back (src/minimumPay/statement.ts).
    index("settlement_line_minimum_pay")
      .on(t.driverId)
      .where(sql`${t.kind} in ('minimum_pay', 'minimum_pay_credit')`),
    uniqueIndex("settlement_line_position").on(t.settlementId, t.position),
    uniqueIndex("settlement_line_trip").on(t.tripId, t.driverId).where(sql`${t.tripId} is not null`),
    uniqueIndex("settlement_line_expense").on(t.expenseId).where(sql`${t.expenseId} is not null`),
    uniqueIndex("settlement_line_adjustment").on(t.adjustmentId).where(sql`${t.adjustmentId} is not null`),
    uniqueIndex("settlement_line_carried").on(t.carriedFromId).where(sql`${t.carriedFromId} is not null`),
    index("settlement_line_deduction_idx").on(t.deductionId).where(sql`${t.deductionId} is not null`),
    check("settlement_line_kind_known", sql`${t.kind} in (${listOf(SETTLEMENT_LINE_KINDS)})`),
  ],
);

// Items held over from a draft to the next statement (ST6).
export const settlementHold = pgTable(
  "settlement_hold",
  {
    tenantId: tenantId(),
    settlementId: uuid("settlement_id")
      .notNull()
      .references(() => settlement.id, { onDelete: "cascade" }),
    // trip:<tripId>:<driverId>, expense:<id>, adjustment:<id>, deduction:<id>
    itemKey: text("item_key").notNull(),
  },
  (t) => [primaryKey({ columns: [t.settlementId, t.itemKey] })],
);

// The last statement number given out for each year (ST-2026-0001, ...).
export const settlementNumberCounter = pgTable(
  "settlement_number_counter",
  {
    tenantId: tenantId(),
    year: integer("year").notNull(),
    last: integer("last").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.year] })],
);
