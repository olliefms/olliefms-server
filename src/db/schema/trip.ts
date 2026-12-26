import { type SQL, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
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
import { uuidv7 } from "../../ids.js";
import { trailer, truck } from "./asset.js";
import { driver } from "./driver.js";
import { facility } from "./facility.js";
import { CANCEL_REASONS, loadStop } from "./load.js";
import { MILES_SOURCES, milesSourceChecks } from "./miles.js";
import { payRateChecks, payRateColumns } from "./payRates.js";
import { principal } from "./principal.js";
import { TENANT_COLUMN, tenantId } from "./tenant.js";

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

// Where a trip is. Nothing stores it: it follows from the trip's own columns
// (the generated trip.status), and the progress columns follow from its stops'
// actual times, which src/trips/store.ts keeps in step.
// planned: no truck or no driver yet. assigned: a truck and a driver.
// dispatched: sent to the driver. in_transit: the freight is aboard (the
// first pickup departed; with no pickup, the first stop). delivered: every
// stop departed or skipped. completed: closed by the office. cancelled: with a
// reason; tonu is one of them, for a truck dispatched and released unused.
export const TRIP_STATUSES = [
  "planned",
  "assigned",
  "dispatched",
  "in_transit",
  "delivered",
  "completed",
  "cancelled",
] as const;
export type TripStatus = (typeof TRIP_STATUSES)[number];

// A trip stop that is not one of a load's planned stops. pickup and delivery
// come only from a load: such a trip stop names the load stop instead.
// relay: freight handed over or taken on between trips (a cross-dock).
// empty_move: an empty trailer picked up or dropped. waypoint: somewhere the
// truck must pass or wait where nothing is serviced (a hold).
// Who set a stop's actual arrival or departure.
export const ACTUAL_SOURCES = ["manual", "geofence"] as const;
export type ActualSource = (typeof ACTUAL_SOURCES)[number];

export const TRIP_STOP_KINDS = [
  "relay",
  "empty_move",
  "fuel",
  "terminal",
  "maintenance",
  "waypoint",
] as const;
export type TripStopKind = (typeof TRIP_STOP_KINDS)[number];

// Stops that are freight work, for the extra-stop fee: a load's pickups and
// deliveries, relays and empty moves.
export const SERVICE_STOP_KINDS: readonly string[] = ["pickup", "delivery", "relay", "empty_move"];

// One run of a truck and its driver (or team) through a list of stops. Its
// stops carry what actually happened (arrival, departure, ETA); the plan for a
// load's pickups and deliveries stays on the load's stops, which trip stops
// name. src/trips/store.ts is the code that writes all three tables.
export const trip = pgTable(
  "trip",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    // TR-<year>-<n> unless given; unique, ignoring case.
    tripNumber: text("trip_number").notNull(),
    truckId: uuid("truck_id").references(() => truck.id),
    driverId: uuid("driver_id").references(() => driver.id),
    // The second driver of a team.
    coDriverId: uuid("co_driver_id").references(() => driver.id),
    // Its trailers are whatever the truck pulls, not ones the office picked:
    // until it is dispatched they change with the truck's
    // (docs/design/trip-trailers.md).
    trailersFollowTruck: boolean("trailers_follow_truck").notNull().default(false),
    // The trip this one follows in the truck's run: where its deadhead
    // starts, and the trip whose delivery dispatches this one.
    previousTripId: uuid("previous_trip_id").references((): AnyPgColumn => trip.id),
    // What pay and reports count. Entered by a person, or filled in from the
    // truck route and kept in step with the stops until the trip is closed
    // (fillTripMiles, docs/design/computed-miles.md).
    loadedMiles: numeric("loaded_miles", { precision: 8, scale: 1 }),
    deadheadMiles: numeric("deadhead_miles", { precision: 8, scale: 1 }),
    // Whose number each is (milesSourceOf). entered with no miles: left empty
    // for a person, on a trip delivered before migration 0089.
    loadedMilesSource: text("loaded_miles_source", { enum: MILES_SOURCES }),
    deadheadMilesSource: text("deadhead_miles_source", { enum: MILES_SOURCES }),
    // For the driver.
    notes: text("notes"),
    // For the office only.
    internalNotes: text("internal_notes"),
    // The trip's own pay rates; one not set falls back to the driver's, then
    // the driver's terminal's.
    ...payRateColumns(),
    // Since when it has been under way with this truck and these drivers. Kept
    // by the trigger trip_crew_since (migration 0086), never written here: set
    // whenever one of them changes, and when the trip becomes under way
    // (dispatched, reinstated, a delivery undone). A driver is shown no position
    // of the truck from before it.
    crewSince: timestamp("crew_since", { withTimezone: true }).notNull().defaultNow(),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
    dispatchedBy: uuid("dispatched_by").references(() => principal.id),
    // The departure that put the freight aboard, and the last departure.
    startedAt: timestamp("started_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    completedBy: uuid("completed_by").references(() => principal.id),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelledBy: uuid("cancelled_by").references(() => principal.id),
    cancelReason: text("cancel_reason", { enum: CANCEL_REASONS }),
    cancelNote: text("cancel_note"),
    status: text("status", { enum: TRIP_STATUSES })
      .notNull()
      .generatedAlwaysAs(
        (): SQL =>
          sql`case when cancelled_at is not null then 'cancelled' when completed_at is not null then 'completed' when delivered_at is not null then 'delivered' when started_at is not null then 'in_transit' when dispatched_at is not null then 'dispatched' when truck_id is not null and driver_id is not null then 'assigned' else 'planned' end`,
      ),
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
    ...payRateChecks("trip", table),
    uniqueIndex("trip_number_unique").on(TENANT_COLUMN, sql`lower(${table.tripNumber})`),
    index("trip_status_idx").on(table.status),
    index("trip_truck_idx").on(table.truckId),
    index("trip_driver_idx").on(table.driverId),
    index("trip_co_driver_idx").on(table.coDriverId),
    index("trip_previous_idx").on(table.previousTripId),
    check(
      "trip_co_driver",
      sql`${table.coDriverId} is null or (${table.driverId} is not null and ${table.coDriverId} <> ${table.driverId})`,
    ),
    check("trip_trailers_follow", sql`not ${table.trailersFollowTruck} or ${table.truckId} is not null`),
    check(
      "trip_not_own_previous",
      sql`${table.previousTripId} is null or ${table.previousTripId} <> ${table.id}`,
    ),
    ...milesSourceChecks("trip_loaded_miles", table.loadedMiles, table.loadedMilesSource),
    ...milesSourceChecks("trip_deadhead_miles", table.deadheadMiles, table.deadheadMilesSource),
    check("trip_loaded_miles_range", sql`${table.loadedMiles} >= 0`),
    check("trip_deadhead_miles_range", sql`${table.deadheadMiles} >= 0`),
    check("trip_free_dwell_range", sql`${table.freeDwellMinutes} between 0 and 10080`),
    check("trip_late_grace_range", sql`${table.lateGraceMinutes} between 0 and 1440`),
    check(
      "trip_dispatch_whole",
      sql`(${table.dispatchedAt} is null) = (${table.dispatchedBy} is null)
        and (${table.dispatchedAt} is not null or ${table.startedAt} is null)
        and (${table.startedAt} is not null or ${table.deliveredAt} is null)
        and (${table.deliveredAt} is not null or ${table.completedAt} is null)`,
    ),
    check("trip_completion_whole", sql`(${table.completedAt} is null) = (${table.completedBy} is null)`),
    check(
      "trip_cancellation_whole",
      sql`(${table.cancelledAt} is null) = (${table.cancelledBy} is null)
        and (${table.cancelledAt} is null) = (${table.cancelReason} is null)
        and (${table.cancelledAt} is not null or ${table.cancelNote} is null)`,
    ),
    check("trip_cancel_reason_known", sql`${table.cancelReason} in (${listOf(CANCEL_REASONS)})`),
    check("trip_cancel_other_note", sql`${table.cancelReason} <> 'other' or ${table.cancelNote} is not null`),
    // Freight aboard is never cancelled (it is delivered somewhere, or the
    // stops are changed), and a TONU is a truck that was dispatched.
    check("trip_cancel_before_start", sql`${table.cancelledAt} is null or ${table.startedAt} is null`),
    check("trip_tonu_dispatched", sql`${table.cancelReason} <> 'tonu' or ${table.dispatchedAt} is not null`),
  ],
);

// The trailers a trip pulls, front to back.
// Each driver's pay rates as they resolved (driver, else terminal) when the
// trip was dispatched, so a later change to a driver's or terminal's rates
// never reprices a trip already sent. The trip's own rates still override
// them. Taken at dispatch (and for a driver added to a dispatched trip),
// dropped at undispatch.
export const tripPaySnapshot = pgTable(
  "trip_pay_snapshot",
  {
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trip.id, { onDelete: "cascade" }),
    driverId: uuid("driver_id")
      .notNull()
      .references(() => driver.id),
    ...payRateColumns(),
    // Where each rate came from, field by field: the driver kind, terminal, or null.
    sources: jsonb("sources").$type<Record<string, string | null>>().notNull(),
    // Where the driver's per diem came from then (PER_DIEM_FUNDINGS), or none;
    // null: from before this was kept. With lower_rate, the percent of these
    // rates the trip pays.
    perDiemFunding: text("per_diem_funding"),
    wagePercent: numeric("wage_percent", { precision: 7, scale: 4 }),
    takenAt: timestamp("taken_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    ...payRateChecks("trip_pay_snapshot", table),
    check(
      "trip_pay_snapshot_per_diem",
      sql`${table.perDiemFunding} in ('none', 'on_top', 'lower_rate', 'from_total')
        and (${table.wagePercent} is not null) = (${table.perDiemFunding} is not null and ${table.perDiemFunding} = 'lower_rate')`,
    ),
    primaryKey({ columns: [table.tripId, table.driverId] }),
    index("trip_pay_snapshot_driver_idx").on(table.driverId),
  ],
);

// Hours a driver is paid for on a trip under hourly pay (settlements, ST4),
// entered by the office where the trip's own times (first arrival to last
// departure) would be wrong: a lunch break, a trip over two days. A row for a
// driver no longer on the trip is ignored.
export const tripPaidHours = pgTable(
  "trip_paid_hours",
  {
    tenantId: tenantId(),
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trip.id, { onDelete: "cascade" }),
    driverId: uuid("driver_id")
      .notNull()
      .references(() => driver.id),
    hours: numeric("hours", { precision: 6, scale: 2 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tripId, table.driverId] }),
    check("trip_paid_hours_range", sql`${table.hours} >= 0 and ${table.hours} <= 744`),
  ],
);

