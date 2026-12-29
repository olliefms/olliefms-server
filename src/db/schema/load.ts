import { type SQL, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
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
import { TRAILER_TYPES } from "./asset.js";
import { customer, MAX_ARRIVAL_GRACE } from "./customer.js";
import { facility } from "./facility.js";
import { factor } from "./factoring.js";
import { MILES_SOURCES, milesSourceChecks } from "./miles.js";
import { principal } from "./principal.js";
import { TENANT_COLUMN, tenantId } from "./tenant.js";

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

// freight: goods that move, with pickup and delivery stops. administrative:
// money on a freight bill with nothing behind it to move (a weekly guarantee,
// detention-only or layover billing), so it has no stops.
export const LOAD_KINDS = ["freight", "administrative"] as const;
export type LoadKind = (typeof LOAD_KINDS)[number];

// What a load is, as far as the customer and the books go. Whether it is
// assigned, dispatched or delivered is not stored: trips (R22) say that.
export const LOAD_STATUSES = ["open", "cancelled", "invoiced"] as const;
export type LoadStatus = (typeof LOAD_STATUSES)[number];

// Why a load (or, from R22, a trip) was cancelled. tonu (truck ordered, not
// used) is a reason like the others, not a separate state. other needs a note.
export const CANCEL_REASONS = [
  "tonu",
  "customer_cancelled",
  "no_driver_available",
  "equipment_failure",
  "weather",
  "other",
] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];

