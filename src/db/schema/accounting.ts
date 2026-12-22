import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigserial,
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
import { principal } from "./principal.js";
import { TENANT_COLUMN, tenantId } from "./tenant.js";

// The general ledger (decisions AC1 to AC16, docs/operations/accounting.md,
// docs/STATE_MACHINES.md section 48). Written only by src/accounting/.
// Entries and lines are append-only (migration 0068 refuses an update or a
// delete), and every entry balances on each basis (a deferred trigger).

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

export const ACCOUNT_TYPES = ["asset", "liability", "equity", "income", "expense"] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

// Which basis a report is on; a line may count on one of them or on both.
export const BOOK_BASES = ["accrual", "cash"] as const;
export type BookBasis = (typeof BOOK_BASES)[number];
export const LINE_BASES = ["both", ...BOOK_BASES] as const;
export type LineBasis = (typeof LINE_BASES)[number];

// The fleet's books: one row once they are open (AC1). No row, nothing posts.
export const accountingBook = pgTable(
  "accounting_book",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    // The first day the books cover. What happened before it only makes
    // opening balances (AC7), dated the day before.
    startsOn: date("starts_on", { mode: "string" }).notNull(),
    fiscalYearStartMonth: integer("fiscal_year_start_month").notNull().default(1),
    // The basis a report uses when it is asked for none.
    basis: text("basis", { enum: BOOK_BASES }).notNull().default("accrual"),
    // What closing a month accrues (AC8).
    accrueRevenue: boolean("accrue_revenue").notNull().default(true),
    accrueDriverPay: boolean("accrue_driver_pay").notNull().default(true),
    // No entry is dated on or before this day (AC9).
    closedThrough: date("closed_through", { mode: "string" }),
    lastEntryNumber: integer("last_entry_number").notNull().default(0),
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
    uniqueIndex("accounting_book_one").on(t.tenantId),
    check("accounting_book_basis_known", sql`${t.basis} in (${listOf(BOOK_BASES)})`),
    check("accounting_book_fiscal_month", sql`${t.fiscalYearStartMonth} between 1 and 12`),
  ],
);

// The chart of accounts. An account named in `control` holds what other
// records add up to (AC6): only the server posts to it.
export const ledgerAccount = pgTable(
  "ledger_account",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    number: text("number").notNull(),
    name: text("name").notNull(),
    type: text("type", { enum: ACCOUNT_TYPES }).notNull(),
    control: text("control"),
    description: text("description"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("ledger_account_number").on(TENANT_COLUMN, sql`lower(${t.number})`),
    uniqueIndex("ledger_account_control").on(TENANT_COLUMN, t.control).where(sql`${t.control} is not null`),
    check("ledger_account_type_known", sql`${t.type} in (${listOf(ACCOUNT_TYPES)})`),
    check("ledger_account_control_kept", sql`${t.control} is null or ${t.archivedAt} is null`),
  ],
);

// Which account a kind of movement posts to, from a day on (AC5). The latest
// rule on or before a movement's day is the one that counts.
export const postingRule = pgTable(
  "posting_rule",
  {
    tenantId: tenantId(),
    key: text("key").notNull(),
    effectiveFrom: date("effective_from", { mode: "string" }).notNull(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => ledgerAccount.id),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.key, t.effectiveFrom] })],
);

export const ENTRY_KINDS = ["posted", "manual", "reversal"] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];

export const ledgerEntry = pgTable(
  "ledger_entry",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    // 1, 2, 3 in the order posted, never reused.
    number: integer("number").notNull(),
    kind: text("kind", { enum: ENTRY_KINDS }).notNull(),
    // The day it counts in the books.
    entryOn: date("entry_on", { mode: "string" }).notNull(),
    // The day it is about. Earlier than entry_on when that day was closed.
    belongsOn: date("belongs_on", { mode: "string" }).notNull(),
    memo: text("memo").notNull(),
    // The record it was posted from, and which of its movements.
    sourceKind: text("source_kind"),
    sourceId: uuid("source_id"),
    movement: text("movement"),
    // A hash of what was posted, to tell whether the record still says so.
    signature: text("signature"),
    // The entry this one undoes. A reversal can be undone too, when a reopened
    // month takes back a change that had to wait for the next one.
    reversesId: uuid("reverses_id").references((): AnyPgColumn => ledgerEntry.id),
    // Null: posted by the server.
    createdBy: uuid("created_by").references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("ledger_entry_number").on(t.tenantId, t.number),
    index("ledger_entry_reverses_idx").on(t.reversesId).where(sql`${t.reversesId} is not null`),
    index("ledger_entry_on_idx").on(t.tenantId, t.entryOn),
    index("ledger_entry_source_idx").on(t.sourceId, t.sourceKind).where(sql`${t.sourceId} is not null`),
    check("ledger_entry_kind_known", sql`${t.kind} in (${listOf(ENTRY_KINDS)})`),
    check("ledger_entry_reversal", sql`(${t.kind} = 'reversal') = (${t.reversesId} is not null)`),
    check(
      "ledger_entry_posted_whole",
      sql`${t.kind} <> 'posted' or (${t.sourceKind} is not null and ${t.sourceId} is not null and ${t.movement} is not null and ${t.signature} is not null)`,
    ),
    check("ledger_entry_not_early", sql`${t.entryOn} >= ${t.belongsOn}`),
  ],
);

