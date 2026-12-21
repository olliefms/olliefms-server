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
import { truck } from "./asset.js";
import { complianceRecord } from "./compliance.js";
import { driver } from "./driver.js";
import { principal } from "./principal.js";
import { tenantId } from "./tenant.js";

// IFTA fuel tax reporting (decisions IF1-IF16, docs/operations/ifta.md,
// docs/STATE_MACHINES.md section 45). src/ifta/ is the code that writes
// these tables.

// A tenant's IFTA set-up (IF1): one row while the fleet reports fuel tax. No
// row: IFTA is off, and position retention ignores it (IF14).
export const iftaProfile = pgTable(
  "ifta_profile",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    // The US state the licence is issued by, uppercase.
    baseJurisdiction: text("base_jurisdiction").notNull(),
    // The ifta_license compliance record (PI1): its number is the licence.
    licenseRecordId: uuid("license_record_id").references(() => complianceRecord.id, {
      onDelete: "set null",
    }),
    notes: text("notes"),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    updatedBy: uuid("updated_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("ifta_profile_one").on(t.tenantId),
    check("ifta_profile_base_format", sql`${t.baseJurisdiction} ~ '^[A-Z]{2}$'`),
  ],
);

// One truck's GPS day (IF4, IF5): what the ifta.distance job worked out from
// its positions for a local day (the fleet's time zone). Rewritten whole
// whenever the day's positions change; never edited by hand (a trip sheet
// replaces it instead, IF6).
export const iftaGpsDay = pgTable(
  "ifta_gps_day",
  {
    tenantId: tenantId(),
    truckId: uuid("truck_id")
      .notNull()
      .references(() => truck.id),
    day: date("day", { mode: "string" }).notNull(),
    fixes: integer("fixes").notNull(),
    // Stretches of more than 10 minutes between two fixes that moved.
    gaps: integer("gaps").notNull(),
    // Times the track jumped faster than a truck goes and restarted there,
    // counting nothing for the jump (IF5): worth a look before filing.
    jumps: integer("jumps").notNull(),
    miles: numeric("miles", { precision: 9, scale: 1 }).notNull(),
    // Of miles: across a gap (IF5), where the split between jurisdictions
    // (and, without odometer readings, the total) is a straight-line guess.
    estimatedMiles: numeric("estimated_miles", { precision: 9, scale: 1 }).notNull(),
    // Of miles: taken from odometer readings at both ends (IF4).
    odometerMiles: numeric("odometer_miles", { precision: 9, scale: 1 }).notNull(),
    firstFixAt: timestamp("first_fix_at", { withTimezone: true }),
    lastFixAt: timestamp("last_fix_at", { withTimezone: true }),
    odometerStart: numeric("odometer_start", { precision: 10, scale: 1 }),
    odometerEnd: numeric("odometer_end", { precision: 10, scale: 1 }),
    computedAt: timestamp("computed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("ifta_gps_day_once").on(t.tenantId, t.truckId, t.day),
    index("ifta_gps_day_day_idx").on(t.tenantId, t.day),
  ],
);

// A GPS day's miles in one jurisdiction.
export const iftaGpsMiles = pgTable(
  "ifta_gps_miles",
  {
    tenantId: tenantId(),
    truckId: uuid("truck_id")
      .notNull()
      .references(() => truck.id),
    day: date("day", { mode: "string" }).notNull(),
    jurisdiction: text("jurisdiction").notNull(),
    miles: numeric("miles", { precision: 9, scale: 2 }).notNull(),
    estimatedMiles: numeric("estimated_miles", { precision: 9, scale: 2 }).notNull(),
  },
  (t) => [
    uniqueIndex("ifta_gps_miles_once").on(t.tenantId, t.truckId, t.day, t.jurisdiction),
    check("ifta_gps_miles_range", sql`${t.miles} >= 0 and ${t.estimatedMiles} >= 0`),
  ],
);

// Where a truck crossed from one jurisdiction into another (IF4), from its
// positions: the record of route an auditor asks for. Rewritten with its day.
export const iftaCrossing = pgTable(
  "ifta_crossing",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    truckId: uuid("truck_id")
      .notNull()
      .references(() => truck.id),
    day: date("day", { mode: "string" }).notNull(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    fromJurisdiction: text("from_jurisdiction").notNull(),
    toJurisdiction: text("to_jurisdiction").notNull(),
    lat: doublePrecision("lat").notNull(),
    lng: doublePrecision("lng").notNull(),
    odometer: numeric("odometer", { precision: 10, scale: 1 }),
    // Interpolated across a gap rather than between close fixes.
    estimated: boolean("estimated").notNull().default(false),
  },
  (t) => [index("ifta_crossing_truck_idx").on(t.tenantId, t.truckId, t.day)],
);

// A trip sheet (IF6, IF7): the distance record a driver or the office keeps by
// hand, for a truck with no positions or to correct GPS. For the days it
// covers it replaces the truck's GPS days. Archived, never deleted.
export const iftaTripSheet = pgTable(
  "ifta_trip_sheet",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    truckId: uuid("truck_id")
      .notNull()
      .references(() => truck.id),
    driverId: uuid("driver_id").references(() => driver.id),
    startOn: date("start_on", { mode: "string" }).notNull(),
    endOn: date("end_on", { mode: "string" }).notNull(),
    origin: text("origin"),
    destination: text("destination"),
    route: text("route"),
    odometerStart: numeric("odometer_start", { precision: 10, scale: 1 }),
    odometerEnd: numeric("odometer_end", { precision: 10, scale: 1 }),
    notes: text("notes"),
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
    index("ifta_trip_sheet_truck_idx").on(t.tenantId, t.truckId, t.startOn),
    check("ifta_trip_sheet_dates", sql`${t.startOn} <= ${t.endOn}`),
    check(
      "ifta_trip_sheet_odometer",
      sql`${t.odometerStart} is null or ${t.odometerEnd} is null or ${t.odometerEnd} >= ${t.odometerStart}`,
    ),
  ],
);