// A customer order. Its planned stops and revenue lines are rows of their
// own (load_stop, load_rate_item) with stable ids, so changing one stop or one
// field never rewrites the rest. Status follows from the cancellation columns
// and the invoice it is billed on, and cannot disagree with them.
// src/loads/store.ts is the code that writes it; src/invoices/store.ts sets
// and clears invoice_id.
export const load = pgTable(
  "load",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    // The number the load is known by, often the customer's own. Unique per
    // customer among loads not cancelled, ignoring case, so a cancelled and
    // re-tendered load can carry its number again.
    loadNumber: text("load_number").notNull(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customer.id),
    kind: text("kind", { enum: LOAD_KINDS }).notNull().default("freight"),
    // The customer's reference for the load (an order, PO or pro number).
    customerRef: text("customer_ref"),
    commodity: text("commodity"),
    weightLbs: integer("weight_lbs"),
    pieceCount: integer("piece_count"),
    equipmentType: text("equipment_type"),
    // Billed or planned miles: entered by a person, or filled in from the
    // truck route while the load is open (fillLoadMiles).
    miles: numeric("miles", { precision: 8, scale: 1 }),
    // Whose number it is (milesSourceOf).
    milesSource: text("miles_source", { enum: MILES_SOURCES }),
    // What the freight is worth, as the customer states it: dispatch warns
    // when it is more than the cargo cover (PI17).
    cargoValue: numeric("cargo_value", { precision: 12, scale: 2 }),
    // Placarded hazardous materials: dispatch wants a hazmat registration
    // and a driver with the H or X endorsement (PI17).
    hazmat: boolean("hazmat").notNull().default(false),
    // For the driver: shown with the load on a driver's trip (R22).
    specialInstructions: text("special_instructions"),
    // For the office only.
    notes: text("notes"),
    // Null: the customer's.
    arrivalGraceMinutes: integer("arrival_grace_minutes"),
    // Lowercase, trimmed and distinct, in the order given.
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelledBy: uuid("cancelled_by").references(() => principal.id),
    cancelReason: text("cancel_reason", { enum: CANCEL_REASONS }),
    cancelNote: text("cancel_note"),
    // The invoice the load is billed on now; null while not invoiced. A voided
    // invoice is kept, but no load points at it.
    invoiceId: uuid("invoice_id").references((): AnyPgColumn => invoice.id),
    status: text("status", { enum: LOAD_STATUSES })
      .notNull()
      .generatedAlwaysAs(
        (): SQL =>
          sql`case when invoice_id is not null then 'invoiced' when cancelled_at is not null then 'cancelled' else 'open' end`,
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
  (table) => [
    check(
      "load_arrival_grace_range",
      sql`${table.arrivalGraceMinutes} between 0 and ${sql.raw(String(MAX_ARRIVAL_GRACE))}`,
    ),
    uniqueIndex("load_customer_number_live")
      .on(table.customerId, sql`lower(${table.loadNumber})`)
      .where(sql`${table.cancelledAt} is null`),
    index("load_customer_idx").on(table.customerId),
    index("load_status_idx").on(table.status),
    index("load_number_idx").on(sql`lower(${table.loadNumber})`),
    // For the list's q search (ilike '%text%'), as on customers and facilities.
    index("load_number_trgm_idx").using("gin", table.loadNumber.op("gin_trgm_ops")),
    index("load_customer_ref_trgm_idx").using("gin", table.customerRef.op("gin_trgm_ops")),
    index("load_tags_idx").using("gin", table.tags),
    check("load_kind_known", sql`${table.kind} in (${listOf(LOAD_KINDS)})`),
    check("load_equipment_type_known", sql`${table.equipmentType} in (${listOf(TRAILER_TYPES)})`),
    check("load_weight_range", sql`${table.weightLbs} between 0 and 1000000`),
    check("load_piece_count_range", sql`${table.pieceCount} between 0 and 1000000`),
    ...milesSourceChecks("load_miles", table.miles, table.milesSource),
    check("load_miles_range", sql`${table.miles} >= 0`),
    check("load_cargo_value_range", sql`${table.cargoValue} >= 0`),
    check("load_cancel_reason_known", sql`${table.cancelReason} in (${listOf(CANCEL_REASONS)})`),
    check(
      "load_cancellation_whole",
      sql`(${table.cancelledAt} is null) = (${table.cancelledBy} is null)
        and (${table.cancelledAt} is null) = (${table.cancelReason} is null)
        and (${table.cancelledAt} is not null or ${table.cancelNote} is null)`,
    ),
    check("load_cancel_other_note", sql`${table.cancelReason} <> 'other' or ${table.cancelNote} is not null`),
    // Several loads share a summary invoice (RC2).
    index("load_invoice_idx").on(table.invoiceId),
    // A cancelled load is invoiced only for a truck ordered and not used.
    check(
      "load_invoice_after_cancel",
      sql`${table.invoiceId} is null or ${table.cancelledAt} is null or ${table.cancelReason} = 'tonu'`,
    ),
  ],
);

export const STOP_TYPES = ["pickup", "delivery"] as const;

// How a stop's time is set. to_schedule: not booked yet (no time; a trip
// carrying it is not dispatched until its first stop is booked). fcfs: first
// come, first served within a window (start and end). appointment: a booked
// time, or a booked window.
export const APPOINTMENT_KINDS = ["to_schedule", "fcfs", "appointment"] as const;
export type AppointmentKind = (typeof APPOINTMENT_KINDS)[number];
export type StopType = (typeof STOP_TYPES)[number];

// How the freight is handled at a stop. pre_loaded and live_load are pickups,
// live_unload and drop_and_hook deliveries; relay is either.
export const SERVICE_TYPES = ["pre_loaded", "live_load", "live_unload", "drop_and_hook", "relay"] as const;
export type ServiceType = (typeof SERVICE_TYPES)[number];
export const SERVICE_TYPES_FOR: Record<StopType, readonly ServiceType[]> = {
  pickup: ["pre_loaded", "live_load", "relay"],
  delivery: ["live_unload", "drop_and_hook", "relay"],
};

// A planned pickup or delivery on a load, at a facility, with its appointment.
// What actually happened there (arrival, departure, ETA) belongs to the trip
// stops that name it (src/db/schema/trip.ts), not to the order.
export const loadStop = pgTable(
  "load_stop",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    loadId: uuid("load_id")
      .notNull()
      .references(() => load.id, { onDelete: "cascade" }),
    // 1 is the first stop.
    position: integer("position").notNull(),
    type: text("type", { enum: STOP_TYPES }).notNull(),
    // Null: not known yet.
    serviceType: text("service_type", { enum: SERVICE_TYPES }),
    facilityId: uuid("facility_id")
      .notNull()
      .references(() => facility.id),
    // The IANA time zone the appointment is kept in: the facility's when the
    // stop was written, unless given. Appointments are shown in it.
    timezone: text("timezone").notNull(),
    appointmentKind: text("appointment_kind", { enum: APPOINTMENT_KINDS }).notNull().default("appointment"),
    // Null only while the stop is to be scheduled.
    appointmentStart: timestamp("appointment_start", { withTimezone: true }),
    // The end of a window; null for a set time.
    appointmentEnd: timestamp("appointment_end", { withTimezone: true }),
    // The facility's or customer's number for this stop (pickup or delivery number).
    reference: text("reference"),
    // Shown in place of the facility's name, for two stops at one facility
    // (Bldg 1A, Bldg 2A-DC). A trip stop's own label wins (issue #20).
    label: text("label"),
    notes: text("notes"),
    // Null: the load's.
    arrivalGraceMinutes: integer("arrival_grace_minutes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("load_stop_position").on(table.loadId, table.position),
    index("load_stop_facility_idx").on(table.facilityId),
    // For the lists' time window (src/trips/search.ts, src/loads/search.ts).
    index("load_stop_appointment_start_idx").on(table.appointmentStart),
    index("load_stop_appointment_end_idx")
      .on(table.appointmentEnd)
      .where(sql`${table.appointmentEnd} is not null`),
    check(
      "load_stop_arrival_grace_range",
      sql`${table.arrivalGraceMinutes} between 0 and ${sql.raw(String(MAX_ARRIVAL_GRACE))}`,
    ),
    check("load_stop_position_range", sql`${table.position} >= 1`),
    check("load_stop_type_known", sql`${table.type} in (${listOf(STOP_TYPES)})`),
    check(
      "load_stop_service_type_fits",
      sql`${table.serviceType} is null
        or (${table.type} = 'pickup' and ${table.serviceType} in (${listOf(SERVICE_TYPES_FOR.pickup)}))
        or (${table.type} = 'delivery' and ${table.serviceType} in (${listOf(SERVICE_TYPES_FOR.delivery)}))`,
    ),
    check(
      "load_stop_appointment_kind_known",
      sql`${table.appointmentKind} in (${listOf(APPOINTMENT_KINDS)})`,
    ),
    check(
      "load_stop_appointment_fits",
      sql`(${table.appointmentKind} = 'to_schedule' and ${table.appointmentStart} is null and ${table.appointmentEnd} is null)
        or (${table.appointmentKind} = 'fcfs' and ${table.appointmentStart} is not null and ${table.appointmentEnd} is not null)
        or (${table.appointmentKind} = 'appointment' and ${table.appointmentStart} is not null)`,
    ),
    check(
      "load_stop_window_order",
      sql`${table.appointmentEnd} is null or ${table.appointmentEnd} >= ${table.appointmentStart}`,
    ),
  ],
);

// What a revenue line is for, so reports can add up linehaul, fuel and
// accessorials without reading descriptions.
export const RATE_ITEM_TYPES = [
  "linehaul",
  "fuel_surcharge",
  "detention",
  "layover",
  "lumper",
  "stop_off",
  "tonu",
  "accessorial",
  "other",
] as const;
export type RateItemType = (typeof RATE_ITEM_TYPES)[number];

// One line of what the customer pays for a load. Shown with rates:read and set
// with rates:write only. A line keeps its id through every edit: a write
// names lines by id, and only lines left out are removed.
export const loadRateItem = pgTable(
  "load_rate_item",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    loadId: uuid("load_id")
      .notNull()
      .references(() => load.id, { onDelete: "cascade" }),
    // 1 is the first line.
    position: integer("position").notNull(),
    type: text("type", { enum: RATE_ITEM_TYPES }).notNull(),
    description: text("description"),
    // Exact, in the fleet's currency; negative for a deduction (a short pay).
    amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
  },
  (table) => [
    uniqueIndex("load_rate_item_position").on(table.loadId, table.position),
    check("load_rate_item_position_range", sql`${table.position} >= 1`),
    check("load_rate_item_type_known", sql`${table.type} in (${listOf(RATE_ITEM_TYPES)})`),
  ],
);

