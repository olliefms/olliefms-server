import { sql } from "drizzle-orm";
import { boolean, check, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { facility } from "./facility.js";
import { principal } from "./principal.js";

// A home base the fleet runs from. Drivers and assets will name one (R20), and
// its time zone sets their pay periods. Its location, when known, is a
// facility, so the yard has one address and a trip home stops at a facility
// like any other. Never deleted: a terminal no longer used is archived. At most one terminal is the default,
// and the default is never archived. src/terminals/store.ts is the code that
// writes it.
export const terminal = pgTable(
  "terminal",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    name: text("name").notNull(),
    facilityId: uuid("facility_id").references(() => facility.id),
    // An IANA time zone name, checked by the route. Pay periods follow it.
    timezone: text("timezone").notNull(),
    notes: text("notes"),
    isDefault: boolean("is_default").notNull().default(false),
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
    index("terminal_facility_idx").on(table.facilityId),
    uniqueIndex("terminal_name_unique").on(sql`lower(${table.name})`),
    uniqueIndex("terminal_one_default").on(table.isDefault).where(sql`${table.isDefault}`),
    check("terminal_default_not_archived", sql`not (${table.isDefault} and ${table.archivedAt} is not null)`),
  ],
);
