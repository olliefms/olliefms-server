import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  doublePrecision,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { driver } from "./driver.js";
import { facility } from "./facility.js";
import { fleet } from "./fleet.js";
import { principal } from "./principal.js";
import { TENANT_COLUMN } from "./tenant.js";
import { terminal } from "./terminal.js";

// Trucks and trailers, the drivers seated in a truck and the trailers hooked
// to it. What equipment is doing now (on a trip or not) is never stored here:
// trips say it (R22). A truck or trailer is never deleted once it has history;
// otherwise assets:delete may remove it. src/assets/store.ts is the code that
// writes all four tables.

const assetColumns = () => ({
  id: uuid("id")
    .primaryKey()
    .$defaultFn(() => uuidv7()),
  // The fleet's own number for it, unique among active ones ignoring case.
  unitNumber: text("unit_number").notNull(),
  terminalId: uuid("terminal_id").references(() => terminal.id),
  // The group it runs with, if any.
  fleetId: uuid("fleet_id").references(() => fleet.id),
  year: integer("year"),
  make: text("make"),
  vin: text("vin"),
  plate: text("plate"),
  // The plate's state or province code, uppercase.
  plateState: text("plate_state"),
  notes: text("notes"),
  // When the annual inspection (49 CFR 396.17) is next due, and when the
  // registration runs out. Dispatch warnings and expiry notifications come
  // with R25; for now they are data and a list filter.
  inspectionDueOn: date("inspection_due_on"),
  registrationExpiresOn: date("registration_expires_on"),
  // Set while it may not be dispatched (a breakdown, an inspection).
  outOfServiceAt: timestamp("out_of_service_at", { withTimezone: true }),
  outOfServiceReason: text("out_of_service_reason"),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  createdBy: uuid("created_by")
    .notNull()
    .references(() => principal.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

// fleet: the fleet's own. leased: the fleet leases it from a leasing company.
// owner_operator: the driver's own, driven under the fleet's authority.
export const TRUCK_OWNERSHIPS = ["fleet", "leased", "owner_operator"] as const;
export type TruckOwnership = (typeof TRUCK_OWNERSHIPS)[number];

export const IFTA_COVERAGES = ["own", "carrier", "none"] as const;
export type IftaCoverage = (typeof IFTA_COVERAGES)[number];

export const truck = pgTable(
  "truck",
  {
    ...assetColumns(),
    model: text("model"),
    ownership: text("ownership").notNull().default("fleet"),
    // Whose it is (the lessor, or the owner-operator), when it is not the fleet's.
    ownerName: text("owner_name"),
    // Who reports its fuel tax (IFTA decision IF2): own, in this fleet's
    // return; carrier, a carrier it is leased onto files; none, not a
    // qualified motor vehicle.
    iftaCoverage: text("ifta_coverage").notNull().default("own"),
    // Power unit axles and registered gross weight, which decide whether it
    // is an IFTA qualified motor vehicle (and what IRP registers).
    axles: integer("axles"),
    registeredWeightLbs: integer("registered_weight_lbs"),
    // Whether it has a sleeper berth; null: not known. A plan never splits a
    // rest in a truck known to have none (src/hos/trip.ts).
    sleeperBerth: boolean("sleeper_berth"),
  },
  (table) => [
    uniqueIndex("truck_unit_number_active")
      .on(TENANT_COLUMN, sql`lower(${table.unitNumber})`)
      .where(sql`${table.archivedAt} is null`),
    index("truck_terminal_idx").on(table.terminalId),
    index("truck_fleet_idx").on(table.fleetId),
    check("truck_year_range", sql`${table.year} between 1900 and 2100`),
    check(
      "truck_ifta_coverage_known",
      sql`${table.iftaCoverage} in (${sql.raw(IFTA_COVERAGES.map((t) => `'${t}'`).join(", "))})`,
    ),
    check("truck_axles_range", sql`${table.axles} between 1 and 20`),
    check("truck_registered_weight_range", sql`${table.registeredWeightLbs} between 1 and 200000`),
    check(
      "truck_ownership_known",
      sql`${table.ownership} in (${sql.raw(TRUCK_OWNERSHIPS.map((t) => `'${t}'`).join(", "))})`,
    ),
    check(
      "truck_out_of_service_reason",
      sql`${table.outOfServiceReason} is null or ${table.outOfServiceAt} is not null`,
    ),
  ],
);

export const TRAILER_TYPES = [
  "dry_van",
  "reefer",
  "flatbed",
  "step_deck",
  "double_drop",
  "conestoga",
  "tanker",
  "hopper",
  "dump",
  "container_chassis",
  "car_hauler",
  "other",
] as const;
export type TrailerType = (typeof TRAILER_TYPES)[number];

// fleet: the fleet's own (owned or leased). carrier: another carrier's, on
// interchange. customer: a shipper's pool trailer. other: anyone else's.
export const TRAILER_OWNERSHIPS = ["fleet", "carrier", "customer", "other"] as const;
export type TrailerOwnership = (typeof TRAILER_OWNERSHIPS)[number];

export const trailer = pgTable(
  "trailer",
  {
    ...assetColumns(),
    type: text("type").notNull(),
    lengthFeet: doublePrecision("length_feet"),
    ownership: text("ownership").notNull().default("fleet"),
    // Whose it is, when it is not the fleet's.
    ownerName: text("owner_name"),
    // Added by a driver while hooking it (decision ME3): who, and whether the
    // office has looked at it since.
    addedBy: uuid("added_by").references(() => principal.id),
    needsReview: boolean("needs_review").notNull().default(false),
  },
  (table) => [
    // A unit number is unique per owner (issue #88): the fleet's own trailer
    // 1234 and a Landstar trailer 1234 are two trailers. See trailerOwnerKey.
    uniqueIndex("trailer_unit_number_active")
      .on(
        TENANT_COLUMN,
        sql`lower(${table.unitNumber})`,
        sql`(case when ${table.ownership} = 'fleet' then '' else lower(coalesce(${table.ownerName}, '')) end)`,
      )
      .where(sql`${table.archivedAt} is null`),
    index("trailer_terminal_idx").on(table.terminalId),
    index("trailer_fleet_idx").on(table.fleetId),
    check("trailer_year_range", sql`${table.year} between 1900 and 2100`),
    check("trailer_length_range", sql`${table.lengthFeet} > 0 and ${table.lengthFeet} <= 100`),
    check(
      "trailer_type_known",
      sql`${table.type} in (${sql.raw(TRAILER_TYPES.map((t) => `'${t}'`).join(", "))})`,
    ),
    check(
      "trailer_ownership_known",
      sql`${table.ownership} in (${sql.raw(TRAILER_OWNERSHIPS.map((t) => `'${t}'`).join(", "))})`,
    ),
    check(
      "trailer_out_of_service_reason",
      sql`${table.outOfServiceReason} is null or ${table.outOfServiceAt} is not null`,
    ),
  ],
);

// A driver seated in a truck, from seated_at until unseated_at (null: still
// seated). A truck seats at most two at once (a team); a driver sits in at
// most one truck at once. Rows are history: never updated except to end
// them, never deleted while the driver and truck exist. A device's action is
// credited to the drivers seated when it happened.
export const truckSeat = pgTable(
  "truck_seat",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    truckId: uuid("truck_id")
      .notNull()
      .references(() => truck.id),
    driverId: uuid("driver_id")
      .notNull()
      .references(() => driver.id),
    seatedAt: timestamp("seated_at", { withTimezone: true }).notNull().defaultNow(),
    seatedBy: uuid("seated_by")
      .notNull()
      .references(() => principal.id),
    unseatedAt: timestamp("unseated_at", { withTimezone: true }),
    unseatedBy: uuid("unseated_by").references(() => principal.id),
  },
  (table) => [
    uniqueIndex("truck_seat_driver_current").on(table.driverId).where(sql`${table.unseatedAt} is null`),
    index("truck_seat_truck_idx").on(table.truckId, table.seatedAt),
    index("truck_seat_driver_idx").on(table.driverId, table.seatedAt),
    check("truck_seat_order", sql`${table.unseatedAt} is null or ${table.unseatedAt} >= ${table.seatedAt}`),
    check("truck_seat_unseated_by", sql`(${table.unseatedAt} is null) = (${table.unseatedBy} is null)`),
  ],
);

// A trailer hooked to a truck, from hooked_at until dropped_at (null: still
// hooked). A trailer is hooked to at most one truck at once; a truck may pull
// more than one (doubles). History, like truck_seat.
export const trailerHitch = pgTable(
  "trailer_hitch",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    trailerId: uuid("trailer_id")
      .notNull()
      .references(() => trailer.id),
    truckId: uuid("truck_id")
      .notNull()
      .references(() => truck.id),
    // Front to back: 0 is the lead trailer.
    position: integer("position").notNull(),
    hookedAt: timestamp("hooked_at", { withTimezone: true }).notNull().defaultNow(),
    hookedBy: uuid("hooked_by")
      .notNull()
      .references(() => principal.id),
    droppedAt: timestamp("dropped_at", { withTimezone: true }),
    droppedBy: uuid("dropped_by").references(() => principal.id),
    // Where it was left, when it was dropped rather than moved to another
    // truck and the dropper said: a yard, a shipper's lot, a drop-and-hook pool.
    droppedFacilityId: uuid("dropped_facility_id").references(() => facility.id),
  },
  (table) => [
    uniqueIndex("trailer_hitch_trailer_current").on(table.trailerId).where(sql`${table.droppedAt} is null`),
    index("trailer_hitch_truck_idx").on(table.truckId, table.hookedAt),
    index("trailer_hitch_trailer_idx").on(table.trailerId, table.hookedAt),
    check("trailer_hitch_position", sql`${table.position} >= 0`),
    check("trailer_hitch_order", sql`${table.droppedAt} is null or ${table.droppedAt} >= ${table.hookedAt}`),
    check("trailer_hitch_dropped_by", sql`(${table.droppedAt} is null) = (${table.droppedBy} is null)`),
    check(
      "trailer_hitch_dropped_facility",
      sql`${table.droppedFacilityId} is null or ${table.droppedAt} is not null`,
    ),
    index("trailer_hitch_dropped_facility_idx")
      .on(table.droppedFacilityId)
      .where(sql`${table.droppedFacilityId} is not null`),
  ],
);
