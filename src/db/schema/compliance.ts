import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  foreignKey,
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
import { trailer, truck } from "./asset.js";
import { customer } from "./customer.js";
import { driver } from "./driver.js";
import { principal } from "./principal.js";
import { tenantId } from "./tenant.js";
import { trip } from "./trip.js";

// Permits, filings and insurance policies (decisions PI1-PI15): one record
// for every paper a carrier must hold and renew, issued to the company, a
// truck, a trailer, a driver or a carrier it is leased to. src/compliance/store.ts writes both tables.

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

export const COMPLIANCE_KINDS = ["permit", "filing", "insurance"] as const;
export type ComplianceKind = (typeof COMPLIANCE_KINDS)[number];

// What a coverage line on a policy is (PI6). A policy's own type is its main
// line, one of these.
export const COVERAGE_TYPES = [
  "auto_liability",
  "motor_truck_cargo",
  "physical_damage",
  "general_liability",
  "workers_comp",
  "occupational_accident",
  "non_trucking_liability",
  "bobtail",
  "trailer_interchange",
  "reefer_breakdown",
  "umbrella",
  "other",
] as const;
export type CoverageType = (typeof COVERAGE_TYPES)[number];

export const PERMIT_TYPES = [
  "oversize_overweight",
  "trip_permit",
  "fuel_permit",
  "ny_hut",
  "kyu",
  "nm_wdt",
  "or_weight_mile",
  "ct_huf",
  "carb_clean_truck_check",
  "intrastate_authority",
  "port_access",
  "twic",
  "other",
] as const;

export const FILING_TYPES = [
  "ucr",
  "ifta_license",
  "irp_cab_card",
  "hvut_2290",
  "hazmat_registration",
  "scac",
  "other",
] as const;

// Every type name any kind uses; which kind takes which is in
// src/compliance/catalog.ts.
export const COMPLIANCE_TYPES = [...new Set([...PERMIT_TYPES, ...FILING_TYPES, ...COVERAGE_TYPES])] as [
  string,
  ...string[],
];

// Derived when read (PI4), never stored.
export const COMPLIANCE_STATUSES = [
  "pending",
  "active",
  "expiring",
  "expired",
  "renewed",
  "archived",
] as const;
export type ComplianceStatus = (typeof COMPLIANCE_STATUSES)[number];

// Whether a record that has run out refuses dispatch or only warns (PI8).
export const COMPLIANCE_ENFORCEMENTS = ["block", "warn"] as const;
export type ComplianceEnforcement = (typeof COMPLIANCE_ENFORCEMENTS)[number];

export const complianceRecord = pgTable(
  "compliance_record",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    kind: text("kind", { enum: COMPLIANCE_KINDS }).notNull(),
    type: text("type").notNull(),
    // Required for type other; otherwise an optional label of the fleet's own.
    name: text("name"),
    number: text("number"),
    // Who issued it: a state agency, the IRS, an insurer.
    issuer: text("issuer"),
    // US state, Canadian province or Mexican state codes, or US (federal).
    jurisdictions: text("jurisdictions").array().notNull().default(sql`'{}'::text[]`),
    // The holder: one of these, or none for the company itself (PI2).
    truckId: uuid("truck_id").references(() => truck.id),
    trailerId: uuid("trailer_id").references(() => trailer.id),
    driverId: uuid("driver_id").references(() => driver.id),
    // A carrier the company is leased to: its paper counts for every truck
    // leased to it (src/leases).
    carrierId: uuid("carrier_id").references(() => customer.id),
    // A permit for one move (oversize, trip or fuel permit).
    tripId: uuid("trip_id").references(() => trip.id),
    validFrom: date("valid_from", { mode: "string" }),
    // Null: it does not run out.
    expiresOn: date("expires_on", { mode: "string" }),
    carryInCab: boolean("carry_in_cab").notNull(),
    enforcement: text("enforcement", { enum: COMPLIANCE_ENFORCEMENTS }).notNull(),
    // The record this one renews (PI5).
    renewedFromId: uuid("renewed_from_id"),
    // Insurance (PI6).
    namedInsured: text("named_insured"),
    agentName: text("agent_name"),
    agentEmail: text("agent_email"),
    agentPhone: text("agent_phone"),
    premium: numeric("premium", { precision: 12, scale: 2 }),
    fmcsaFiling: boolean("fmcsa_filing"),
    // A policy that lists the units or the drivers it covers (PI16): dispatch
    // warns of one not on the list.
    schedulesUnits: boolean("schedules_units").notNull().default(false),
    schedulesDrivers: boolean("schedules_drivers").notNull().default(false),
    notes: text("notes"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.renewedFromId], foreignColumns: [t.id] }),
    // One live renewal per record.
    uniqueIndex("compliance_record_renewed_once")
      .on(t.tenantId, t.renewedFromId)
      .where(sql`${t.renewedFromId} is not null and ${t.archivedAt} is null`),
    index("compliance_record_expires_idx").on(t.tenantId, t.expiresOn),
    index("compliance_record_truck_idx").on(t.truckId).where(sql`${t.truckId} is not null`),
    index("compliance_record_trailer_idx").on(t.trailerId).where(sql`${t.trailerId} is not null`),
    index("compliance_record_driver_idx").on(t.driverId).where(sql`${t.driverId} is not null`),
    index("compliance_record_carrier_idx").on(t.carrierId).where(sql`${t.carrierId} is not null`),
    index("compliance_record_trip_idx").on(t.tripId).where(sql`${t.tripId} is not null`),
    check("compliance_record_kind_known", sql`${t.kind} in (${listOf(COMPLIANCE_KINDS)})`),
    check("compliance_record_type_known", sql`${t.type} in (${listOf(COMPLIANCE_TYPES)})`),
    check(
      "compliance_record_enforcement_known",
      sql`${t.enforcement} in (${listOf(COMPLIANCE_ENFORCEMENTS)})`,
    ),
    check(
      "compliance_record_one_holder",
      sql`num_nonnulls(${t.truckId}, ${t.trailerId}, ${t.driverId}, ${t.carrierId}) <= 1`,
    ),
    check(
      "compliance_record_dates",
      sql`${t.validFrom} is null or ${t.expiresOn} is null or ${t.validFrom} <= ${t.expiresOn}`,
    ),
    check("compliance_record_other_named", sql`${t.type} <> 'other' or ${t.name} is not null`),
    check(
      "compliance_record_insurance_only",
      sql`${t.kind} = 'insurance' or (num_nonnulls(${t.namedInsured}, ${t.agentName}, ${t.agentEmail}, ${t.agentPhone}, ${t.premium}, ${t.fmcsaFiling}) = 0 and not ${t.schedulesUnits} and not ${t.schedulesDrivers})`,
    ),
    check("compliance_record_premium", sql`${t.premium} is null or ${t.premium} >= 0`),
  ],
);

