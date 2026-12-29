import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  doublePrecision,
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
import { trailer, truck } from "./asset.js";
import { document } from "./document.js";
import { driver } from "./driver.js";
import { expense } from "./expense.js";
import { principal } from "./principal.js";
import { TENANT_COLUMN } from "./tenant.js";
import { trip } from "./trip.js";

// Tolls, plaza by plaza (docs/design/tolls.md, docs/STATE_MACHINES.md section
// 64). What a toll cost the company is an expense; a charge here is the detail
// behind one and moves no money by itself. src/tolls/ is the code that writes.

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));
const id = () =>
  uuid("id")
    .primaryKey()
    .$defaultFn(() => uuidv7());
const by = (name: string) =>
  uuid(name)
    .notNull()
    .references(() => principal.id);
const at = (name: string) => timestamp(name, { withTimezone: true });
const madeAt = () => at("created_at").notNull().defaultNow();

// How a toll company's file is read: which column holds what, by its heading
// or its number, and how its dates and amounts are written.
export const TOLL_COLUMNS = [
  "date",
  "time",
  "enteredAt",
  "posted",
  "amount",
  "fee",
  "agency",
  "entryPlaza",
  "exitPlaza",
  "lane",
  "vehicleClass",
  "tag",
  "plate",
  "plateState",
  "unit",
  "id",
  "type",
  "lat",
  "lng",
] as const;
export type TollColumn = (typeof TOLL_COLUMNS)[number];
export type TollCsvFormat = {
  columns?: Partial<Record<TollColumn, string | number | undefined>> | undefined;
  dates?: "mdy" | "dmy" | "ymd" | undefined;
  // Tolls are below zero in the file. Kept from the first file that shows it.
  negative?: boolean | undefined;
};

