import { sql } from "drizzle-orm";
import { boolean, check, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { DRIVER_KIND } from "../../fleet/kinds.js";
import { uuidv7 } from "../../ids.js";
import { driver } from "./driver.js";
import { principal } from "./principal.js";

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

export const HOS_DUTY_STATUSES = ["off_duty", "sleeper", "driving", "on_duty"] as const;
export type HosDutyStatus = (typeof HOS_DUTY_STATUSES)[number];

// Who entered hours: the driver, their truck's device, or anyone else (the
// office, an integration).
export const HOS_SOURCES = [DRIVER_KIND, "device", "office"] as const;
export type HosSource = (typeof HOS_SOURCES)[number];

// The hours a driver had left at a moment, as read off their ELD or paper log
// and entered here, for planning trips. Never the record of duty status. A
// log: rows are never changed or deleted; the row with the latest as_of counts
// (then the last entered), so a mistake is put right by entering it again.
// src/hos/store.ts is the code that writes it.
export const driverHours = pgTable(
  "driver_hours",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    driverId: uuid("driver_id")
      .notNull()
      .references(() => driver.id),
    asOf: timestamp("as_of", { withTimezone: true }).notNull(),
    status: text("status", { enum: HOS_DUTY_STATUSES }).notNull(),
    // Minutes left: driving (11 hours), the 14-hour window, the 60 or 70 hours.
    driveMinutes: integer("drive_minutes").notNull(),
    windowMinutes: integer("window_minutes").notNull(),
    cycleMinutes: integer("cycle_minutes").notNull(),
    // Driving minutes before a 30-minute break is due.
    breakMinutes: integer("break_minutes"),
    // When the rest under way began (off_duty and sleeper only).
    restingSince: timestamp("resting_since", { withTimezone: true }),
    // On-duty minutes that come back at each coming midnight, the next first.
    recapMinutes: integer("recap_minutes").array().notNull().default(sql`'{}'::integer[]`),
    // The last rest of 2 hours or more before the one under way, when the
    // driver is splitting their rest (49 CFR 395.1(g)(1)(ii)): when it ended,
    // how long it was, whether 7 hours of it in a row were in the berth, the
    // driving since, and whether window_minutes still counts it.
    splitEndedAt: timestamp("split_ended_at", { withTimezone: true }),
    splitMinutes: integer("split_minutes"),
    splitSleeper: boolean("split_sleeper"),
    splitDrivenMinutes: integer("split_driven_minutes"),
    splitCounted: boolean("split_counted"),
    source: text("source", { enum: HOS_SOURCES }).notNull(),
    notes: text("notes"),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("driver_hours_latest_idx").on(table.driverId, table.asOf, table.id),
    check("driver_hours_status_known", sql`${table.status} in (${listOf(HOS_DUTY_STATUSES)})`),
    check("driver_hours_source_known", sql`${table.source} in (${listOf(HOS_SOURCES)})`),
    check("driver_hours_drive_range", sql`${table.driveMinutes} between 0 and 660`),
    check("driver_hours_window_range", sql`${table.windowMinutes} between 0 and 840`),
    check("driver_hours_cycle_range", sql`${table.cycleMinutes} between 0 and 4200`),
    check("driver_hours_break_range", sql`${table.breakMinutes} between 0 and 480`),
    check(
      "driver_hours_resting",
      sql`${table.restingSince} is null or (${table.status} in ('off_duty', 'sleeper') and ${table.restingSince} <= ${table.asOf})`,
    ),
    check(
      "driver_hours_split_whole",
      sql`num_nonnulls(${table.splitEndedAt}, ${table.splitMinutes}, ${table.splitSleeper}, ${table.splitCounted}) in (0, 4)
        and (${table.splitDrivenMinutes} is null or ${table.splitEndedAt} is not null)`,
    ),
    check(
      "driver_hours_split_range",
      sql`${table.splitMinutes} between 120 and 2880 and (not ${table.splitSleeper} or ${table.splitMinutes} >= 420)
        and ${table.splitDrivenMinutes} between 0 and 660 and ${table.splitEndedAt} <= ${table.asOf}`,
    ),
    check("driver_hours_recap_size", sql`cardinality(${table.recapMinutes}) <= 8`),
  ],
);
