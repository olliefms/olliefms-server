import { sql } from "drizzle-orm";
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
import { uuidv7 } from "../../ids.js";
import { driver } from "./driver.js";
import { principal } from "./principal.js";
import { TENANT_COLUMN, tenantId } from "./tenant.js";
import { terminal } from "./terminal.js";

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

// Minimum pay (docs/design/minimum-pay.md, docs/STATE_MACHINES.md section 60).
// src/minimumPay/ is the code that writes it.

export const MINIMUM_PAY_BASES = ["none", "pay", "miles"] as const;
export type MinimumPayBasis = (typeof MINIMUM_PAY_BASES)[number];
export const MINIMUM_PAY_PER = ["week", "period"] as const;
export type MinimumPayPer = (typeof MINIMUM_PAY_PER)[number];
// What days a driver wasn't available do to the minimum.
export const MINIMUM_PAY_WHEN_MISSED = ["reduce", "lose"] as const;
export type MinimumPayWhenMissed = (typeof MINIMUM_PAY_WHEN_MISSED)[number];

// What a company guarantees, and what a terminal or a driver has of their own:
// one row each, the company's naming neither. A row counts whole; the nearest wins.
export const minimumPayTerms = pgTable(
  "minimum_pay_terms",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    terminalId: uuid("terminal_id").references(() => terminal.id, { onDelete: "cascade" }),
    driverId: uuid("driver_id").references(() => driver.id, { onDelete: "cascade" }),
    basis: text("basis", { enum: MINIMUM_PAY_BASES }).notNull(),
    amount: numeric("amount", { precision: 10, scale: 2 }),
    miles: integer("miles"),
    // What a missing mile pays; null: the driver's rate per loaded mile.
    ratePerMile: numeric("rate_per_mile", { precision: 8, scale: 4 }),
    per: text("per", { enum: MINIMUM_PAY_PER }).notNull(),
    // The days a driver is to be available in a full week.
    daysPerWeek: integer("days_per_week").notNull(),
    whenMissed: text("when_missed", { enum: MINIMUM_PAY_WHEN_MISSED }).notNull(),
    // What counts towards it beside trip pay, or loaded miles.
    countsEmptyMiles: boolean("counts_empty_miles").notNull(),
    countsStopPay: boolean("counts_stop_pay").notNull(),
    countsOtherPay: boolean("counts_other_pay").notNull(),
    countsBonuses: boolean("counts_bonuses").notNull(),
    // Whether a trip paid later gives back what was made up for its days.
    creditsLaterTrips: boolean("credits_later_trips").notNull(),
    // The first statement it counts on is one whose period begins by then or later.
    startsOn: date("starts_on", { mode: "string" }).notNull(),
    updatedBy: uuid("updated_by")
      .notNull()
      .references(() => principal.id),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("minimum_pay_terms_once").on(
      TENANT_COLUMN,
      sql`coalesce(${t.terminalId}, ${t.driverId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
    ),
    index("minimum_pay_terms_terminal_idx").on(t.terminalId),
    index("minimum_pay_terms_driver_idx").on(t.driverId),
    check("minimum_pay_terms_one_level", sql`${t.terminalId} is null or ${t.driverId} is null`),
    check("minimum_pay_terms_basis_known", sql`${t.basis} in (${listOf(MINIMUM_PAY_BASES)})`),
    check("minimum_pay_terms_per_known", sql`${t.per} in (${listOf(MINIMUM_PAY_PER)})`),
    check(
      "minimum_pay_terms_when_missed_known",
      sql`${t.whenMissed} in (${listOf(MINIMUM_PAY_WHEN_MISSED)})`,
    ),
    check(
      "minimum_pay_terms_whole",
      sql`(${t.basis} = 'pay') = (${t.amount} is not null) and (${t.basis} = 'miles') = (${t.miles} is not null)
        and (${t.ratePerMile} is null or ${t.basis} = 'miles')`,
    ),
    check("minimum_pay_terms_amounts", sql`${t.amount} > 0 and ${t.miles} > 0 and ${t.ratePerMile} > 0`),
    check("minimum_pay_terms_days", sql`${t.daysPerWeek} between 1 and 7`),
  ],
);
