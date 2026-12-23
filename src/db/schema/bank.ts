import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { ledgerAccount, ledgerEntry } from "./accounting.js";
import { principal } from "./principal.js";
import { tenantId } from "./tenant.js";

// Bank and card accounts, what their statements say, and which of it the books
// have (decisions BK1 to BK4, docs/operations/accounting.md,
// docs/STATE_MACHINES.md section 50). Written only by src/accounting/bank.ts.
// None of it posts to the ledger.
//
// An amount is money in: above zero raises the account's balance in the ledger
// (a debit), a charge on a card is below zero.

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

export const BANK_ACCOUNT_KINDS = ["bank", "card"] as const;
export type BankAccountKind = (typeof BANK_ACCOUNT_KINDS)[number];

// How to read an account's CSV: a column by its heading, or by its number
// (from 1) in a file with no headings. Kept from the last file loaded.
export type BankCsvFormat = {
  columns?:
    | {
        date: string | number;
        amount?: string | number | undefined;
        moneyIn?: string | number | undefined;
        moneyOut?: string | number | undefined;
        description?: string | number | undefined;
        reference?: string | number | undefined;
        id?: string | number | undefined;
        direction?: string | number | undefined;
      }
    | undefined;
  dates?: "mdy" | "dmy" | "ymd" | undefined;
  // The file shows charges above zero, as many card files do.
  flip?: boolean | undefined;
};

export const bankAccount = pgTable(
  "bank_account",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    // Its account in the ledger.
    accountId: uuid("account_id")
      .notNull()
      .references(() => ledgerAccount.id),
    kind: text("kind", { enum: BANK_ACCOUNT_KINDS }).notNull(),
    institution: text("institution"),
    last4: text("last4"),
    csvFormat: jsonb("csv_format").$type<BankCsvFormat>(),
    // The last day proved by a reconciliation that stands.
    reconciledThrough: date("reconciled_through", { mode: "string" }),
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
    uniqueIndex("bank_account_ledger_account").on(t.accountId),
    check("bank_account_kind_known", sql`${t.kind} in (${listOf(BANK_ACCOUNT_KINDS)})`),
  ],
);

export const bankImport = pgTable(
  "bank_import",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    bankAccountId: uuid("bank_account_id")
      .notNull()
      .references(() => bankAccount.id),
    name: text("name"),
    added: integer("added").notNull(),
    // There already, and dated in days already reconciled.
    known: integer("known").notNull(),
    reconciled: integer("reconciled").notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("bank_import_account_idx").on(t.bankAccountId, t.id)],
);

// One line of a statement, as the bank gave it. Never changed; only ignored.
export const bankLine = pgTable(
  "bank_line",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    bankAccountId: uuid("bank_account_id")
      .notNull()
      .references(() => bankAccount.id),
    importId: uuid("import_id")
      .notNull()
      .references(() => bankImport.id),
    postedOn: date("posted_on", { mode: "string" }).notNull(),
    amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
    description: text("description").notNull(),
    reference: text("reference"),
    // Tells the line from any other of the account, so none is loaded twice.
    fingerprint: text("fingerprint").notNull(),
    ignoredAt: timestamp("ignored_at", { withTimezone: true }),
    ignoredBy: uuid("ignored_by").references(() => principal.id),
    ignoreReason: text("ignore_reason"),
  },
  (t) => [
    uniqueIndex("bank_line_once").on(t.bankAccountId, t.fingerprint),
    index("bank_line_on_idx").on(t.bankAccountId, t.postedOn, t.id),
    index("bank_line_import_idx").on(t.importId),
    check("bank_line_amount_nonzero", sql`${t.amount} <> 0`),
    check(
      "bank_line_ignored_whole",
      sql`(${t.ignoredAt} is null) = (${t.ignoredBy} is null) and (${t.ignoredAt} is null) = (${t.ignoreReason} is null)`,
    ),
  ],
);

// A bank account proved to a statement (BK4): what the bank says, what the
// books say, and what the bank had not seen yet, as they were then.
export type OutstandingItem = { item: string; on: string; memo: string; amount: number };
export const bankReconciliation = pgTable(
  "bank_reconciliation",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    bankAccountId: uuid("bank_account_id")
      .notNull()
      .references(() => bankAccount.id),
    through: date("through", { mode: "string" }).notNull(),
    statementBalance: numeric("statement_balance", { precision: 14, scale: 2 }).notNull(),
    bookBalance: numeric("book_balance", { precision: 14, scale: 2 }).notNull(),
    outstanding: jsonb("outstanding").$type<OutstandingItem[]>().notNull(),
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
    uniqueIndex("bank_reconciliation_live")
      .on(t.bankAccountId, t.through)
      .where(sql`${t.reopenedAt} is null`),
    check(
      "bank_reconciliation_reopen_whole",
      sql`(${t.reopenedAt} is null) = (${t.reopenedBy} is null) and (${t.reopenedAt} is null) = (${t.reopenReason} is null)`,
    ),
  ],
);

// What a person confirmed: this line of the statement is these items of the
// books. With no line, the items were ticked off by hand (a paper statement,
// or what came before the first file).
export const bankMatch = pgTable(
  "bank_match",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    bankAccountId: uuid("bank_account_id")
      .notNull()
      .references(() => bankAccount.id),
    bankLineId: uuid("bank_line_id").references(() => bankLine.id),
    // The day the bank had it: the line's own.
    clearedOn: date("cleared_on", { mode: "string" }).notNull(),
    // The entry written for what the items did not cover, such as a fee.
    entryId: uuid("entry_id").references(() => ledgerEntry.id),
    reconciliationId: uuid("reconciliation_id").references(() => bankReconciliation.id),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("bank_match_line").on(t.bankLineId).where(sql`${t.bankLineId} is not null`),
    index("bank_match_account_idx").on(t.bankAccountId, t.clearedOn),
    index("bank_match_reconciliation_idx").on(t.reconciliationId),
    // Finds what names a row that is deleted (src/tenancy/deletion.ts).
    index("bank_match_entry_idx").on(t.entryId),
  ],
);

// An item is one movement of a record (or one manual entry) on the account,
// with every correction of it: `item` names it, so a match outlives the entry
// that was reversed and posted again.
export const bankMatchItem = pgTable(
  "bank_match_item",
  {
    tenantId: tenantId(),
    matchId: uuid("match_id")
      .notNull()
      .references(() => bankMatch.id),
    position: integer("position").notNull(),
    item: text("item").notNull(),
    amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
    // As they were when it was confirmed. booked is all the books had of the
    // item, matched or not: when that is different now, the record changed.
    booked: numeric("booked", { precision: 14, scale: 2 }).notNull(),
    itemOn: date("item_on", { mode: "string" }).notNull(),
    memo: text("memo").notNull(),
  },
  (t) => [
    uniqueIndex("bank_match_item_once").on(t.matchId, t.item),
    index("bank_match_item_item_idx").on(t.item),
    check("bank_match_item_amount_nonzero", sql`${t.amount} <> 0`),
  ],
);
