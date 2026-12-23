import { sql } from "drizzle-orm";
import { check, doublePrecision, index, numeric, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { DRIVER_KIND } from "../../fleet/kinds.js";
import { uuidv7 } from "../../ids.js";
import { driver } from "./driver.js";
import { driverHours } from "./hos.js";
import { principal } from "./principal.js";
import { trip, tripStop } from "./trip.js";

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

// What a check call reports. en_route: driving toward the next stop. at_stop:
// at a stop (waiting, loading, unloading). delayed: behind schedule, with a
// reason. issue: something needs the office (a breakdown, a refused load).
export const CHECK_CALL_STATUSES = ["en_route", "at_stop", "delayed", "issue", "other"] as const;
export type CheckCallStatus = (typeof CHECK_CALL_STATUSES)[number];

// Why a truck is behind, for a delayed check call.
export const DELAY_REASONS = [
  "traffic",
  "weather",
  "breakdown",
  "shipper_receiver",
  DRIVER_KIND,
  "hours_of_service",
  "other",
] as const;
export type DelayReason = (typeof DELAY_REASONS)[number];

export const TEMPERATURE_UNITS = ["F", "C"] as const;

// A status report on a dispatched or moving trip, from its driver, its truck's
// device, the office or an integration. A log: rows are never changed or
// deleted, and a mistake is put right by a later check call.
// src/checkCalls/store.ts is the code that writes it.
export const checkCall = pgTable(
  "check_call",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trip.id),
    // The stop the ETA is for: the trip's next stop when the call was made.
    // Cleared if the stop is later removed from the trip.
    tripStopId: uuid("trip_stop_id").references(() => tripStop.id, { onDelete: "set null" }),
    // The driver it is from or about: one of the trip's drivers.
    driverId: uuid("driver_id").references(() => driver.id),
    // When the report was true (the driver's "as of"); created_at is when it was written.
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull(),
    status: text("status", { enum: CHECK_CALL_STATUSES }).notNull(),
    delayReason: text("delay_reason", { enum: DELAY_REASONS }),
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    // Where, as words (a city, a mile marker, a truck stop).
    location: text("location"),
    notes: text("notes"),
    // The ETA at the next stop as reported, also written to that stop.
    eta: timestamp("eta", { withTimezone: true }),
    // A reefer's reading.
    temperatureUnit: text("temperature_unit", { enum: TEMPERATURE_UNITS }),
    setpointTemperature: numeric("setpoint_temperature", { precision: 5, scale: 1 }),
    returnTemperature: numeric("return_temperature", { precision: 5, scale: 1 }),
    // The driver's hours of service told with it, kept with all hours entered.
    hoursId: uuid("hours_id").references(() => driverHours.id),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    // For a truck device's call, the drivers seated at recorded_at (ADR 0001).
    onBehalfOf: uuid("on_behalf_of").array(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("check_call_trip_idx").on(table.tripId, table.recordedAt),
    // Finds what names a row that is deleted (src/tenancy/deletion.ts).
    index("check_call_stop_idx").on(table.tripStopId),
    index("check_call_hours_idx").on(table.hoursId),
    index("check_call_recorded_idx").on(table.recordedAt),
    check("check_call_status_known", sql`${table.status} in (${listOf(CHECK_CALL_STATUSES)})`),
    check(
      "check_call_delay_reason",
      sql`(${table.delayReason} is null or ${table.delayReason} in (${listOf(DELAY_REASONS)}))
        and (${table.delayReason} is null or ${table.status} = 'delayed')`,
    ),
    check("check_call_coordinates_paired", sql`(${table.lat} is null) = (${table.lng} is null)`),
    check("check_call_lat_range", sql`${table.lat} between -90 and 90`),
    check("check_call_lng_range", sql`${table.lng} between -180 and 180`),
    check(
      "check_call_temperature_unit",
      sql`(${table.temperatureUnit} is null) = (${table.setpointTemperature} is null and ${table.returnTemperature} is null)`,
    ),
  ],
);