// One side of an entry. The records it is about are plain ids, not foreign
// keys: a line outlives an expense's trip or a deleted load, and never changes.
export const ledgerLine = pgTable(
  "ledger_line",
  {
    tenantId: tenantId(),
    entryId: uuid("entry_id")
      .notNull()
      .references(() => ledgerEntry.id),
    position: integer("position").notNull(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => ledgerAccount.id),
    // The posting rule that chose the account; null on a manual line.
    ruleKey: text("rule_key"),
    // Debits positive, credits negative.
    amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
    basis: text("basis", { enum: LINE_BASES }).notNull(),
    description: text("description"),
    customerId: uuid("customer_id"),
    driverId: uuid("driver_id"),
    truckId: uuid("truck_id"),
    trailerId: uuid("trailer_id"),
    tripId: uuid("trip_id"),
    loadId: uuid("load_id"),
    factorId: uuid("factor_id"),
    vendorId: uuid("vendor_id"),
  },
  (t) => [
    primaryKey({ columns: [t.entryId, t.position] }),
    index("ledger_line_account_idx").on(t.accountId),
    check("ledger_line_amount_nonzero", sql`${t.amount} <> 0`),
    check("ledger_line_basis_known", sql`${t.basis} in (${listOf(LINE_BASES)})`),
  ],
);

// Records whose money changed since they were last posted. Filled by database
// triggers in the change's own transaction (migration 0068), emptied by the
// poster. A record that could not be posted stays, with why.
export const ledgerDirty = pgTable(
  "ledger_dirty",
  {
    tenantId: tenantId(),
    id: bigserial("id", { mode: "number" }).primaryKey(),
    sourceKind: text("source_kind").notNull(),
    sourceId: uuid("source_id").notNull(),
    error: text("error"),
    failedAt: timestamp("failed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("ledger_dirty_tenant_idx").on(t.tenantId, t.id)],
);

// Each time the books were closed, and reopened (AC9).
export const accountingClose = pgTable(
  "accounting_close",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    through: date("through", { mode: "string" }).notNull(),
    note: text("note"),
    closedBy: uuid("closed_by")
      .notNull()
      .references(() => principal.id),
    closedAt: timestamp("closed_at", { withTimezone: true }).notNull().defaultNow(),
    reopenedBy: uuid("reopened_by").references(() => principal.id),
    reopenedAt: timestamp("reopened_at", { withTimezone: true }),
    reopenReason: text("reopen_reason"),
  },
  (t) => [
    uniqueIndex("accounting_close_live").on(t.tenantId, t.through).where(sql`${t.reopenedAt} is null`),
    check(
      "accounting_close_reopen_whole",
      sql`(${t.reopenedAt} is null) = (${t.reopenedBy} is null) and (${t.reopenedAt} is null) = (${t.reopenReason} is null)`,
    ),
  ],
);

// A batch of the journal taken to other books (AC14). An entry is in at most
// one batch per basis, so nothing is carried over twice.
export const ledgerExport = pgTable(
  "ledger_export",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    number: integer("number").notNull(),
    through: date("through", { mode: "string" }).notNull(),
    basis: text("basis", { enum: BOOK_BASES }).notNull(),
    entryCount: integer("entry_count").notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("ledger_export_number").on(t.tenantId, t.number)],
);

export const ledgerExportEntry = pgTable(
  "ledger_export_entry",
  {
    tenantId: tenantId(),
    exportId: uuid("export_id")
      .notNull()
      .references(() => ledgerExport.id),
    entryId: uuid("entry_id")
      .notNull()
      .references(() => ledgerEntry.id),
    basis: text("basis", { enum: BOOK_BASES }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.entryId, t.basis] }),
    index("ledger_export_entry_export_idx").on(t.exportId),
  ],
);
