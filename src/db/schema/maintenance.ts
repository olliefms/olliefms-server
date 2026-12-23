import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  date,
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
import { trailer, truck } from "./asset.js";
import { facility } from "./facility.js";
import { principal } from "./principal.js";
import { tenantId } from "./tenant.js";

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

// What the work was (decision MA2): a fixed list, so filters and reports stay
// clean. `repair` is anything mechanical the others do not name.
export const MAINTENANCE_CATEGORIES = [
  "preventive_maintenance",
  "inspection",
  "oil_change",
  "tires",
  "brakes",
  "engine",
  "electrical",
  "body",
  "reefer",
  "recall",
  "repair",
  "other",
] as const;
export type MaintenanceCategory = (typeof MAINTENANCE_CATEGORIES)[number];

// Where a job is (MA1), generated from its dates, never stored as a copy.
export const MAINTENANCE_STATUSES = ["open", "in_progress", "completed", "cancelled"] as const;
export type MaintenanceStatus = (typeof MAINTENANCE_STATUSES)[number];

// What a program is for: trucks or trailers, never both.
export const MAINTENANCE_UNIT_KINDS = ["truck", "trailer"] as const;
export type MaintenanceUnitKind = (typeof MAINTENANCE_UNIT_KINDS)[number];

// A maintenance program (MA5): a named list of services, each due by miles,
// engine hours, days or a mix, assigned to many trucks or many trailers.
// Editing a service changes it for every unit in the program. Archived, never
// deleted once a unit or record names it. src/maintenance/programs.ts writes it.
export const maintenanceProgram = pgTable(
  "maintenance_program",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    name: text("name").notNull(),
    appliesTo: text("applies_to", { enum: MAINTENANCE_UNIT_KINDS }).notNull(),
    notes: text("notes"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("maintenance_program_name_active")
      .on(t.tenantId, sql`lower(${t.name})`)
      .where(sql`${t.archivedAt} is null`),
    check("maintenance_program_applies_to_known", sql`${t.appliesTo} in (${listOf(MAINTENANCE_UNIT_KINDS)})`),
  ],
);

// One service in a program ("PM A", "Oil and filter"): due every so many
// miles, engine hours or days, whichever comes first. At least one interval.
export const maintenanceService = pgTable(
  "maintenance_service",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    programId: uuid("program_id")
      .notNull()
      .references(() => maintenanceProgram.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    category: text("category", { enum: MAINTENANCE_CATEGORIES }).notNull(),
    everyMiles: integer("every_miles"),
    everyEngineHours: integer("every_engine_hours"),
    everyDays: integer("every_days"),
    // In the program's order.
    position: integer("position").notNull(),
  },
  (t) => [
    uniqueIndex("maintenance_service_name").on(t.tenantId, t.programId, sql`lower(${t.name})`),
    check("maintenance_service_category_known", sql`${t.category} in (${listOf(MAINTENANCE_CATEGORIES)})`),
    check(
      "maintenance_service_interval",
      sql`num_nonnulls(${t.everyMiles}, ${t.everyEngineHours}, ${t.everyDays}) >= 1
        and coalesce(${t.everyMiles}, 1) > 0 and coalesce(${t.everyEngineHours}, 1) > 0
        and coalesce(${t.everyDays}, 1) > 0`,
    ),
  ],
);

// A truck or trailer in a program, from a start date and reading: a service
// never done on the unit counts from there. Overrides change one service's
// intervals for this unit alone: { [serviceId]: { everyMiles?, everyEngineHours?, everyDays? } }.
export const maintenanceAssignment = pgTable(
  "maintenance_assignment",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    programId: uuid("program_id")
      .notNull()
      .references(() => maintenanceProgram.id),
    truckId: uuid("truck_id").references(() => truck.id),
    trailerId: uuid("trailer_id").references(() => trailer.id),
    startedOn: date("started_on", { mode: "string" }).notNull(),
    startOdometer: integer("start_odometer"),
    startEngineHours: numeric("start_engine_hours", { precision: 8, scale: 1 }),
    overrides: jsonb("overrides").$type<Record<string, ServiceIntervals>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("maintenance_assignment_unit").on(
      t.tenantId,
      t.programId,
      sql`coalesce(${t.truckId}, ${t.trailerId})`,
    ),
    index("maintenance_assignment_truck_idx").on(t.truckId).where(sql`${t.truckId} is not null`),
    index("maintenance_assignment_trailer_idx").on(t.trailerId).where(sql`${t.trailerId} is not null`),
    check("maintenance_assignment_one_unit", sql`num_nonnulls(${t.truckId}, ${t.trailerId}) = 1`),
    check(
      "maintenance_assignment_start_odometer",
      sql`${t.startOdometer} is null or ${t.startOdometer} >= 0`,
    ),
    check(
      "maintenance_assignment_start_hours",
      sql`${t.startEngineHours} is null or ${t.startEngineHours} >= 0`,
    ),
  ],
);

