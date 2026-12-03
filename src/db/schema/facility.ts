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

// A place a load is picked up or delivered: a shipper, a consignee, a yard.
// Stops will reference it (R21, R22), and a facility a stop references cannot
// be deleted; until then any facility can be. Coordinates are set by hand for
// now: there is no geocoder yet. src/facilities/store.ts is the code that
// writes it.
export const facility = pgTable(
  "facility",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    name: text("name").notNull(),
    address: text("address").notNull(),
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
    check("facility_coordinates_paired", sql`(${table.lat} is null) = (${table.lng} is null)`),
    check("facility_lat_range", sql`${table.lat} between -90 and 90`),
    check("facility_lng_range", sql`${table.lng} between -180 and 180`),
    check("facility_contacts_array", sql`jsonb_typeof(${table.contacts}) = 'array'`),
  ],
);
