import { sql } from "drizzle-orm";
import { check, date, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { DRIVER_KIND } from "../../fleet/kinds.js";
import { uuidv7 } from "../../ids.js";
import { payRateColumns } from "./payRates.js";
import { principal } from "./principal.js";
import { terminal } from "./terminal.js";

// A person who drives for the fleet. Linked to at most one principal (the
// driver's own account), which is what makes a :self scope reach this
// driver's records. What a driver is doing now (on a trip or not) is never
// stored here: trips say it (R22). The truck a driver is in is a seat
// (src/db/schema/asset.ts). Never deleted once it has history; otherwise
// drivers:delete may remove it. src/drivers/store.ts is the code that writes it.
export const driver = pgTable(
  DRIVER_KIND,
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    name: text("name").notNull(),
    principalId: uuid("principal_id").references(() => principal.id),
    // The home terminal: pay periods follow its time zone, and a pay rate the
    // driver does not override is the terminal's.
    terminalId: uuid("terminal_id").references(() => terminal.id),
    phone: text("phone"),
    email: text("email"),
    licenseNumber: text("license_number"),
    // A US state, Canadian province or Mexican state code, uppercase.
    licenseState: text("license_state"),
    licenseExpiresOn: date("license_expires_on"),
    notes: text("notes"),
    ...payRateColumns(),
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
    uniqueIndex("driver_principal_unique").on(table.principalId),
    index("driver_terminal_idx").on(table.terminalId),
    check("driver_free_dwell_range", sql`${table.freeDwellMinutes} between 0 and 10080`),
  ],
);