export type ServiceIntervals = {
  everyMiles?: number | null | undefined;
  everyEngineHours?: number | null | undefined;
  everyDays?: number | null | undefined;
};

// One maintenance job on one truck or one trailer (decision MA1): a work
// order, open until it is started, completed or cancelled. The money is on the
// expenses that name it (MA3), never here. Records stay when their unit is
// archived (49 CFR 396.3(c)); a unit with records is never deleted.
// src/maintenance/store.ts writes it.
export const maintenanceRecord = pgTable(
  "maintenance_record",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    // Exactly one, set at create and never changed.
    truckId: uuid("truck_id").references(() => truck.id),
    trailerId: uuid("trailer_id").references(() => trailer.id),
    category: text("category", { enum: MAINTENANCE_CATEGORIES }).notNull(),
    // The three-digit VMRS system code, when the shop gives one.
    systemCode: text("system_code"),
    description: text("description").notNull(),
    notes: text("notes"),
    // The program service this job does, which resets its reminder when completed.
    serviceId: uuid("service_id").references(() => maintenanceService.id, { onDelete: "set null" }),
    // Who did it: a shop's name, and its facility when it is one.
    vendor: text("vendor"),
    facilityId: uuid("facility_id").references(() => facility.id),
    // The shop's work order or invoice number.
    workOrderRef: text("work_order_ref"),
    // Readings when the work was done.
    odometer: integer("odometer"),
    engineHours: numeric("engine_hours", { precision: 8, scale: 1 }),
    // The fleet's day each reading was taken: the day the work was done when
    // given at completion, else the day it was entered. Null with a reading: a
    // row from before migration 0078 (src/maintenance/due.ts falls back).
    odometerReadOn: date("odometer_read_on", { mode: "string" }),
    engineHoursReadOn: date("engine_hours_read_on", { mode: "string" }),
    scheduledFor: date("scheduled_for", { mode: "string" }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedOn: date("completed_on", { mode: "string" }),
    completedBy: uuid("completed_by").references(() => principal.id),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelledBy: uuid("cancelled_by").references(() => principal.id),
    cancelReason: text("cancel_reason"),
    // An annual inspection (49 CFR 396.17): completing it moves the unit's
    // inspectionDueOn on.
    annualInspection: boolean("annual_inspection").notNull().default(false),
    // When this record put its unit out of service (MA4), so completing or
    // cancelling it puts the unit back only if nobody changed the flag since.
    outOfServiceSetAt: timestamp("out_of_service_set_at", { withTimezone: true }),
    status: text("status", { enum: MAINTENANCE_STATUSES })
      .notNull()
      .generatedAlwaysAs(
        sql`case when cancelled_at is not null then 'cancelled'
          when completed_on is not null then 'completed'
          when started_at is not null then 'in_progress' else 'open' end`,
      ),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("maintenance_record_truck_idx").on(t.truckId, t.completedOn).where(sql`${t.truckId} is not null`),
    index("maintenance_record_trailer_idx")
      .on(t.trailerId, t.completedOn)
      .where(sql`${t.trailerId} is not null`),
    index("maintenance_record_status_idx").on(t.tenantId, t.status, t.id),
    index("maintenance_record_service_idx").on(t.serviceId).where(sql`${t.serviceId} is not null`),
    check("maintenance_record_one_unit", sql`num_nonnulls(${t.truckId}, ${t.trailerId}) = 1`),
    check("maintenance_record_category_known", sql`${t.category} in (${listOf(MAINTENANCE_CATEGORIES)})`),
    check("maintenance_record_system_code", sql`${t.systemCode} is null or ${t.systemCode} ~ '^[0-9]{3}$'`),
    check("maintenance_record_odometer", sql`${t.odometer} is null or ${t.odometer} >= 0`),
    check("maintenance_record_engine_hours", sql`${t.engineHours} is null or ${t.engineHours} >= 0`),
    check("maintenance_record_completed_whole", sql`(${t.completedOn} is null) = (${t.completedBy} is null)`),
    check(
      "maintenance_record_cancelled_whole",
      sql`(${t.cancelledAt} is null) = (${t.cancelledBy} is null)
        and (${t.cancelledAt} is null) = (${t.cancelReason} is null)`,
    ),
    check("maintenance_record_done_once", sql`${t.completedOn} is null or ${t.cancelledAt} is null`),
  ],
);