// A trip sheet's miles in one jurisdiction, and of those the miles the
// jurisdiction does not tax (off-highway, a private road, an exempt toll
// road), with the reason.
export const iftaTripSheetLine = pgTable(
  "ifta_trip_sheet_line",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    sheetId: uuid("sheet_id")
      .notNull()
      .references(() => iftaTripSheet.id, { onDelete: "cascade" }),
    jurisdiction: text("jurisdiction").notNull(),
    miles: numeric("miles", { precision: 9, scale: 1 }).notNull(),
    exemptMiles: numeric("exempt_miles", { precision: 9, scale: 1 }).notNull().default("0"),
    exemptReason: text("exempt_reason"),
    position: integer("position").notNull(),
  },
  (t) => [
    uniqueIndex("ifta_trip_sheet_line_once").on(t.tenantId, t.sheetId, t.jurisdiction),
    check("ifta_trip_sheet_line_miles", sql`${t.miles} >= 0 and ${t.exemptMiles} >= 0`),
    check("ifta_trip_sheet_line_exempt", sql`${t.exemptMiles} <= ${t.miles}`),
    check("ifta_trip_sheet_line_reason", sql`${t.exemptMiles} = 0 or ${t.exemptReason} is not null`),
  ],
);

// Fuel types an IFTA return reports (IF8): DEF and reefer fuel are not
// motor fuel for IFTA.
export const IFTA_FUEL_TYPES = ["diesel", "gasoline"] as const;
export type IftaFuelType = (typeof IFTA_FUEL_TYPES)[number];

// Tax rates (IF10), for the whole instance: every tenant reads the same
// public rates. Per quarter, jurisdiction and fuel type, in US dollars per US
// gallon: the rate, and the surcharge some jurisdictions add (charged on
// taxable gallons, never credited). Written by `olliefms ifta rates import`.
// An instance table: no tenant_id, no row-level security.
export const iftaRate = pgTable(
  "ifta_rate",
  {
    quarter: text("quarter").notNull(),
    jurisdiction: text("jurisdiction").notNull(),
    fuelType: text("fuel_type", { enum: IFTA_FUEL_TYPES }).notNull(),
    rate: numeric("rate", { precision: 8, scale: 4 }).notNull(),
    surcharge: numeric("surcharge", { precision: 8, scale: 4 }).notNull().default("0"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("ifta_rate_once").on(t.quarter, t.jurisdiction, t.fuelType),
    check("ifta_rate_quarter", sql`${t.quarter} ~ '^[0-9]{4}-Q[1-4]$'`),
    check("ifta_rate_jurisdiction", sql`${t.jurisdiction} ~ '^[A-Z]{2}$'`),
    check("ifta_rate_fuel_type", sql`${t.fuelType} in ('diesel', 'gasoline')`),
    check("ifta_rate_range", sql`${t.rate} >= 0 and ${t.surcharge} >= 0`),
  ],
);

// A filed return (IF12): what was filed for a quarter, frozen. Version 1 is
// the original; each amendment is the next version. The live draft is never
// stored: it is worked out on every read and compared with the latest filing.
export const iftaReturn = pgTable(
  "ifta_return",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    quarter: text("quarter").notNull(),
    version: integer("version").notNull(),
    filedOn: date("filed_on", { mode: "string" }).notNull(),
    // The base jurisdiction's confirmation or reference number.
    confirmation: text("confirmation"),
    // What was paid with the return, in US dollars (negative: a refund due).
    amountPaid: numeric("amount_paid", { precision: 12, scale: 2 }),
    notes: text("notes"),
    // The return as filed: lines, totals, MPG, warnings (src/ifta/returns.ts).
    figures: jsonb("figures").notNull(),
    // Its positions are kept until 4 years after this (IF14): the later of
    // the due date and the filing date, plus 4 years.
    keepUntil: date("keep_until", { mode: "string" }).notNull(),
    filedBy: uuid("filed_by").references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("ifta_return_version").on(t.tenantId, t.quarter, t.version),
    check("ifta_return_quarter", sql`${t.quarter} ~ '^[0-9]{4}-Q[1-4]$'`),
    check("ifta_return_version_range", sql`${t.version} >= 1`),
  ],
);
