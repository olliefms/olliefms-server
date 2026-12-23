import { sql } from "drizzle-orm";
import { check, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { trailer, truck } from "./asset.js";
import { device } from "./device.js";
import { driver } from "./driver.js";
import { TENANT_COLUMN } from "./tenant.js";
import { trip } from "./trip.js";

// A demo company's pairing code, which works many times and for up to a year
// (src/demo/codes.ts). Only its SHA-256 is stored. Migration 0099 refuses a row
// for a company that was not made as a demo.
export const demoCode = pgTable(
  "demo_code",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    codeHash: text("code_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    uses: integer("uses").notNull().default(0),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (table) => [
    // One code at a time.
    uniqueIndex("demo_code_live").on(TENANT_COLUMN).where(sql`${table.revokedAt} is null`),
    check(
      "demo_code_lifetime",
      sql`${table.expiresAt} > ${table.createdAt} and ${table.expiresAt} <= ${table.createdAt} + interval '367 days'`,
    ),
  ],
);

// The truck made for each tablet a demo code paired, with its made-up driver,
// trailer, places (in the order they are visited) and present trip. Retired once
// the tablet stopped, and gone once its records are put away.
export const demoTruck = pgTable("demo_truck", {
  truckId: uuid("truck_id")
    .primaryKey()
    .references(() => truck.id, { onDelete: "cascade" }),
  driverId: uuid("driver_id")
    .notNull()
    .references(() => driver.id, { onDelete: "cascade" }),
  trailerId: uuid("trailer_id")
    .notNull()
    .references(() => trailer.id, { onDelete: "cascade" }),
  tripId: uuid("trip_id").references(() => trip.id, { onDelete: "set null" }),
  facilityIds: uuid("facility_ids").array().notNull(),
  deviceId: uuid("device_id")
    .notNull()
    .references(() => device.id),
  pairedAt: timestamp("paired_at", { withTimezone: true }).notNull(),
  retiredAt: timestamp("retired_at", { withTimezone: true }),
});
