import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { BonusResult, BonusRules } from "../../bonuses/rules.js";
import { uuidv7 } from "../../ids.js";
import { truck } from "./asset.js";
import { document } from "./document.js";
import { driver } from "./driver.js";
import { principal } from "./principal.js";
import { payAdjustment } from "./settlement.js";
import { TENANT_COLUMN, tenantId } from "./tenant.js";
import { trip, tripStop } from "./trip.js";

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

// Driver bonuses (docs/design/bonuses.md, docs/STATE_MACHINES.md section 60).

export const BONUS_CATEGORIES = [
  "safety",
  "performance",
  "fuel",
  "inspection",
  "referral",
  "anniversary",
  "sign_on",
  "other",
] as const;
export const BONUS_PERIODS = ["pay_period", "month", "quarter", "year", "event"] as const;
export type BonusPeriod = (typeof BONUS_PERIODS)[number];

// A bonus a company pays: its name and what drivers read about it. What it
// takes to earn it is in its versions. src/bonuses/programs.ts writes both.
export const bonusProgram = pgTable(
  "bonus_program",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    name: text("name").notNull(),
    category: text("category", { enum: BONUS_CATEGORIES }).notNull(),
    // For the drivers.
    description: text("description"),
    // How long a score is kept for; pay_period: as each driver is paid; event:
    // paid when something happens.
    period: text("period", { enum: BONUS_PERIODS }).notNull(),
    startsOn: date("starts_on", { mode: "string" }).notNull(),
    // The last day; null: goes on.
    endsOn: date("ends_on", { mode: "string" }),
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
    uniqueIndex("bonus_program_name").on(TENANT_COLUMN, sql`lower(${t.name})`),
    check("bonus_program_category_known", sql`${t.category} in (${listOf(BONUS_CATEGORIES)})`),
    check("bonus_program_period_known", sql`${t.period} in (${listOf(BONUS_PERIODS)})`),
    check("bonus_program_span", sql`${t.endsOn} >= ${t.startsOn}`),
  ],
);

// The rules from a day on. A change makes a new version from the next period,
// so what a driver works towards never changes on the way.
export const bonusProgramVersion = pgTable(
  "bonus_program_version",
  {
    tenantId: tenantId(),
    programId: uuid("program_id")
      .notNull()
      .references(() => bonusProgram.id, { onDelete: "cascade" }),
    effectiveFrom: date("effective_from", { mode: "string" }).notNull(),
    rules: jsonb("rules").$type<BonusRules>().notNull(),
    updatedBy: uuid("updated_by")
      .notNull()
      .references(() => principal.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.programId, t.effectiveFrom] })],
);

export const BONUS_DECISIONS = ["approved", "declined"] as const;
export type BonusDecision = (typeof BONUS_DECISIONS)[number];

// What the office decided about one driver's bonus. Results are worked out
// when asked for; only decisions are stored. An approved amount is paid by the
// pay adjustment it names.
export const bonusAward = pgTable(
  "bonus_award",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    programId: uuid("program_id")
      .notNull()
      .references(() => bonusProgram.id),
    driverId: uuid("driver_id")
      .notNull()
      .references(() => driver.id),
    // What it is for: period:<first day>, or the event. Paid once.
    key: text("key").notNull(),
    // The period; for an event, its day twice.
    fromDay: date("from_day", { mode: "string" }).notNull(),
    toDay: date("to_day", { mode: "string" }).notNull(),
    decision: text("decision", { enum: BONUS_DECISIONS }).notNull(),
    // What the server worked out when the office last looked; null: it could
    // not say yet.
    computed: numeric("computed", { precision: 10, scale: 2 }),
    // What is paid; 0 when declined.
    amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
    // Why, when declined or not as worked out. The driver reads it.
    reason: text("reason"),
    result: jsonb("result").$type<BonusResult>().notNull(),
    adjustmentId: uuid("adjustment_id").references(() => payAdjustment.id),
    decidedBy: uuid("decided_by")
      .notNull()
      .references(() => principal.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
    // Taken back: the bonus is to be decided again.
    undoneAt: timestamp("undone_at", { withTimezone: true }),
    undoneBy: uuid("undone_by").references(() => principal.id),
    undoReason: text("undo_reason"),
  },
  (t) => [
    uniqueIndex("bonus_award_once").on(t.programId, t.driverId, t.key).where(sql`${t.undoneAt} is null`),
    index("bonus_award_driver_idx").on(t.driverId, t.toDay),
    uniqueIndex("bonus_award_adjustment").on(t.adjustmentId),
    check("bonus_award_decision_known", sql`${t.decision} in (${listOf(BONUS_DECISIONS)})`),
    check("bonus_award_span", sql`${t.toDay} >= ${t.fromDay}`),
    check(
      "bonus_award_paid",
      sql`(${t.decision} = 'approved') = (${t.adjustmentId} is not null)
        and (${t.decision} = 'approved') = (${t.amount} > 0) and ${t.amount} >= 0`,
    ),
    check("bonus_award_declined_why", sql`${t.decision} = 'approved' or ${t.reason} is not null`),
    check(
      "bonus_award_undone_whole",
      sql`(${t.undoneAt} is null) = (${t.undoneBy} is null) and (${t.undoneAt} is null) = (${t.undoReason} is null)`,
    ),
  ],
);

