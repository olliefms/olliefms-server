import { sql } from "drizzle-orm";
import { check, doublePrecision, index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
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
};

// A place: a shipper, a consignee, a yard, a terminal's site. Terminals
// reference it, and stops will (R21, R22); a facility anything references
// cannot be deleted. Coordinates are set by hand for now: there is no geocoder
// yet. src/facilities/store.ts is the code that writes it.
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
    // An IANA time zone name, checked by the route.
    timezone: text("timezone"),
    notes: text("notes"),
    // Lowercase, trimmed and distinct, in the order given.
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    contacts: jsonb("contacts").$type<FacilityContact[]>().notNull().default([]),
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
    check("facility_contacts_array", sql`jsonb_typeof(${table.contacts}) = 'array'`),
  ],
);