// The revenue lines a load carried when it was cancelled, kept so the booked
// rate survives when the lines are replaced (by a TONU fee, say) while the
// load is cancelled. Written by cancelLoad, each row under the id of the line
// it copies; put back as the load's lines, under those ids, and removed by
// reinstateLoad. Masked by rates:read like the lines themselves.
export const loadBookedRateItem = pgTable(
  "load_booked_rate_item",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    loadId: uuid("load_id")
      .notNull()
      .references(() => load.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    type: text("type", { enum: RATE_ITEM_TYPES }).notNull(),
    description: text("description"),
    amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
  },
  (table) => [
    uniqueIndex("load_booked_rate_item_position").on(table.loadId, table.position),
    check("load_booked_rate_item_position_range", sql`${table.position} >= 1`),
    check("load_booked_rate_item_type_known", sql`${table.type} in (${listOf(RATE_ITEM_TYPES)})`),
  ],
);

// The last number given out for each year, for loads created without one
// (LD-2026-0001, LD-2026-0002, ...). The row lock taken by the increment
// hands out each number once.
export const loadNumberCounter = pgTable(
  "load_number_counter",
  {
    tenantId: tenantId(),
    year: integer("year").notNull(),
    last: integer("last").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.year] })],
);

// What an invoice is now: issued (owed in full), partial (some of it paid or
// adjusted), paid (nothing owed), or void. Overdue is not a state: it is an
// invoice with a balance past its due date, worked out when read.
export const INVOICE_STATUSES = ["issued", "partial", "paid", "void"] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

