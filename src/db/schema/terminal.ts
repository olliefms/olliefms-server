import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { facility } from "./facility.js";
import { payPlan } from "./payPlan.js";
import { payRateChecks, payRateColumns } from "./payRates.js";
import { principal } from "./principal.js";
import { TENANT_COLUMN } from "./tenant.js";

// A home base the fleet runs from. Drivers and assets name one, its time zone
// sets their pay periods, and its pay rates are its drivers' defaults. Its
// location, when known, is a facility, so the yard has one address and a trip
// home stops at a facility like any other. Never deleted: a terminal no longer
// used is archived. At most one terminal is the default, and the default is
// never archived. src/terminals/store.ts is the code that writes it.
export const terminal = pgTable(
  "terminal",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    name: text("name").notNull(),
    facilityId: uuid("facility_id").references(() => facility.id),
    // An IANA time zone name, checked by the route. Pay periods follow it.
    timezone: text("timezone").notNull(),
    notes: text("notes"),
    // The pay rates of the drivers based here, where a driver sets none of
    // their own. Null: not set, and a trip that needs it cannot be priced.
    ...payRateColumns(),
    // How often its drivers are paid (settlements, ST5); null: the tenant's
    // default schedule. The anchor is a period's first day (weekly and
    // biweekly); the pay date is that many days after a period ends.
    payFrequency: text("pay_frequency"),
    payPeriodAnchor: date("pay_period_anchor", { mode: "string" }),
    payDayOffsetDays: integer("pay_day_offset_days"),
    // The pay plan its pay settings became. Its own columns above count only
    // while the company has no plans, and then show what the plan has.
    payPlanId: uuid("pay_plan_id").references(() => payPlan.id),
    isDefault: boolean("is_default").notNull().default(false),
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
  (table) => [
    ...payRateChecks("terminal", table),
    index("terminal_pay_plan_idx").on(table.payPlanId),
    index("terminal_facility_idx").on(table.facilityId),
    uniqueIndex("terminal_name_unique").on(TENANT_COLUMN, sql`lower(${table.name})`),
    uniqueIndex("terminal_one_default").on(TENANT_COLUMN, table.isDefault).where(sql`${table.isDefault}`),
    check("terminal_default_not_archived", sql`not (${table.isDefault} and ${table.archivedAt} is not null)`),
    check("terminal_free_dwell_range", sql`${table.freeDwellMinutes} between 0 and 10080`),
    check(
      "terminal_pay_schedule",
      sql`(${table.payFrequency} is null and ${table.payPeriodAnchor} is null and ${table.payDayOffsetDays} is null)
        or (${table.payFrequency} in ('weekly', 'biweekly', 'semimonthly', 'monthly')
          and ${table.payDayOffsetDays} between 0 and 31
          and (${table.payFrequency} in ('semimonthly', 'monthly') or ${table.payPeriodAnchor} is not null))`,
    ),
    check("terminal_late_grace_range", sql`${table.lateGraceMinutes} between 0 and 1440`),
  ],
);