// A driver's own rates on one trip (docs/design/pay-corrections.md, PC4), over
// the trip's: what one of a team is paid when it is not what the other is. A
// row with every rate empty is not kept, and a driver taken off the trip
// takes theirs along.
export const tripDriverRates = pgTable(
  "trip_driver_rates",
  {
    tenantId: tenantId(),
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trip.id, { onDelete: "cascade" }),
    driverId: uuid("driver_id")
      .notNull()
      .references(() => driver.id),
    ...payRateColumns(),
  },
  (table) => [
    ...payRateChecks("trip_driver_rates", table),
    check("trip_driver_rates_free_dwell_range", sql`${table.freeDwellMinutes} between 0 and 10080`),
    check("trip_driver_rates_late_grace_range", sql`${table.lateGraceMinutes} between 0 and 1440`),
    primaryKey({ columns: [table.tripId, table.driverId] }),
    index("trip_driver_rates_driver_idx").on(table.driverId),
  ],
);

export const tripTrailer = pgTable(
  "trip_trailer",
  {
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trip.id, { onDelete: "cascade" }),
    trailerId: uuid("trailer_id")
      .notNull()
      .references(() => trailer.id),
    // 0 is the lead trailer.
    position: integer("position").notNull(),
  },
  (table) => [
    uniqueIndex("trip_trailer_position").on(table.tripId, table.position),
    uniqueIndex("trip_trailer_once").on(table.tripId, table.trailerId),
    index("trip_trailer_trailer_idx").on(table.trailerId),
    check("trip_trailer_position_range", sql`${table.position} between 0 and 2`),
  ],
);

