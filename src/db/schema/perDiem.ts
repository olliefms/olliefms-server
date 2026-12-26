import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  doublePrecision,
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
import { driver } from "./driver.js";
import { facility } from "./facility.js";
import { principal } from "./principal.js";
import { settlement } from "./settlement.js";
import { TENANT_COLUMN, tenantId } from "./tenant.js";
import { terminal } from "./terminal.js";
import { trip } from "./trip.js";

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

// Per diem (docs/design/per-diem.md, docs/STATE_MACHINES.md section 59).
// src/perDiem/ is the code that writes both tables.

export const PER_DIEM_METHODS = ["none", "per_day", "per_mile"] as const;
export type PerDiemMethod = (typeof PER_DIEM_METHODS)[number];
// What part of the day a driver leaves home, or gets back, is paid.
export const PER_DIEM_SHARES = [0, 50, 75, 100] as const;

// Where it comes from. on_top: extra. lower_rate: trips are paid at a part of
// their regular rates, set before they are dispatched, and per diem beside it.
// from_total: the same total, part of it paid as per diem.
export const PER_DIEM_FUNDINGS = ["on_top", "lower_rate", "from_total"] as const;
export type PerDiemFunding = (typeof PER_DIEM_FUNDINGS)[number];

// What a company pays, and what a terminal or a driver has of their own: one
// row each, the company's naming neither. Null: as the level above has it.
export const perDiemTerms = pgTable(
  "per_diem_terms",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    terminalId: uuid("terminal_id").references(() => terminal.id, { onDelete: "cascade" }),
    driverId: uuid("driver_id").references(() => driver.id, { onDelete: "cascade" }),
    method: text("method", { enum: PER_DIEM_METHODS }),
    dailyAmount: numeric("daily_amount", { precision: 8, scale: 2 }),
    amountPerMile: numeric("amount_per_mile", { precision: 8, scale: 4 }),
    // Percent of a day; the company's and a terminal's only.
    leavingShare: integer("leaving_share"),
    returningShare: integer("returning_share"),
    // The company's and a terminal's only, like the shares: the same for everyone.
    funding: text("funding", { enum: PER_DIEM_FUNDINGS }),
    // lower_rate: what trips pay, in percent of the regular rates.
    wagePercent: numeric("wage_percent", { precision: 7, scale: 4 }),
    // Only drivers who joined are paid per diem.
    driversChoose: boolean("drivers_choose"),
    // A driver's only.
    joined: boolean("joined"),
    // The first day paid.
    startsOn: date("starts_on", { mode: "string" }),
    // How far from a home place is still home.
    homeMiles: integer("home_miles"),
    // A driver's only: where they live or keep the truck, beside their terminal.
    homeFacilityId: uuid("home_facility_id").references(() => facility.id),
    updatedBy: uuid("updated_by")
      .notNull()
      .references(() => principal.id),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("per_diem_terms_once").on(
      TENANT_COLUMN,
      sql`coalesce(${t.terminalId}, ${t.driverId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
    ),
    index("per_diem_terms_terminal_idx").on(t.terminalId),
    index("per_diem_terms_driver_idx").on(t.driverId),
    index("per_diem_terms_home_idx").on(t.homeFacilityId),
    check("per_diem_terms_one_level", sql`${t.terminalId} is null or ${t.driverId} is null`),
    check("per_diem_terms_method_known", sql`${t.method} in (${listOf(PER_DIEM_METHODS)})`),
    check("per_diem_terms_amounts", sql`${t.dailyAmount} > 0 and ${t.amountPerMile} > 0`),
    check(
      "per_diem_terms_shares",
      sql`${t.leavingShare} in (0, 50, 75, 100) and ${t.returningShare} in (0, 50, 75, 100)`,
    ),
    check("per_diem_terms_funding_known", sql`${t.funding} in (${listOf(PER_DIEM_FUNDINGS)})`),
    check("per_diem_terms_wage_percent", sql`${t.wagePercent} > 0 and ${t.wagePercent} < 100`),
    check("per_diem_terms_home_miles", sql`${t.homeMiles} between 1 and 200`),
  ],
);

// What part of their time away a day was.
export const AWAY_KINDS = ["leaving", "full", "returning"] as const;
export type AwayKind = (typeof AWAY_KINDS)[number];
export const AWAY_CORRECTIONS = ["none", ...AWAY_KINDS] as const;
export type AwayCorrection = (typeof AWAY_CORRECTIONS)[number];

// A driver's day away from home overnight: what the per_diem.count job worked
// out, and what the office made of it. A day on an approved statement names it
// and stays as it is; the job rewrites the others.
export const driverAwayDay = pgTable(
  "driver_away_day",
  {
    tenantId: tenantId(),
    driverId: uuid("driver_id")
      .notNull()
      .references(() => driver.id, { onDelete: "cascade" }),
    // In the driver's pay time zone.
    day: date("day", { mode: "string" }).notNull(),
    // Null: the job found none, and the office says otherwise.
    found: text("found", { enum: AWAY_KINDS }),
    // No location told of it: worked out from trip stops, or from the days
    // around it. Somebody has to look before it is paid.
    unclear: boolean("unclear").notNull().default(false),
    // The part of the day away.
    awayFrom: timestamp("away_from", { withTimezone: true }).notNull(),
    awayTo: timestamp("away_to", { withTimezone: true }).notNull(),
    // Where the driver rested; on the day home, the night before.
    place: text("place"),
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    // The state or province, as src/ifta/jurisdictions.ts names it.
    jurisdiction: text("jurisdiction"),
    tripId: uuid("trip_id").references(() => trip.id, { onDelete: "set null" }),
    // What the office says it was; null: as found.
    correction: text("correction", { enum: AWAY_CORRECTIONS }),
    correctionReason: text("correction_reason"),
    correctedBy: uuid("corrected_by").references(() => principal.id),
    correctedAt: timestamp("corrected_at", { withTimezone: true }),
    // What the driver worked as when the day was first counted: a later change
    // makes no employee's day a contractor's. Null: from before this was kept.
    classification: text("classification"),
    // The approved statement that counts it, and how that one paid.
    settlementId: uuid("settlement_id").references(() => settlement.id),
    settledMethod: text("settled_method", { enum: PER_DIEM_METHODS }),
    countedAt: timestamp("counted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.driverId, t.day] }),
    index("driver_away_day_settlement_idx").on(t.settlementId),
    index("driver_away_day_trip_idx").on(t.tripId),
    check("driver_away_day_found_known", sql`${t.found} in (${listOf(AWAY_KINDS)})`),
    check("driver_away_day_correction_known", sql`${t.correction} in (${listOf(AWAY_CORRECTIONS)})`),
    check("driver_away_day_something", sql`${t.found} is not null or ${t.correction} is not null`),
    check(
      "driver_away_day_correction_whole",
      sql`(${t.correction} is null) = (${t.correctionReason} is null)
        and (${t.correction} is null) = (${t.correctedBy} is null)
        and (${t.correction} is null) = (${t.correctedAt} is null)`,
    ),
    check("driver_away_day_settled_whole", sql`(${t.settlementId} is null) = (${t.settledMethod} is null)`),
    check("driver_away_day_span", sql`${t.awayTo} >= ${t.awayFrom}`),
  ],
);

// The days that were counted for a driver: the first and last of each stretch.
// A day in none of them says nothing of whether they were away.
export const perDiemCounted = pgTable(
  "per_diem_counted",
  {
    tenantId: tenantId(),
    driverId: uuid("driver_id")
      .notNull()
      .references(() => driver.id, { onDelete: "cascade" }),
    firstDay: date("first_day", { mode: "string" }).notNull(),
    lastDay: date("last_day", { mode: "string" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.driverId, t.firstDay] }),
    check("per_diem_counted_span", sql`${t.lastDay} >= ${t.firstDay}`),
  ],
);
