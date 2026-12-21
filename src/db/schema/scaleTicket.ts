import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { trailer, truck } from "./asset.js";
import { driver } from "./driver.js";
import { expense } from "./expense.js";
import { principal } from "./principal.js";
import { TENANT_COLUMN, tenantId } from "./tenant.js";
import { trip } from "./trip.js";

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

// Whose scale it was. public: a certified scale open to anyone (a truck
// stop's). enforcement: a weigh station. onboard: the truck's own gauges.
export const SCALE_KINDS = ["public", "shipper", "enforcement", "onboard", "other"] as const;
export type ScaleKind = (typeof SCALE_KINDS)[number];

export const AXLE_GROUP_KINDS = ["steer", "drive", "trailer"] as const;
export type AxleGroupKind = (typeof AXLE_GROUP_KINDS)[number];

// Where a group's number of axles comes from: the ticket, the truck's record,
// or the usual number for its kind.
export const AXLE_COUNT_SOURCES = ["given", "truck", "assumed"] as const;
export type AxleCountSource = (typeof AXLE_COUNT_SOURCES)[number];

// What a truck weighed on a scale, as printed on the ticket. Whether it is
// legal is worked out when read (src/scaleTickets/weights.ts), never stored.
// A ticket is corrected or voided, never deleted. src/scaleTickets/store.ts is
// the code that writes all three tables.
export const scaleTicket = pgTable(
  "scale_ticket",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    truckId: uuid("truck_id")
      .notNull()
      .references(() => truck.id),
    driverId: uuid("driver_id").references(() => driver.id),
    // Only a trip never dispatched is deleted; the weighing still happened.
    tripId: uuid("trip_id").references(() => trip.id, { onDelete: "set null" }),
    weighedAt: timestamp("weighed_at", { withTimezone: true }).notNull(),
    // Weighed with freight aboard; an empty one gives the cargo's weight later.
    loaded: boolean("loaded").notNull(),
    scaleKind: text("scale_kind", { enum: SCALE_KINDS }).notNull(),
    // CAT Scale, a shipper's name.
    scaleCompany: text("scale_company"),
    // The scale's own number, and the number printed on the ticket.
    scaleNumber: text("scale_number"),
    ticketNumber: text("ticket_number"),
    city: text("city"),
    state: text("state"),
    grossLbs: integer("gross_lbs").notNull(),
    // The ticket this one weighs again (SC6).
    reweighOfId: uuid("reweigh_of_id"),
    // What the weighing cost, on the expense ledger (SC11).
    expenseId: uuid("expense_id").references(() => expense.id, { onDelete: "set null" }),
    notes: text("notes"),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidedBy: uuid("voided_by").references(() => principal.id),
    voidReason: text("void_reason"),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    // A truck device's entry: the drivers seated when it was weighed.
    onBehalfOf: uuid("on_behalf_of").array(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    foreignKey({ columns: [t.reweighOfId], foreignColumns: [t.id] }),
    // The same paper once (SC10): known only by a number and whose scale it is.
    uniqueIndex("scale_ticket_number_live")
      .on(
        TENANT_COLUMN,
        sql`lower(${t.ticketNumber})`,
        sql`lower(coalesce(${t.scaleCompany}, ''))`,
        sql`lower(coalesce(${t.scaleNumber}, ''))`,
      )
      .where(
        sql`${t.ticketNumber} is not null and coalesce(${t.scaleCompany}, ${t.scaleNumber}) is not null and ${t.voidedAt} is null`,
      ),
    // One live reweigh per ticket: a third weighing names the second.
    uniqueIndex("scale_ticket_reweigh_once")
      .on(TENANT_COLUMN, t.reweighOfId)
      .where(sql`${t.reweighOfId} is not null and ${t.voidedAt} is null`),
    index("scale_ticket_truck_idx").on(t.truckId, t.weighedAt),
    index("scale_ticket_trip_idx").on(t.tripId).where(sql`${t.tripId} is not null`),
    index("scale_ticket_driver_idx").on(t.driverId).where(sql`${t.driverId} is not null`),
    index("scale_ticket_on_behalf_idx").using("gin", t.onBehalfOf),
    index("scale_ticket_expense_idx").on(t.expenseId).where(sql`${t.expenseId} is not null`),
    check("scale_ticket_kind_known", sql`${t.scaleKind} in (${listOf(SCALE_KINDS)})`),
    check("scale_ticket_gross_range", sql`${t.grossLbs} between 1 and 400000`),
    check("scale_ticket_not_own_reweigh", sql`${t.reweighOfId} is null or ${t.reweighOfId} <> ${t.id}`),
    check(
      "scale_ticket_void_whole",
      sql`(${t.voidedAt} is null) = (${t.voidedBy} is null) and (${t.voidedAt} is null) = (${t.voidReason} is null)`,
    ),
  ],
);

// The weights by axle group, front to back.
export const scaleTicketAxleGroup = pgTable(
  "scale_ticket_axle_group",
  {
    tenantId: tenantId(),
    scaleTicketId: uuid("scale_ticket_id")
      .notNull()
      .references(() => scaleTicket.id),
    position: integer("position").notNull(),
    kind: text("kind", { enum: AXLE_GROUP_KINDS }).notNull(),
    axles: integer("axles").notNull(),
    axlesFrom: text("axles_from", { enum: AXLE_COUNT_SOURCES }).notNull(),
    weightLbs: integer("weight_lbs").notNull(),
    // First axle to last of the group; last axle of the group before to its first.
    spreadFeet: doublePrecision("spread_feet"),
    gapFeet: doublePrecision("gap_feet"),
  },
  (t) => [
    primaryKey({ columns: [t.scaleTicketId, t.position] }),
    check("scale_ticket_axle_group_position", sql`${t.position} between 0 and 7`),
    check("scale_ticket_axle_group_kind_known", sql`${t.kind} in (${listOf(AXLE_GROUP_KINDS)})`),
    check("scale_ticket_axle_group_axles_from", sql`${t.axlesFrom} in (${listOf(AXLE_COUNT_SOURCES)})`),
    check("scale_ticket_axle_group_axles", sql`${t.axles} between 1 and 6`),
    check("scale_ticket_axle_group_weight", sql`${t.weightLbs} between 1 and 200000`),
    check(
      "scale_ticket_axle_group_spread",
      sql`${t.spreadFeet} is null or (${t.axles} > 1 and ${t.spreadFeet} > 0 and ${t.spreadFeet} <= 60)`,
    ),
    check(
      "scale_ticket_axle_group_gap",
      sql`${t.gapFeet} is null or (${t.position} > 0 and ${t.gapFeet} > 0 and ${t.gapFeet} <= 100)`,
    ),
  ],
);

// The trailers weighed, front to back.
export const scaleTicketTrailer = pgTable(
  "scale_ticket_trailer",
  {
    tenantId: tenantId(),
    scaleTicketId: uuid("scale_ticket_id")
      .notNull()
      .references(() => scaleTicket.id),
    trailerId: uuid("trailer_id")
      .notNull()
      .references(() => trailer.id),
    position: integer("position").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.scaleTicketId, t.position] }),
    uniqueIndex("scale_ticket_trailer_once").on(t.scaleTicketId, t.trailerId),
    index("scale_ticket_trailer_trailer_idx").on(t.trailerId),
    check("scale_ticket_trailer_position", sql`${t.position} between 0 and 2`),
  ],
);
