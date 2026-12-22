import { type SQL, sql } from "drizzle-orm";
import {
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
import { DRIVER_KIND } from "../../fleet/kinds.js";
import { uuidv7 } from "../../ids.js";
import { trailer, truck } from "./asset.js";
import { driver } from "./driver.js";
import { load } from "./load.js";
import { maintenanceRecord } from "./maintenance.js";
import { principal } from "./principal.js";
import { TENANT_COLUMN } from "./tenant.js";
import { trip } from "./trip.js";

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

// What money was spent on (decision E1): one ledger for every kind of cost, a
// truck stop's fuel and a shop's repair invoice alike. Fuel purchases and
// tolls are categories here, not resources of their own.
export const EXPENSE_CATEGORIES = [
  "fuel",
  "toll",
  "scale",
  "lumper",
  "parking",
  "repair",
  "parts",
  "supplies",
  "permit",
  // A premium paid (PI3): the policy itself is a compliance record.
  "insurance",
  "wash",
  // Fuel tax a carrier charged a leased owner-operator (IF13), checked
  // against the truck's own miles and fuel.
  "fuel_tax",
  "other",
] as const;
export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

// Where an expense is in review (E4). Generated from the decision and void
// columns, never stored as a copy.
export const EXPENSE_STATUSES = ["submitted", "approved", "rejected", "voided"] as const;
export type ExpenseStatus = (typeof EXPENSE_STATUSES)[number];

export const EXPENSE_DECISIONS = ["approved", "rejected"] as const;
export type ExpenseDecision = (typeof EXPENSE_DECISIONS)[number];

// Whose money paid (E2): the company's (fleet card, comcheck, check, ACH, a
// bill sent to the fleet) or the driver's own.
export const EXPENSE_PAYERS = ["company", DRIVER_KIND] as const;
export type ExpensePayer = (typeof EXPENSE_PAYERS)[number];

// Who carries the cost in the end (E2): the fleet, or the driver (an
// owner-operator's fuel on the fleet card is charged back).
export const EXPENSE_CHARGE_TO = ["fleet", DRIVER_KIND] as const;
export type ExpenseChargeTo = (typeof EXPENSE_CHARGE_TO)[number];

// Fuel detail (E9), kept for IFTA reports later.
export const FUEL_TYPES = ["diesel", "def", "reefer", "gasoline"] as const;
export type FuelType = (typeof FUEL_TYPES)[number];
export const FUEL_UNITS = ["gal", "l"] as const;
export type FuelUnit = (typeof FUEL_UNITS)[number];

// How the expense came in (E9). Only manual entry for now; an import from a
// fuel card or toll transponder feed comes later and names its transaction in
// external_ref, unique per source, so a second import adds nothing.
export const EXPENSE_SOURCES = ["manual", "import"] as const;
export type ExpenseSource = (typeof EXPENSE_SOURCES)[number];

// One cost: what it was for, how much, who paid and who carries it, and what
// it belongs to (a driver, truck, trailer, trip, load). Receipts are R24
// documents linked to it (document_link.expense_id). A reviewer approves it,
// in full or in part, or rejects it; a rejected one goes back to submitted
// when edited or resubmitted. Approved or rejected expenses are voided, never deleted, so a
// settlement that counted one can still show what happened.
// src/expenses/store.ts is the code that writes it.
export const expense = pgTable(
  "expense",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    category: text("category", { enum: EXPENSE_CATEGORIES }).notNull(),
    // What the receipt says was paid, in US dollars.
    amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
    // The day it was spent, where the fleet is.
    incurredOn: date("incurred_on", { mode: "string" }).notNull(),
    // The moment, when known: it picks the trip and truck when those are left out.
    incurredAt: timestamp("incurred_at", { withTimezone: true }),
    vendor: text("vendor"),
    notes: text("notes"),
    paidBy: text("paid_by", { enum: EXPENSE_PAYERS }).notNull(),
    // Card last four, comcheck number, check number.
    paymentRef: text("payment_ref"),
    chargeTo: text("charge_to", { enum: EXPENSE_CHARGE_TO }).notNull(),
    // To be billed back to the load's customer (a lumper, say).
    billable: boolean("billable").notNull().default(false),
    // A record that goes away is a lost link, not a lost expense.
    driverId: uuid("driver_id").references(() => driver.id, { onDelete: "set null" }),
    truckId: uuid("truck_id").references(() => truck.id, { onDelete: "set null" }),
    trailerId: uuid("trailer_id").references(() => trailer.id, { onDelete: "set null" }),
    tripId: uuid("trip_id").references(() => trip.id, { onDelete: "set null" }),
    loadId: uuid("load_id").references(() => load.id, { onDelete: "set null" }),
    // The maintenance job this cost belongs to (decision MA3): one job can
    // carry several (the shop invoice, parts, the tow).
    maintenanceId: uuid("maintenance_id").references(() => maintenanceRecord.id, { onDelete: "set null" }),
    // A US state, Canadian province or Mexican state code, uppercase.
    jurisdiction: text("jurisdiction"),
    fuelType: text("fuel_type", { enum: FUEL_TYPES }),
    quantity: numeric("quantity", { precision: 10, scale: 3 }),
    unit: text("unit", { enum: FUEL_UNITS }),
    unitPrice: numeric("unit_price", { precision: 10, scale: 4 }),
    odometer: integer("odometer"),
    source: text("source", { enum: EXPENSE_SOURCES }).notNull().default("manual"),
    externalRef: text("external_ref"),
    // Review (E4): the decision, the part approved, who and when, and a note.
    decision: text("decision", { enum: EXPENSE_DECISIONS }),
    approvedAmount: numeric("approved_amount", { precision: 12, scale: 2 }),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    reviewedBy: uuid("reviewed_by").references(() => principal.id),
    reviewNote: text("review_note"),
    // Reviewed with a pay effect but no receipt, and why (E7).
    documentsWaivedReason: text("documents_waived_reason"),
    // The last time it was rejected and sent back for review: who and when,
    // what they said, and the rejection's note, which the review no longer holds.
    resubmittedAt: timestamp("resubmitted_at", { withTimezone: true }),
    resubmittedBy: uuid("resubmitted_by").references(() => principal.id),
    resubmitNote: text("resubmit_note"),
    rejectionNote: text("rejection_note"),
    // Submitted again after a review, by a resubmission or an edit: voided from
    // then on, never deleted, whatever its status.
    reviewedBefore: boolean("reviewed_before").notNull().default(false),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidedBy: uuid("voided_by").references(() => principal.id),
    voidReason: text("void_reason"),
    status: text("status", { enum: EXPENSE_STATUSES })
      .notNull()
      .generatedAlwaysAs(
        (): SQL =>
          sql`case when voided_at is not null then 'voided' when decision is null then 'submitted' else decision end`,
      ),
    submittedBy: uuid("submitted_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index("expense_status_idx").on(table.status, table.id),
    index("expense_incurred_on_idx").on(table.incurredOn),
    index("expense_driver_idx").on(table.driverId).where(sql`${table.driverId} is not null`),
    index("expense_truck_idx").on(table.truckId).where(sql`${table.truckId} is not null`),
    index("expense_trailer_idx").on(table.trailerId).where(sql`${table.trailerId} is not null`),
    index("expense_maintenance_idx").on(table.maintenanceId).where(sql`${table.maintenanceId} is not null`),
    index("expense_trip_idx").on(table.tripId).where(sql`${table.tripId} is not null`),
    index("expense_load_idx").on(table.loadId).where(sql`${table.loadId} is not null`),
    index("expense_submitted_by_idx").on(table.submittedBy),
    uniqueIndex("expense_external_ref_unique")
      .on(TENANT_COLUMN, table.source, table.externalRef)
      .where(sql`${table.externalRef} is not null`),
    check("expense_category_known", sql`${table.category} in (${listOf(EXPENSE_CATEGORIES)})`),
    check("expense_paid_by_known", sql`${table.paidBy} in (${listOf(EXPENSE_PAYERS)})`),
    check("expense_charge_to_known", sql`${table.chargeTo} in (${listOf(EXPENSE_CHARGE_TO)})`),
    check("expense_source_known", sql`${table.source} in (${listOf(EXPENSE_SOURCES)})`),
    check(
      "expense_fuel_type_known",
      sql`${table.fuelType} is null or ${table.fuelType} in (${listOf(FUEL_TYPES)})`,
    ),
    check("expense_unit_known", sql`${table.unit} is null or ${table.unit} in (${listOf(FUEL_UNITS)})`),
    check("expense_amount_positive", sql`${table.amount} > 0`),
    check("expense_quantity_positive", sql`${table.quantity} is null or ${table.quantity} > 0`),
    check("expense_unit_price_positive", sql`${table.unitPrice} is null or ${table.unitPrice} > 0`),
    check("expense_odometer_range", sql`${table.odometer} is null or ${table.odometer} >= 0`),
    check("expense_quantity_unit", sql`(${table.quantity} is null) = (${table.unit} is null)`),
    check(
      "expense_decision_known",
      sql`${table.decision} is null or ${table.decision} in (${listOf(EXPENSE_DECISIONS)})`,
    ),
    // Approved: some of it, never more than the receipt. Rejected or not
    // reviewed: no approved part.
    check(
      "expense_approved_amount",
      sql`case when ${table.decision} = 'approved'
        then ${table.approvedAmount} > 0 and ${table.approvedAmount} <= ${table.amount}
        else ${table.approvedAmount} is null end`,
    ),
    check(
      "expense_review_whole",
      sql`(${table.decision} is null) = (${table.reviewedAt} is null)
        and (${table.reviewedAt} is null) = (${table.reviewedBy} is null)`,
    ),
    check(
      "expense_resubmission_whole",
      sql`(${table.resubmittedAt} is null) = (${table.resubmittedBy} is null)
        and (${table.resubmittedAt} is not null or (${table.resubmitNote} is null and ${table.rejectionNote} is null))`,
    ),
    check(
      "expense_void_whole",
      sql`(${table.voidedAt} is null) = (${table.voidedBy} is null)
        and (${table.voidedAt} is null) = (${table.voidReason} is null)`,
    ),
  ],
);