// standard: one load. summary: several loads of one customer on one bill.
// supplemental: lines added to loads after they were billed, naming the
// invoice it supplements (decision RC3).
export const INVOICE_KINDS = ["standard", "summary", "supplemental"] as const;
export type InvoiceKind = (typeof INVOICE_KINDS)[number];

// A bill sent to a customer, for the loads its invoice_load rows name. Its number is unique
// for ever, a voided invoice included, and never reused. The bill-to party and
// the lines are copied in when it is issued, so changing the customer or the
// load later never changes an invoice that went out. Voiding keeps the row.
// src/invoices/store.ts is the code that writes it.
export const invoice = pgTable(
  "invoice",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    invoiceNumber: text("invoice_number").notNull(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customer.id),
    kind: text("kind", { enum: INVOICE_KINDS }).notNull().default("standard"),
    // The invoice a supplemental one adds to; null for any other kind.
    supplementsId: uuid("supplements_id").references((): AnyPgColumn => invoice.id),
    invoicedOn: date("invoiced_on").notNull(),
    dueOn: date("due_on").notNull(),
    // The customer's payment terms when it was issued (null: due on receipt).
    paymentTermsDays: integer("payment_terms_days"),
    // The bill-to party as it was when the invoice was issued.
    billToName: text("bill_to_name").notNull(),
    billToLine1: text("bill_to_line1"),
    billToLine2: text("bill_to_line2"),
    billToCity: text("bill_to_city"),
    billToState: text("bill_to_state"),
    billToPostalCode: text("bill_to_postal_code"),
    billToCountry: text("bill_to_country"),
    billToEmails: text("bill_to_emails").array().notNull().default(sql`'{}'::text[]`),
    billToMcNumber: text("bill_to_mc_number"),
    // The sum of its lines.
    total: numeric("total", { precision: 12, scale: 2 }).notNull(),
    // The factor it is assigned to (FC3): set at issue from the customer, and
    // changed only by src/factoring while it is on no schedule (or back to
    // the factor that bought it), and cleared by a rejection, chargeback or
    // repurchase.
    factorId: uuid("factor_id").references((): AnyPgColumn => factor.id),
    // What is still owed: the total less payments applied and adjustments,
    // none of them reversed (RC4). Written only by src/receivables/store.ts
    // (and set to the total at issue), under the invoice's row lock.
    balance: numeric("balance", { precision: 12, scale: 2 }).notNull(),
    notes: text("notes"),
    // The day the balance reached zero; null while anything is owed.
    paidOn: date("paid_on"),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    paidBy: uuid("paid_by").references(() => principal.id),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidedBy: uuid("voided_by").references(() => principal.id),
    voidReason: text("void_reason"),
    // Issued without the customer's required documents, and why (review D3).
    documentsWaivedReason: text("documents_waived_reason"),
    status: text("status", { enum: INVOICE_STATUSES })
      .notNull()
      .generatedAlwaysAs(
        (): SQL =>
          sql`case when voided_at is not null then 'void' when balance <= 0 then 'paid' when balance < total then 'partial' else 'issued' end`,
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
  (table) => [
    uniqueIndex("invoice_number_unique").on(TENANT_COLUMN, sql`lower(${table.invoiceNumber})`),
    index("invoice_supplements_idx").on(table.supplementsId),
    check("invoice_kind_known", sql`${table.kind} in (${listOf(INVOICE_KINDS)})`),
    check(
      "invoice_supplements_kind",
      sql`(${table.kind} = 'supplemental') = (${table.supplementsId} is not null)`,
    ),
    index("invoice_customer_idx").on(table.customerId),
    index("invoice_status_idx").on(table.status),
    index("invoice_number_trgm_idx").using("gin", table.invoiceNumber.op("gin_trgm_ops")),
    check("invoice_due_after_date", sql`${table.dueOn} >= ${table.invoicedOn}`),
    check("invoice_terms_range", sql`${table.paymentTermsDays} between 0 and 365`),
    check("invoice_balance_range", sql`${table.balance} >= 0 and ${table.balance} <= ${table.total}`),
    check("invoice_paid_when_settled", sql`(${table.paidOn} is null) = (${table.balance} > 0)`),
    check(
      "invoice_paid_whole",
      sql`(${table.paidOn} is null) = (${table.paidAt} is null) and (${table.paidOn} is null) = (${table.paidBy} is null)`,
    ),
    check(
      "invoice_void_whole",
      sql`(${table.voidedAt} is null) = (${table.voidedBy} is null)
        and (${table.voidedAt} is null) = (${table.voidReason} is null)`,
    ),
    // A paid invoice is not voided: take the payment off first.
    check("invoice_void_unpaid", sql`${table.voidedAt} is null or ${table.paidOn} is null`),
  ],
);

// The loads an invoice bills (decision RC2): one for a standard invoice, one
// or more for a summary or supplemental one. Written only when the invoice is
// issued; never changed or deleted after. That a load is on at most one live
// standard or summary invoice is load.invoice_id, set under the load's lock.
export const invoiceLoad = pgTable(
  "invoice_load",
  {
    tenantId: tenantId(),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => invoice.id),
    loadId: uuid("load_id")
      .notNull()
      .references((): AnyPgColumn => load.id),
    // 1 is the first load, in the order the loads were given.
    position: integer("position").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.invoiceId, t.loadId] }),
    uniqueIndex("invoice_load_position").on(t.invoiceId, t.position),
    index("invoice_load_load_idx").on(t.loadId),
  ],
);

