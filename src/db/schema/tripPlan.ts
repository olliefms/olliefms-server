import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { driver } from "./driver.js";
import type { AppointmentKind, ServiceType } from "./load.js";
import { principal } from "./principal.js";
import { tenantId } from "./tenant.js";
import { type TripStopKind, trip } from "./trip.js";

// Where a trip stands for its crew. taken_back: undispatched.
export type PlanState = "under_way" | "taken_back" | "cancelled" | "tonu";

export type PlanStop = {
  id: string;
  type: "pickup" | "delivery" | TripStopKind;
  name: string;
  facility: {
    id: string;
    name: string;
    address: string;
    city: string;
    state: string;
    postalCode: string | null;
  };
  zone: string;
  // Instants.
  start: string | null;
  end: string | null;
  appointmentKind: AppointmentKind | null;
  serviceType: ServiceType | null;
  reference: string | null;
  hazmat: boolean;
  // The load's special instructions, the stop's notes, the facility's
  // instructions for drivers.
  instructions: string;
};

// What a trip's crew is told of it, and nothing else: no money, no office
// notes, no load stop's notes (docs/design/trip-changes.md, TC2).
export type TripPlan = {
  state: PlanState;
  truck: { id: string; unitNumber: string } | null;
  trailers: Array<{ id: string; unitNumber: string }>;
  drivers: Array<{ id: string; name: string }>;
  notes: string;
  // Not the skipped ones, in order.
  stops: PlanStop[];
};

// Each version of what a trip's crew was told, from its dispatch on: 1, then
// one more each time it differs. Never changed. Written by settlePlans
// (src/trips/plans.ts) under the fleet write lock.
export const tripPlan = pgTable(
  "trip_plan",
  {
    tenantId: tenantId(),
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trip.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    plan: jsonb("plan").$type<TripPlan>().notNull(),
    at: timestamp("at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tripId, t.version] }),
    check("trip_plan_version_range", sql`${t.version} >= 1`),
  ],
);

export const CONFIRMED_VIA = ["app", "tablet", "office"] as const;
export type ConfirmedVia = (typeof CONFIRMED_VIA)[number];

// How far each driver a trip was sent to has got with its versions. A driver
// taken off the trip keeps the row: they are still to be told.
export const tripPlanDriver = pgTable(
  "trip_plan_driver",
  {
    tenantId: tenantId(),
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trip.id, { onDelete: "cascade" }),
    driverId: uuid("driver_id")
      .notNull()
      .references(() => driver.id),
    // The version they are taken to know: the one they were sent, then the
    // last they confirmed, or made themselves. What differs since is to confirm.
    knownVersion: integer("known_version").notNull(),
    // Their last confirmation; who made it, and how.
    confirmedVersion: integer("confirmed_version"),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    confirmedBy: uuid("confirmed_by").references(() => principal.id),
    confirmedVia: text("confirmed_via", { enum: CONFIRMED_VIA }),
  },
  (t) => [
    primaryKey({ columns: [t.tripId, t.driverId] }),
    foreignKey({
      name: "trip_plan_driver_known_fk",
      columns: [t.tripId, t.knownVersion],
      foreignColumns: [tripPlan.tripId, tripPlan.version],
    }).onDelete("cascade"),
    index("trip_plan_driver_driver_idx").on(t.driverId),
    check(
      "trip_plan_driver_confirmed_whole",
      sql`(${t.confirmedVersion} is null) = (${t.confirmedAt} is null)
        and (${t.confirmedVersion} is null) = (${t.confirmedBy} is null)
        and (${t.confirmedVersion} is null) = (${t.confirmedVia} is null)`,
    ),
    check("trip_plan_driver_via_known", sql`${t.confirmedVia} in ('app', 'tablet', 'office')`),
  ],
);