// A late stop or late paperwork the office does not hold against the crew.
export const BONUS_EXCUSES = ["on_time", "paperwork"] as const;
export type BonusExcuse = (typeof BONUS_EXCUSES)[number];
export const bonusExcuse = pgTable(
  "bonus_excuse",
  {
    tenantId: tenantId(),
    tripStopId: uuid("trip_stop_id")
      .notNull()
      .references(() => tripStop.id, { onDelete: "cascade" }),
    what: text("what", { enum: BONUS_EXCUSES }).notNull(),
    reason: text("reason").notNull(),
    excusedBy: uuid("excused_by")
      .notNull()
      .references(() => principal.id),
    excusedAt: timestamp("excused_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tripStopId, t.what] }),
    check("bonus_excuse_what_known", sql`${t.what} in (${listOf(BONUS_EXCUSES)})`),
  ],
);

// Who told a driver about the company, for a referral bonus.
export const driverReferral = pgTable(
  "driver_referral",
  {
    tenantId: tenantId(),
    driverId: uuid("driver_id")
      .primaryKey()
      .references(() => driver.id, { onDelete: "cascade" }),
    referredBy: uuid("referred_by")
      .notNull()
      .references(() => driver.id, { onDelete: "cascade" }),
    updatedBy: uuid("updated_by")
      .notNull()
      .references(() => principal.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("driver_referral_by_idx").on(t.referredBy),
    check("driver_referral_other", sql`${t.referredBy} <> ${t.driverId}`),
  ],
);

// The driver safety record: accidents, roadside inspections, violations and
// complaints. Never deleted, only voided. src/safety/store.ts writes it.
export const SAFETY_KINDS = ["accident", "roadside_inspection", "violation", "complaint"] as const;
export type SafetyKind = (typeof SAFETY_KINDS)[number];
// What the company found each to be: the first counts against the driver, the
// second doesn't.
export const SAFETY_FINDINGS = {
  accident: ["preventable", "not_preventable"],
  roadside_inspection: ["violations", "clean"],
  violation: ["upheld", "dismissed"],
  complaint: ["upheld", "dismissed"],
} as const satisfies Record<SafetyKind, readonly [string, string]>;
export const ALL_FINDINGS = [
  "preventable",
  "not_preventable",
  "violations",
  "clean",
  "upheld",
  "dismissed",
] as const;
export type SafetyFinding = (typeof ALL_FINDINGS)[number];

export const driverSafetyRecord = pgTable(
  "driver_safety_record",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    driverId: uuid("driver_id")
      .notNull()
      .references(() => driver.id),
    kind: text("kind", { enum: SAFETY_KINDS }).notNull(),
    occurredOn: date("occurred_on", { mode: "string" }).notNull(),
    // Null: not decided yet.
    finding: text("finding", { enum: ALL_FINDINGS }),
    // A roadside inspection's level, 1 to 8.
    level: integer("level"),
    description: text("description"),
    // The report's or citation's number.
    reference: text("reference"),
    tripId: uuid("trip_id").references(() => trip.id, { onDelete: "set null" }),
    truckId: uuid("truck_id").references(() => truck.id, { onDelete: "set null" }),
    documentId: uuid("document_id").references(() => document.id, { onDelete: "set null" }),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidedBy: uuid("voided_by").references(() => principal.id),
    voidReason: text("void_reason"),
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
    index("driver_safety_record_driver_idx").on(t.driverId, t.occurredOn),
    index("driver_safety_record_trip_idx").on(t.tripId),
    index("driver_safety_record_truck_idx").on(t.truckId),
    index("driver_safety_record_document_idx").on(t.documentId),
    check("driver_safety_record_kind_known", sql`${t.kind} in (${listOf(SAFETY_KINDS)})`),
    check(
      "driver_safety_record_finding_fits",
      sql`${t.finding} is null or ${sql.raw(
        `(${Object.entries(SAFETY_FINDINGS)
          .map(([k, f]) => `(kind = '${k}' and finding in ('${f.join("', '")}'))`)
          .join(" or ")})`,
      )}`,
    ),
    check(
      "driver_safety_record_level",
      sql`${t.level} is null or (${t.kind} = 'roadside_inspection' and ${t.level} between 1 and 8)`,
    ),
    check(
      "driver_safety_record_void_whole",
      sql`(${t.voidedAt} is null) = (${t.voidedBy} is null) and (${t.voidedAt} is null) = (${t.voidReason} is null)`,
    ),
  ],
);

// Measures other systems keep, a value for a driver's month: typed in, or sent
// by an integration.
export const DRIVER_MEASURES = [
  "fuel_mpg",
  "idle_percent",
  "speeding_events",
  "hard_braking_events",
  "safety_score",
] as const;
export type DriverMeasure = (typeof DRIVER_MEASURES)[number];
export const driverMeasure = pgTable(
  "driver_measure",
  {
    tenantId: tenantId(),
    driverId: uuid("driver_id")
      .notNull()
      .references(() => driver.id, { onDelete: "cascade" }),
    // Its first day.
    month: date("month", { mode: "string" }).notNull(),
    measure: text("measure", { enum: DRIVER_MEASURES }).notNull(),
    value: numeric("value", { precision: 10, scale: 2 }).notNull(),
    updatedBy: uuid("updated_by")
      .notNull()
      .references(() => principal.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.driverId, t.month, t.measure] }),
    index("driver_measure_month_idx").on(t.month),
    check("driver_measure_known", sql`${t.measure} in (${listOf(DRIVER_MEASURES)})`),
    check("driver_measure_month_start", sql`extract(day from ${t.month}) = 1`),
    check(
      "driver_measure_range",
      sql`${t.value} >= 0 and (${t.measure} <> 'fuel_mpg' or ${t.value} > 0)
        and (${t.measure} not in ('idle_percent', 'safety_score') or ${t.value} <= 100)`,
    ),
  ],
);
