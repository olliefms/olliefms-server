import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { payRateChecks, payRateColumns } from "./payRates.js";
import { principal } from "./principal.js";
import { TENANT_COLUMN, tenantId } from "./tenant.js";

// How a group of drivers is paid: rates, pay schedule, per diem and minimum
// pay (docs/design/pay-plans.md). A driver is on one: their own, else their
// fleet's, else the company's (is_default). A company with no plan yet pays by
// its terminals, as before plans; src/payPlans/move.ts moves it over.
// Never deleted: a plan no longer used is archived.
export const payPlan = pgTable(
  "pay_plan",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    name: text("name").notNull(),
    notes: text("notes"),
    isDefault: boolean("is_default").notNull().default(false),
    ...payRateColumns(),
    // Null: the company's schedule (tenant setting settlements.pay_schedule).
    payFrequency: text("pay_frequency"),
    payPeriodAnchor: date("pay_period_anchor", { mode: "string" }),
    payDayOffsetDays: integer("pay_day_offset_days"),
    // Terms as src/perDiem/terms.ts (TermsFields) and src/minimumPay/terms.ts
    // (Terms) have them. Null: as the company's settings have it. Kept here and
    // not in the terms tables, where an older server would take a row that
    // names neither a terminal nor a driver for the company's.
    perDiem: jsonb("per_diem"),
    minimumPay: jsonb("minimum_pay"),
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
    ...payRateChecks("pay_plan", t),
    uniqueIndex("pay_plan_name_unique").on(TENANT_COLUMN, sql`lower(${t.name})`),
    uniqueIndex("pay_plan_one_default").on(TENANT_COLUMN, t.isDefault).where(sql`${t.isDefault}`),
    check("pay_plan_default_not_archived", sql`not (${t.isDefault} and ${t.archivedAt} is not null)`),
    check("pay_plan_free_dwell_range", sql`${t.freeDwellMinutes} between 0 and 10080`),
    check("pay_plan_late_grace_range", sql`${t.lateGraceMinutes} between 0 and 1440`),
    check(
      "pay_plan_schedule",
      sql`(${t.payFrequency} is null and ${t.payPeriodAnchor} is null and ${t.payDayOffsetDays} is null)
        or (${t.payFrequency} in ('weekly', 'biweekly', 'semimonthly', 'monthly')
          and ${t.payDayOffsetDays} between 0 and 31
          and (${t.payFrequency} in ('semimonthly', 'monthly') or ${t.payPeriodAnchor} is not null))`,
    ),
  ],
);