// A coverage line on an insurance policy (PI6): its limit per occurrence,
// an aggregate and a deductible, in US dollars.
export const complianceCoverage = pgTable(
  "compliance_coverage",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    recordId: uuid("record_id")
      .notNull()
      .references(() => complianceRecord.id, { onDelete: "cascade" }),
    type: text("type", { enum: COVERAGE_TYPES }).notNull(),
    limitAmount: numeric("limit_amount", { precision: 14, scale: 2 }),
    aggregateAmount: numeric("aggregate_amount", { precision: 14, scale: 2 }),
    deductible: numeric("deductible", { precision: 14, scale: 2 }),
    position: integer("position").notNull(),
  },
  (t) => [
    uniqueIndex("compliance_coverage_type").on(t.tenantId, t.recordId, t.type),
    check("compliance_coverage_type_known", sql`${t.type} in (${listOf(COVERAGE_TYPES)})`),
    check(
      "compliance_coverage_amounts",
      sql`coalesce(${t.limitAmount}, 0) >= 0 and coalesce(${t.aggregateAmount}, 0) >= 0 and coalesce(${t.deductible}, 0) >= 0`,
    ),
  ],
);

// A unit or driver on a policy's schedule (PI16), from addedOn until the day
// before removedOn. A unit carries the value it is insured for.
export const complianceSchedule = pgTable(
  "compliance_schedule",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    recordId: uuid("record_id")
      .notNull()
      .references(() => complianceRecord.id, { onDelete: "cascade" }),
    truckId: uuid("truck_id").references(() => truck.id),
    trailerId: uuid("trailer_id").references(() => trailer.id),
    driverId: uuid("driver_id").references(() => driver.id),
    statedValue: numeric("stated_value", { precision: 12, scale: 2 }),
    addedOn: date("added_on", { mode: "string" }).notNull(),
    removedOn: date("removed_on", { mode: "string" }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("compliance_schedule_record_idx").on(t.recordId),
    // On a schedule once at a time.
    uniqueIndex("compliance_schedule_once")
      .on(t.tenantId, t.recordId, sql`coalesce(${t.truckId}, ${t.trailerId}, ${t.driverId})`)
      .where(sql`${t.removedOn} is null`),
    check(
      "compliance_schedule_one_holder",
      sql`num_nonnulls(${t.truckId}, ${t.trailerId}, ${t.driverId}) = 1`,
    ),
    check("compliance_schedule_dates", sql`${t.removedOn} is null or ${t.removedOn} > ${t.addedOn}`),
    check(
      "compliance_schedule_value",
      sql`${t.statedValue} is null or (${t.statedValue} >= 0 and ${t.driverId} is null)`,
    ),
  ],
);

// The cover a customer asks its carriers for (PI18): a minimum limit per
// coverage type, checked at dispatch and by GET /customers/{id}/insurance-check.
export const customerInsuranceRequirement = pgTable(
  "customer_insurance_requirement",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customer.id, { onDelete: "cascade" }),
    type: text("type", { enum: COVERAGE_TYPES }).notNull(),
    // Null: any limit will do, so long as the cover is held.
    minLimit: numeric("min_limit", { precision: 14, scale: 2 }),
    // The customer wants to be named on the certificate as additional insured.
    additionalInsured: boolean("additional_insured").notNull().default(false),
    position: integer("position").notNull(),
  },
  (t) => [
    uniqueIndex("customer_insurance_requirement_type").on(t.tenantId, t.customerId, t.type),
    check("customer_insurance_requirement_type_known", sql`${t.type} in (${listOf(COVERAGE_TYPES)})`),
    check("customer_insurance_requirement_limit", sql`${t.minLimit} is null or ${t.minLimit} >= 0`),
  ],
);