// How a defect ended (MA6): repaired by a completed maintenance record, or
// judged to need no repair (49 CFR 396.11(a)(3): who decided and why).
export const DEFECT_RESOLUTIONS = ["repaired", "no_repair_needed"] as const;
export type DefectResolution = (typeof DEFECT_RESOLUTIONS)[number];
// Where a defect is: open (reported), scheduled (a maintenance record names
// it and is not done), resolved. Generated, never stored as a copy.
export const DEFECT_STATUSES = ["open", "scheduled", "resolved"] as const;
export type DefectStatus = (typeof DEFECT_STATUSES)[number];

// A defect a driver or truck device reported on a truck or a trailer hooked
// to it (decision MA6): the defect half of a driver vehicle inspection
// report. Resolved by the maintenance record that names it when that record
// is completed, or closed as needing no repair. src/maintenance/defects.ts
// writes it.
export const maintenanceDefect = pgTable(
  "maintenance_defect",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    truckId: uuid("truck_id").references(() => truck.id),
    trailerId: uuid("trailer_id").references(() => trailer.id),
    category: text("category", { enum: MAINTENANCE_CATEGORIES }).notNull(),
    description: text("description").notNull(),
    // Not safe to drive: the unit goes out of service at once.
    unsafe: boolean("unsafe").notNull().default(false),
    odometer: integer("odometer"),
    reportedAt: timestamp("reported_at", { withTimezone: true }).notNull().defaultNow(),
    reportedBy: uuid("reported_by")
      .notNull()
      .references(() => principal.id),
    // The drivers it is credited to: the reporter, or the drivers seated in
    // the reporting device's truck.
    reportedByDriverIds: uuid("reported_by_driver_ids").array().notNull().default(sql`'{}'::uuid[]`),
    // The maintenance record that repairs it.
    maintenanceId: uuid("maintenance_id").references(() => maintenanceRecord.id, { onDelete: "set null" }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedBy: uuid("resolved_by").references(() => principal.id),
    resolution: text("resolution", { enum: DEFECT_RESOLUTIONS }),
    resolutionNote: text("resolution_note"),
    // When this defect put its unit out of service, so resolving it puts the
    // unit back only if nobody changed the flag since (as MA4).
    outOfServiceSetAt: timestamp("out_of_service_set_at", { withTimezone: true }),
    // A defect certified as dealt with that a later inspection found again.
    repeatOfId: uuid("repeat_of_id").references((): AnyPgColumn => maintenanceDefect.id),
    status: text("status", { enum: DEFECT_STATUSES })
      .notNull()
      .generatedAlwaysAs(
        sql`case when resolved_at is not null then 'resolved'
          when maintenance_id is not null then 'scheduled' else 'open' end`,
      ),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("maintenance_defect_truck_idx").on(t.truckId, t.status).where(sql`${t.truckId} is not null`),
    index("maintenance_defect_trailer_idx").on(t.trailerId, t.status).where(sql`${t.trailerId} is not null`),
    index("maintenance_defect_status_idx").on(t.tenantId, t.status, t.id),
    index("maintenance_defect_maintenance_idx")
      .on(t.maintenanceId)
      .where(sql`${t.maintenanceId} is not null`),
    check("maintenance_defect_one_unit", sql`num_nonnulls(${t.truckId}, ${t.trailerId}) = 1`),
    check("maintenance_defect_category_known", sql`${t.category} in (${listOf(MAINTENANCE_CATEGORIES)})`),
    check("maintenance_defect_odometer", sql`${t.odometer} is null or ${t.odometer} >= 0`),
    check(
      "maintenance_defect_resolved_whole",
      sql`(${t.resolvedAt} is null) = (${t.resolvedBy} is null)
        and (${t.resolvedAt} is null) = (${t.resolution} is null)`,
    ),
    check(
      "maintenance_defect_no_repair_reason",
      sql`${t.resolution} is distinct from 'no_repair_needed' or ${t.resolutionNote} is not null`,
    ),
    check(
      "maintenance_defect_resolution_known",
      sql`${t.resolution} is null or ${t.resolution} in (${listOf(DEFECT_RESOLUTIONS)})`,
    ),
  ],
);

// A driver saw an open defect on equipment they took over (49 CFR 396.13(b)):
// once per principal per defect.
export const maintenanceDefectAck = pgTable(
  "maintenance_defect_ack",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    defectId: uuid("defect_id")
      .notNull()
      .references(() => maintenanceDefect.id, { onDelete: "cascade" }),
    principalId: uuid("principal_id")
      .notNull()
      .references(() => principal.id),
    driverId: uuid("driver_id"),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("maintenance_defect_ack_once").on(t.tenantId, t.defectId, t.principalId)],
);
