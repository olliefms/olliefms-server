import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  doublePrecision,
  index,
  numeric,
  pgTable,
  real,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { DRIVER_KIND } from "../../fleet/kinds.js";
import { truck } from "./asset.js";
import { driver } from "./driver.js";
import { principal } from "./principal.js";
import { TENANT_COLUMN } from "./tenant.js";

// Who sent a position: a truck device about its truck, a driver's own app about
// the driver (and the truck they sat in then), or a telematics integration
// (a service account with positions:write) about a truck or a driver.
export const POSITION_SOURCES = ["device", DRIVER_KIND, "integration"] as const;
export type PositionSource = (typeof POSITION_SOURCES)[number];

// Where a truck or a driver was at a moment. Positions are kept here and never
// in the event journal (issue #19): they arrive far more often than anything
// else, and nothing waits on them. Rows are never changed; the
// positions.prune job deletes those older than POSITION_RETENTION_DAYS.
// src/positions/store.ts is the code that writes it.
export const position = pgTable(
  "position",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    // At least one of the two. A driver's own report names the truck they were
    // seated in at recorded_at, if any.
    truckId: uuid("truck_id").references(() => truck.id),
    driverId: uuid("driver_id").references(() => driver.id),
    // When the point was taken (the device's clock); received_at is when it reached us.
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    lat: doublePrecision("lat").notNull(),
    lng: doublePrecision("lng").notNull(),
    // Optional readings, as the sender gave them.
    accuracyMeters: real("accuracy_meters"),
    headingDegrees: real("heading_degrees"),
    speedMph: real("speed_mph"),
    odometerMiles: numeric("odometer_miles", { precision: 10, scale: 1 }),
    source: text("source", { enum: POSITION_SOURCES }).notNull(),
    // The principal that sent it.
    reportedBy: uuid("reported_by")
      .notNull()
      .references(() => principal.id),
  },
  (table) => [
    // A sender repeating a point (a retried batch) adds nothing. An integration
    // may report many trucks for the same moment.
    unique("position_once")
      .on(table.reportedBy, table.recordedAt, table.truckId, table.driverId)
      .nullsNotDistinct(),
    // One company's export, on a server with many (src/export/records.ts).
    index("position_tenant_idx").on(TENANT_COLUMN, table.id),
    index("position_truck_idx").on(table.truckId, table.recordedAt),
    // For a truck's latest odometer reading, among many points that carry none.
    index("position_odometer_idx")
      .on(table.truckId, table.recordedAt)
      .where(sql`${table.odometerMiles} is not null`),
    index("position_driver_idx").on(table.driverId, table.recordedAt),
    // For pruning by age.
    index("position_recorded_idx").on(table.recordedAt),
    // For pruning points with no truck, which IFTA never keeps.
    index("position_untrucked_idx").on(table.recordedAt).where(sql`${table.truckId} is null`),
    // For the ifta.distance job's hourly cursor over arrivals.
    index("position_received_idx").on(table.receivedAt),
    // For a sender's hourly limit.
    index("position_sender_idx").on(table.reportedBy, table.receivedAt),
    check("position_subject", sql`${table.truckId} is not null or ${table.driverId} is not null`),
    check("position_lat_range", sql`${table.lat} between -90 and 90`),
    check("position_lng_range", sql`${table.lng} between -180 and 180`),
    check("position_not_null_island", sql`not (${table.lat} = 0 and ${table.lng} = 0)`),
    check("position_accuracy_range", sql`${table.accuracyMeters} >= 0`),
    check("position_heading_range", sql`${table.headingDegrees} >= 0 and ${table.headingDegrees} < 360`),
    check("position_speed_range", sql`${table.speedMph} between 0 and 200`),
    check("position_odometer_range", sql`${table.odometerMiles} >= 0`),
    check(
      "position_source_known",
      sql`${table.source} in (${sql.raw(POSITION_SOURCES.map((v) => `'${v}'`).join(", "))})`,
    ),
  ],
);
