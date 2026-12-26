import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  date,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { DRIVER_KIND } from "../../fleet/kinds.js";
import { uuidv7 } from "../../ids.js";
import { fleet } from "./fleet.js";
import { payPlan } from "./payPlan.js";
import { payRateChecks, payRateColumns } from "./payRates.js";
import { principal } from "./principal.js";
import { terminal } from "./terminal.js";

// company: the fleet's employee (W-2). owner_operator: drives their own truck
// under the fleet's authority. lease_purchase: drives a truck they are buying
// from the fleet. Settlements (#396) pay each differently; for now it is data.
export const DRIVER_CLASSIFICATIONS = ["company", "owner_operator", "lease_purchase"] as const;
export type DriverClassification = (typeof DRIVER_CLASSIFICATIONS)[number];

// A person who drives for the fleet. Linked to at most one principal (the
// driver's own account), which is what makes a :self scope reach this
// driver's records. What a driver is doing now (on a trip or not) is never
// stored here: trips say it (R22). The truck a driver is in is a seat
// (src/db/schema/asset.ts). Never deleted once it has history; otherwise
// drivers:delete may remove it. src/drivers/store.ts is the code that writes it.
export const driver = pgTable(
  DRIVER_KIND,
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    name: text("name").notNull(),
    principalId: uuid("principal_id").references(() => principal.id),
    // The home terminal: pay periods follow its time zone, and a pay rate the
    // driver does not override is the terminal's.
    terminalId: uuid("terminal_id").references(() => terminal.id),
    // The group the driver runs with, if any.
    fleetId: uuid("fleet_id").references(() => fleet.id),
    // Null: their fleet's pay plan, else the company's (src/payPlans/resolve.ts).
    payPlanId: uuid("pay_plan_id").references(() => payPlan.id),
    phone: text("phone"),
    email: text("email"),
    licenseNumber: text("license_number"),
    // A US state, Canadian province or Mexican state code, uppercase.
    licenseState: text("license_state"),
    licenseExpiresOn: date("license_expires_on"),
    // The commercial driver's licence class (A, B or C) and its endorsements
    // (H, N, P, S, T, X), each once, in that order.
    cdlClass: text("cdl_class"),
    cdlEndorsements: text("cdl_endorsements").array().notNull().default(sql`'{}'::text[]`),
    medicalCardExpiresOn: date("medical_card_expires_on"),
    classification: text("classification").notNull().default("company"),
    hiredOn: date("hired_on"),
    // The last day of employment, apart from archiving: a driver's
    // qualification file is kept three years after it (49 CFR 391.51). On and
    // after it the driver cannot be seated.
    terminatedOn: date("terminated_on"),
    dateOfBirth: date("date_of_birth"),
    notes: text("notes"),
    // What the driver declares about themselves (the fleet may set them too):
    // a pet in the truck, and smoking or vaping. Null: not declared yet. The
    // fleet decides truck assignments from them; the server only keeps them.
    // Whom to call in an emergency, and where to send mail (decision ME4):
    // the driver keeps them up to date.
    emergencyContactName: text("emergency_contact_name"),
    emergencyContactPhone: text("emergency_contact_phone"),
    emergencyContactRelationship: text("emergency_contact_relationship"),
    mailingLine1: text("mailing_line1"),
    mailingLine2: text("mailing_line2"),
    mailingCity: text("mailing_city"),
    mailingState: text("mailing_state"),
    mailingPostalCode: text("mailing_postal_code"),
    mailingCountry: text("mailing_country"),
    hasPet: boolean("has_pet"),
    smokes: boolean("smokes"),
    // When either declaration last changed, and who changed it.
    declaredAt: timestamp("declared_at", { withTimezone: true }),
    declaredBy: uuid("declared_by").references(() => principal.id),
    ...payRateColumns(),
    // A hired driver on an owner-operator's truck whose pay goes on that
    // owner-operator's statement (settlements, ST7); they get none of their own.
    settlesThroughDriverId: uuid("settles_through_driver_id").references((): AnyPgColumn => driver.id),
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
    ...payRateChecks(DRIVER_KIND, table),
    check("driver_settles_through_other", sql`${table.settlesThroughDriverId} <> ${table.id}`),
    uniqueIndex("driver_principal_unique").on(table.principalId),
    index("driver_terminal_idx").on(table.terminalId),
    index("driver_fleet_idx").on(table.fleetId),
    index("driver_pay_plan_idx").on(table.payPlanId),
    check("driver_cdl_class", sql`${table.cdlClass} in ('A', 'B', 'C')`),
    check(
      "driver_cdl_endorsements",
      sql`${table.cdlEndorsements} <@ array['H', 'N', 'P', 'S', 'T', 'X']::text[]`,
    ),
    check(
      "driver_classification_known",
      sql`${table.classification} in (${sql.raw(DRIVER_CLASSIFICATIONS.map((c) => `'${c}'`).join(", "))})`,
    ),
    check("driver_terminated_after_hired", sql`${table.terminatedOn} >= ${table.hiredOn}`),
    check("driver_declared_by", sql`(${table.declaredAt} is null) = (${table.declaredBy} is null)`),
    check("driver_free_dwell_range", sql`${table.freeDwellMinutes} between 0 and 10080`),
    check("driver_late_grace_range", sql`${table.lateGraceMinutes} between 0 and 1440`),
  ],
);
