import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { trailer, truck } from "./asset.js";
import { driver } from "./driver.js";
import { maintenanceDefect } from "./maintenance.js";
import { principal } from "./principal.js";
import { tenantId } from "./tenant.js";

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

// Driver vehicle inspection reports (docs/STATE_MACHINES.md section 56,
// docs/design/inspection-reports.md). A report is written once, signed, and
// never changed or deleted. What is wrong with a unit is a
// maintenance_defect; a report names the ones it found.

export const INSPECTION_KINDS = ["pre_trip", "post_trip"] as const;
export type InspectionKind = (typeof INSPECTION_KINDS)[number];

// not_answered: on the company's list, and the driver's app sent no answer.
export const ITEM_RESULTS = ["ok", "defect", "not_applicable", "not_answered"] as const;
export type ItemResult = (typeof ITEM_RESULTS)[number];
export type AnsweredItem = { key: string; label: string; required: boolean; result: ItemResult };

export const inspectionReport = pgTable(
  "inspection_report",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    // The app's own id for it, so one sent twice is saved once, however late.
    submissionId: uuid("submission_id").notNull(),
    kind: text("kind", { enum: INSPECTION_KINDS }).notNull(),
    // The truck driven, whether or not the report covers it.
    truckId: uuid("truck_id")
      .notNull()
      .references(() => truck.id),
    startedAt: timestamp("started_at", { withTimezone: true }),
    // When it was signed, by the driver's own clock.
    inspectedAt: timestamp("inspected_at", { withTimezone: true }).notNull(),
    odometer: integer("odometer"),
    notes: text("notes"),
    // Who signed: the driver, the name they typed, the sign-in it came through
    // and the words they signed under.
    driverId: uuid("driver_id")
      .notNull()
      .references(() => driver.id),
    signedName: text("signed_name").notNull(),
    signedBy: uuid("signed_by")
      .notNull()
      .references(() => principal.id),
    viaTablet: boolean("via_tablet").notNull(),
    statement: text("statement").notNull(),
    // Everyone seated in the truck then, the signer included.
    driverIds: uuid("driver_ids").array().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("inspection_report_submission").on(t.tenantId, t.signedBy, t.submissionId),
    index("inspection_report_truck_idx").on(t.truckId, t.inspectedAt),
    index("inspection_report_driver_idx").on(t.driverId, t.inspectedAt),
    check("inspection_report_kind_known", sql`${t.kind} in (${listOf(INSPECTION_KINDS)})`),
    check("inspection_report_odometer", sql`${t.odometer} is null or ${t.odometer} >= 0`),
    check("inspection_report_order", sql`${t.startedAt} is null or ${t.startedAt} <= ${t.inspectedAt}`),
  ],
);

// One truck or trailer a report covers, as it was named then.
export const inspectionUnit = pgTable(
  "inspection_unit",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    reportId: uuid("report_id")
      .notNull()
      .references(() => inspectionReport.id),
    truckId: uuid("truck_id").references(() => truck.id),
    trailerId: uuid("trailer_id").references(() => trailer.id),
    position: integer("position").notNull(),
    unitNumber: text("unit_number").notNull(),
    plate: text("plate"),
    plateState: text("plate_state"),
    // The items with their labels as they stood that day.
    items: jsonb("items").$type<AnsweredItem[]>().notNull(),
  },
  (t) => [
    uniqueIndex("inspection_unit_position").on(t.reportId, t.position),
    index("inspection_unit_truck_idx").on(t.truckId).where(sql`${t.truckId} is not null`),
    index("inspection_unit_trailer_idx").on(t.trailerId).where(sql`${t.trailerId} is not null`),
    check("inspection_unit_one", sql`num_nonnulls(${t.truckId}, ${t.trailerId}) = 1`),
  ],
);

// A defect a report lists on a unit: found then, or already known and still there.
export const inspectionDefect = pgTable(
  "inspection_defect",
  {
    tenantId: tenantId(),
    unitId: uuid("unit_id")
      .notNull()
      .references(() => inspectionUnit.id),
    defectId: uuid("defect_id")
      .notNull()
      .references(() => maintenanceDefect.id),
    position: integer("position").notNull(),
    itemKey: text("item_key"),
    itemLabel: text("item_label"),
    // As the driver judged it then.
    unsafe: boolean("unsafe").notNull(),
    seenAgain: boolean("seen_again").notNull(),
    note: text("note"),
  },
  (t) => [
    primaryKey({ name: "inspection_defect_pk", columns: [t.unitId, t.defectId] }),
    index("inspection_defect_defect_idx").on(t.defectId),
  ],
);

// How a defect stood when a driver signed that they reviewed the report.
export type ReviewedDefect = {
  defectId: string;
  // The carrier's certification then: repaired, no_repair_needed, or none yet.
  resolution: string | null;
  resolvedAt: string | null;
};

// The next driver's review of what a report says of one unit (49 CFR 396.13).
export const inspectionReview = pgTable(
  "inspection_review",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    unitId: uuid("unit_id")
      .notNull()
      .references(() => inspectionUnit.id),
    driverId: uuid("driver_id")
      .notNull()
      .references(() => driver.id),
    signedName: text("signed_name").notNull(),
    signedBy: uuid("signed_by")
      .notNull()
      .references(() => principal.id),
    viaTablet: boolean("via_tablet").notNull(),
    statement: text("statement").notNull(),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }).notNull(),
    defects: jsonb("defects").$type<ReviewedDefect[]>().notNull(),
    // Every defect was certified by then.
    certified: boolean("certified").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("inspection_review_unit_idx").on(t.unitId, t.reviewedAt)],
);