// An account with a toll company or a bypass service.
export const tollAccount = pgTable(
  "toll_account",
  {
    id: id(),
    name: text("name").notNull(),
    accountNumber: text("account_number"),
    // Whose clock its files are written in; null: the company's.
    timezone: text("timezone"),
    csvFormat: jsonb("csv_format").$type<TollCsvFormat>(),
    archivedAt: at("archived_at"),
    createdBy: by("created_by"),
    createdAt: madeAt(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("toll_account_name_unique").on(TENANT_COLUMN, sql`lower(${t.name})`)],
);

// A transponder. tag_key is the number as compared: files write one number
// with and without spaces, hyphens and leading zeros.
export const tollTag = pgTable(
  "toll_tag",
  {
    id: id(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => tollAccount.id),
    number: text("number").notNull(),
    tagKey: text("tag_key").notNull(),
    note: text("note"),
    createdBy: by("created_by"),
    createdAt: madeAt(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("toll_tag_key_unique").on(TENANT_COLUMN, t.tagKey),
    index("toll_tag_account_idx").on(t.accountId),
  ],
);

// Which truck or trailer it was in, and when. Null from_at: always until then;
// null until_at: still. The spans of one tag don't overlap (src/tolls/tags.ts).
export const tollTagSpan = pgTable(
  "toll_tag_span",
  {
    id: id(),
    tagId: uuid("tag_id")
      .notNull()
      .references(() => tollTag.id, { onDelete: "cascade" }),
    truckId: uuid("truck_id").references(() => truck.id, { onDelete: "cascade" }),
    trailerId: uuid("trailer_id").references(() => trailer.id, { onDelete: "cascade" }),
    fromAt: at("from_at"),
    untilAt: at("until_at"),
  },
  (t) => [
    index("toll_tag_span_tag_idx").on(t.tagId),
    check("toll_tag_span_one_unit", sql`(${t.truckId} is null) <> (${t.trailerId} is null)`),
    check("toll_tag_span_order", sql`${t.untilAt} > ${t.fromAt}`),
  ],
);

// A known charge given another amount, in cents.
export type TollChange = { id: string; from: number; to: number };

// One file or statement taken in.
export const tollImport = pgTable(
  "toll_import",
  {
    id: id(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => tollAccount.id),
    name: text("name"),
    statementNumber: text("statement_number"),
    statementOn: date("statement_on", { mode: "string" }),
    dueOn: date("due_on", { mode: "string" }),
    // What the statement says is owed, to hold against total.
    amountDue: numeric("amount_due", { precision: 12, scale: 2 }),
    documentId: uuid("document_id").references(() => document.id, { onDelete: "set null" }),
    // Every charge the file held, those known already included.
    total: numeric("total", { precision: 14, scale: 2 }).notNull(),
    added: integer("added").notNull(),
    known: integer("known").notNull(),
    // Known by their id, with another amount now: changed here, or left as they
    // were because an expense counts them already.
    changed: integer("changed").notNull(),
    differs: integer("differs").notNull(),
    payments: integer("payments").notNull(),
    // What it gave another amount, to put back when it is taken out.
    changes: jsonb("changes").$type<TollChange[]>().notNull().default([]),
    createdBy: by("created_by"),
    createdAt: madeAt(),
  },
  (t) => [
    index("toll_import_account_idx").on(t.accountId, t.id),
    index("toll_import_document_idx").on(t.documentId).where(sql`${t.documentId} is not null`),
  ],
);

export const TOLL_CHARGE_KINDS = ["toll", "fee"] as const;
export type TollChargeKind = (typeof TOLL_CHARGE_KINDS)[number];

export const TOLL_MATCHES = ["tag", "plate", "unit", "person"] as const;
export type TollMatch = (typeof TOLL_MATCHES)[number];

// What may be wrong with a charge, judged when it is matched:
// duplicate       the same toll charged twice within minutes
// wrong_vehicle   its tag, plate and unit number belong to different vehicles
// truck_elsewhere the truck's positions were far from the plaza
// truck_parked    the truck stood still for hours around it
// billed_by_plate the truck has a tag, but the plate was billed, which costs more
export const TOLL_FLAGS = [
  "duplicate",
  "wrong_vehicle",
  "truck_elsewhere",
  "truck_parked",
  "billed_by_plate",
] as const;
export type TollFlag = (typeof TOLL_FLAGS)[number];
// Those that keep a charge from being booked until a person has looked. Billed
// by plate is worth knowing and still owed.
export const TOLL_HOLDS: readonly TollFlag[] = [
  "duplicate",
  "wrong_vehicle",
  "truck_elsewhere",
  "truck_parked",
];

export const TOLL_REVIEWS = ["ok", "disputed"] as const;
export type TollReview = (typeof TOLL_REVIEWS)[number];

// One line of a toll statement. Below zero: money back.
export const tollCharge = pgTable(
  "toll_charge",
  {
    id: id(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => tollAccount.id),
    importId: uuid("import_id")
      .notNull()
      .references(() => tollImport.id),
    kind: text("kind", { enum: TOLL_CHARGE_KINDS }).notNull(),
    amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
    // The day where the statement's clock is; the moment, when it says.
    occurredOn: date("occurred_on", { mode: "string" }).notNull(),
    occurredAt: at("occurred_at"),
    enteredAt: at("entered_at"),
    postedOn: date("posted_on", { mode: "string" }),
    agency: text("agency"),
    entryPlaza: text("entry_plaza"),
    exitPlaza: text("exit_plaza"),
    lane: text("lane"),
    vehicleClass: text("vehicle_class"),
    tagNumber: text("tag_number"),
    tagKey: text("tag_key"),
    plate: text("plate"),
    plateState: text("plate_state"),
    unitNumber: text("unit_number"),
    reference: text("reference"),
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    fingerprint: text("fingerprint").notNull(),
    // Whose it is, worked out by src/tolls/match.ts or said by a person.
    truckId: uuid("truck_id").references(() => truck.id, { onDelete: "set null" }),
    trailerId: uuid("trailer_id").references(() => trailer.id, { onDelete: "set null" }),
    driverId: uuid("driver_id").references(() => driver.id, { onDelete: "set null" }),
    tripId: uuid("trip_id").references(() => trip.id, { onDelete: "set null" }),
    matchedBy: text("matched_by", { enum: TOLL_MATCHES }),
    // The truck's positions put it at the plaza then.
    confirmed: boolean("confirmed").notNull().default(false),
    flags: text("flags", { enum: TOLL_FLAGS }).array().notNull().default(sql`'{}'::text[]`),
    review: text("review", { enum: TOLL_REVIEWS }),
    reviewNote: text("review_note"),
    reviewedBy: uuid("reviewed_by").references(() => principal.id),
    reviewedAt: at("reviewed_at"),
    // The expense it is part of. A voided one no longer counts it.
    expenseId: uuid("expense_id").references(() => expense.id, { onDelete: "set null" }),
    // Hung under an expense that was there already, rather than made into one.
    attached: boolean("attached").notNull().default(false),
  },
  (t) => [
    uniqueIndex("toll_charge_once").on(t.accountId, t.fingerprint),
    index("toll_charge_day_idx").on(TENANT_COLUMN, t.occurredOn, t.id),
    index("toll_charge_import_idx").on(t.importId),
    index("toll_charge_tag_idx").on(t.tagKey),
    index("toll_charge_truck_idx").on(t.truckId, t.occurredOn),
    index("toll_charge_trailer_idx").on(t.trailerId).where(sql`${t.trailerId} is not null`),
    index("toll_charge_trip_idx").on(t.tripId).where(sql`${t.tripId} is not null`),
    index("toll_charge_driver_idx").on(t.driverId).where(sql`${t.driverId} is not null`),
    index("toll_charge_expense_idx").on(t.expenseId).where(sql`${t.expenseId} is not null`),
    check("toll_charge_kind_known", sql`${t.kind} in (${listOf(TOLL_CHARGE_KINDS)})`),
    check("toll_charge_match_known", sql`${t.matchedBy} in (${listOf(TOLL_MATCHES)})`),
    check("toll_charge_flags_known", sql`${t.flags} <@ array[${listOf(TOLL_FLAGS)}]::text[]`),
    check("toll_charge_review_known", sql`${t.review} in (${listOf(TOLL_REVIEWS)})`),
    check("toll_charge_amount", sql`${t.amount} <> 0`),
    check("toll_charge_point", sql`(${t.lat} is null) = (${t.lng} is null)`),
    check(
      "toll_charge_review_whole",
      sql`(${t.review} is null) = (${t.reviewedBy} is null) and (${t.review} is null) = (${t.reviewedAt} is null)`,
    ),
  ],
);

// Money paid into a prepaid account. Not a cost: the tolls it pays for are.
export const tollPayment = pgTable(
  "toll_payment",
  {
    id: id(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => tollAccount.id),
    // Null: entered by hand, from a notice.
    importId: uuid("import_id").references(() => tollImport.id),
    paidOn: date("paid_on", { mode: "string" }).notNull(),
    amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
    reference: text("reference"),
    note: text("note"),
    fingerprint: text("fingerprint"),
    createdBy: by("created_by"),
    createdAt: madeAt(),
  },
  (t) => [
    uniqueIndex("toll_payment_once").on(t.accountId, t.fingerprint),
    index("toll_payment_import_idx").on(t.importId).where(sql`${t.importId} is not null`),
    check("toll_payment_amount", sql`${t.amount} <> 0`),
  ],
);