// One line of an invoice, copied from a load's revenue line when the invoice
// was issued and never changed after. rate_item_id names the line it bills
// while that line exists (null for lines issued before migration 0058 on
// invoices since voided, and once the load's line is removed after a void):
// a revenue line is billed on at most one invoice that is not void, which the
// invoice store checks under the load's row lock.
export const invoiceLine = pgTable(
  "invoice_line",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => invoice.id, { onDelete: "cascade" }),
    loadId: uuid("load_id")
      .notNull()
      .references((): AnyPgColumn => load.id),
    rateItemId: uuid("rate_item_id").references((): AnyPgColumn => loadRateItem.id, { onDelete: "set null" }),
    position: integer("position").notNull(),
    type: text("type", { enum: RATE_ITEM_TYPES }).notNull(),
    description: text("description"),
    amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
  },
  (table) => [
    uniqueIndex("invoice_line_position").on(table.invoiceId, table.position),
    index("invoice_line_rate_item_idx").on(table.rateItemId),
    index("invoice_line_load_idx").on(table.loadId),
    check("invoice_line_position_range", sql`${table.position} >= 1`),
    check("invoice_line_type_known", sql`${table.type} in (${listOf(RATE_ITEM_TYPES)})`),
  ],
);

// The last number given out for each year, for invoices issued without one
// (INV-2026-0001, ...), the year being the fleet's. Works like
// load_number_counter.
export const invoiceNumberCounter = pgTable(
  "invoice_number_counter",
  {
    tenantId: tenantId(),
    year: integer("year").notNull(),
    last: integer("last").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.year] })],
);