// A stop on a trip. Either one of a load's planned stops (load_stop_id: the
// facility, appointment and pickup or delivery type are the load stop's) or a
// stop of the trip's own (kind, facility, time zone and an optional planned
// time here). What happened there is here in both cases. A stop keeps its id
// through every edit (issue #20).
export const tripStop = pgTable(
  "trip_stop",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trip.id, { onDelete: "cascade" }),
    // 1 is the first stop.
    position: integer("position").notNull(),
    loadStopId: uuid("load_stop_id").references(() => loadStop.id),
    kind: text("kind", { enum: TRIP_STOP_KINDS }),
    facilityId: uuid("facility_id").references(() => facility.id),
    timezone: text("timezone"),
    appointmentStart: timestamp("appointment_start", { withTimezone: true }),
    appointmentEnd: timestamp("appointment_end", { withTimezone: true }),
    // Shown to the driver in place of the facility's name (issue #20).
    label: text("label"),
    notes: text("notes"),
    eta: timestamp("eta", { withTimezone: true }),
    actualArrival: timestamp("actual_arrival", { withTimezone: true }),
    actualDeparture: timestamp("actual_departure", { withTimezone: true }),
    // Passed by on purpose: it does not hold up the stops after it.
    skippedAt: timestamp("skipped_at", { withTimezone: true }),
    // Who set each actual time: a person (manual) or the facility's geofence.
    // Set exactly when the time is.
    arrivalSource: text("arrival_source", { enum: ACTUAL_SOURCES }),
    departureSource: text("departure_source", { enum: ACTUAL_SOURCES }),
    // Set when a person clears an actual time: the geofence then leaves this
    // stop alone until someone turns it back on.
    geofencePaused: boolean("geofence_paused").notNull().default(false),
    // When a running-late notification was raised for this stop (R25). Cleared
    // when the ETA falls back under the threshold or the appointment changes,
    // so the stop can notify again.
    lateNotifiedAt: timestamp("late_notified_at", { withTimezone: true }),
    // Back under the threshold since then: late again may be said again.
    lateRecovered: boolean("late_recovered").notNull().default(false),
    // The last notice said the facility would be closed by the ETA.
    lateClosed: boolean("late_closed").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("trip_stop_position").on(table.tripId, table.position),
    index("trip_stop_load_stop_idx").on(table.loadStopId),
    index("trip_stop_facility_idx").on(table.facilityId),
    // For the lists' time window (src/trips/search.ts, src/loads/search.ts).
    ...[
      table.actualArrival,
      table.actualDeparture,
      table.eta,
      table.appointmentStart,
      table.appointmentEnd,
    ].map((time) => index(`trip_stop_${time.name}_idx`).on(time).where(sql`${time} is not null`)),
    check("trip_stop_position_range", sql`${table.position} >= 1`),
    check("trip_stop_kind_known", sql`${table.kind} in (${listOf(TRIP_STOP_KINDS)})`),
    check(
      "trip_stop_own_or_load",
      sql`(${table.loadStopId} is null) = (${table.kind} is not null)
        and (${table.loadStopId} is null) = (${table.facilityId} is not null)
        and (${table.facilityId} is null) = (${table.timezone} is null)
        and (${table.loadStopId} is null or ${table.appointmentStart} is null)`,
    ),
    check(
      "trip_stop_window",
      sql`(${table.appointmentEnd} is null or (${table.appointmentStart} is not null and ${table.appointmentEnd} >= ${table.appointmentStart}))`,
    ),
    check(
      "trip_stop_actuals",
      sql`(${table.actualDeparture} is null or (${table.actualArrival} is not null and ${table.actualDeparture} >= ${table.actualArrival}))
        and (${table.skippedAt} is null or ${table.actualArrival} is null)`,
    ),
    check(
      "trip_stop_actual_sources",
      sql`(${table.actualArrival} is null) = (${table.arrivalSource} is null)
        and (${table.actualDeparture} is null) = (${table.departureSource} is null)
        and coalesce(${table.arrivalSource} in ('manual', 'geofence'), true)
        and coalesce(${table.departureSource} in ('manual', 'geofence'), true)`,
    ),
  ],
);

// The last number given out for each year, for trips created without one.
export const tripNumberCounter = pgTable(
  "trip_number_counter",
  {
    tenantId: tenantId(),
    year: integer("year").notNull(),
    last: integer("last").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.year] })],
);
