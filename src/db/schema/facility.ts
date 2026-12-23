import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { principal } from "./principal.js";

// Someone to talk to at a facility. Every field is optional, but the route
// refuses a contact with none set.
export type FacilityContact = {
  name?: string;
  role?: string;
  phone?: string;
  email?: string;
  notes?: string;
  // true: whoever reads a trip's stops there sees the name, role and phone.
  forDrivers?: boolean;
};

export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

// Local times, HH:MM; closes may be 24:00, and one at or before opens is the
// next day's. for: only pickups (shipping) or only deliveries (receiving);
// both when absent.
export type FacilityWindow = { opens: string; closes: string; for?: "pickup" | "delivery" };
// When a facility is open, in its own time zone (src/facilities/hours.ts). An
// exception's windows replace those that open on its date; none: closed.
export type FacilityHours = {
  weekly: Array<FacilityWindow & { days: Weekday[] }>;
  exceptions: Array<{ date: string; windows: FacilityWindow[]; note?: string }>;
};

export type LatLng = { lat: number; lng: number };

// Where a facility's time zone came from. manual: set by hand, kept whatever
// the coordinates do. coordinates: looked up from lat and lng, and looked up
// again when they change. state: provisional, the one zone of the address's
// state, until coordinates give one (review D7).
export const TIMEZONE_SOURCES = ["manual", "coordinates", "state"] as const;
export type TimezoneSource = (typeof TIMEZONE_SOURCES)[number];

export const GEOCODE_STATUSES = ["pending", "geocoded", "manual", "not_found", "failed"] as const;
export type GeocodeStatus = (typeof GEOCODE_STATUSES)[number];

// A place: a shipper, a consignee, a yard, a terminal's site. Terminals
// reference it, and so do load stops (and, from R22, trip stops); a facility anything references
// cannot be deleted. Coordinates come from the geocoder (src/facilities/geocode.ts)
// or are set by hand. src/facilities/store.ts is the code that writes it.
export const facility = pgTable(
  "facility",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    name: text("name").notNull(),
    // The address in parts. state is a state or province code; country is
    // ISO 3166-1 alpha-2.
    addressLine1: text("address_line1").notNull(),
    addressLine2: text("address_line2"),
    city: text("city").notNull(),
    state: text("state").notNull(),
    postalCode: text("postal_code"),
    country: text("country").notNull().default("US"),
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    // Where the coordinates came from. pending: none yet, a geocode job is
    // queued; geocoded: the geocoder found them; manual: set by hand;
    // not_found: no geocoder matched the address; failed: the geocoders could
    // not be reached, and the job gave up. Coordinates are set exactly when it
    // is geocoded or manual.
    geocodeStatus: text("geocode_status", { enum: GEOCODE_STATUSES }).notNull().default("pending"),
    // Geocoded only: which geocoder, the address as it matched it, and when.
    geocodeSource: text("geocode_source", { enum: ["census", "nominatim"] }),
    geocodedAddress: text("geocoded_address"),
    geocodedAt: timestamp("geocoded_at", { withTimezone: true }),
    // An IANA time zone name, checked by the route.
    timezone: text("timezone"),
    // One of TIMEZONE_SOURCES; set exactly when timezone is.
    timezoneSource: text("timezone_source", { enum: TIMEZONE_SOURCES }),
    // The geofence around the coordinates for automatic arrival and departure,
    // in metres; null: the instance default (GEOFENCE_RADIUS_METERS).
    geofenceRadiusMeters: integer("geofence_radius_meters"),
    // The geofence drawn as a polygon (src/facilities/polygon.ts), used in place
    // of the circle when set; its first point is not repeated at the end.
    geofencePolygon: jsonb("geofence_polygon").$type<LatLng[]>(),
    // Null: not known.
    hours: jsonb("hours").$type<FacilityHours>(),
    // true: trucks are taken by appointment only; false: without one too;
    // null: not known.
    appointmentRequired: boolean("appointment_required"),
    // For the office.
    notes: text("notes"),
    // For whoever drives there, shown on their trip's stop: gate, dock, check-in.
    driverInstructions: text("driver_instructions"),
    // Lowercase, trimmed and distinct, in the order given.
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    contacts: jsonb("contacts").$type<FacilityContact[]>().notNull().default([]),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    // When its address last changed (line 2 aside): tips from before are of the
    // old place.
    movedAt: timestamp("moved_at", { withTimezone: true }),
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
    index("facility_tags_idx").using("gin", table.tags),
    // For the list's q, a case-insensitive substring match (pg_trgm, created
    // by migration 0031).
    index("facility_name_trgm_idx").using("gin", table.name.op("gin_trgm_ops")),
    index("facility_address_line1_trgm_idx").using("gin", table.addressLine1.op("gin_trgm_ops")),
    index("facility_city_trgm_idx").using("gin", table.city.op("gin_trgm_ops")),
    index("facility_state_idx").on(table.country, table.state),
    check("facility_country_code", sql`${table.country} ~ '^[A-Z]{2}$'`),
    check("facility_coordinates_paired", sql`(${table.lat} is null) = (${table.lng} is null)`),
    check("facility_lat_range", sql`${table.lat} between -90 and 90`),
    check("facility_lng_range", sql`${table.lng} between -180 and 180`),
    check(
      "facility_geocode_status",
      sql`${table.geocodeStatus} in (${sql.raw(GEOCODE_STATUSES.map((v) => `'${v}'`).join(", "))})`,
    ),
    check(
      "facility_geocode_coordinates",
      sql`(${table.lat} is not null) = (${table.geocodeStatus} in ('geocoded', 'manual'))`,
    ),
    check(
      "facility_geocode_result",
      sql`(${table.geocodeStatus} = 'geocoded') = (${table.geocodeSource} is not null and ${table.geocodedAt} is not null)`,
    ),
    check(
      "facility_timezone_source",
      sql`(${table.timezone} is null) = (${table.timezoneSource} is null) and coalesce(${table.timezoneSource} in ('manual', 'coordinates', 'state'), true)`,
    ),
    check("facility_geofence_radius_range", sql`${table.geofenceRadiusMeters} between 50 and 5000`),
    check(
      "facility_geofence_polygon_points",
      sql`case when jsonb_typeof(${table.geofencePolygon}) = 'array' then jsonb_array_length(${table.geofencePolygon}) between 3 and 100 else ${table.geofencePolygon} is null end`,
    ),
    check("facility_hours_object", sql`jsonb_typeof(${table.hours}) = 'object'`),
    check("facility_contacts_array", sql`jsonb_typeof(${table.contacts}) = 'array'`),
  ],
);
