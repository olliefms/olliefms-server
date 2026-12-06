import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { principal } from "./principal.js";

// A bill-to party: the shipper, broker or agent a load is invoiced to. Loads
// name one. Never deleted: a customer no longer billed is archived, and an
// archived customer gets no new loads. src/customers/store.ts is the code that
// writes it.
export const customer = pgTable(
  "customer",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    name: text("name").notNull(),
    // Where invoices go, in parts like a facility's address, or none at all.
    // state is a state or province code; country is ISO 3166-1 alpha-2.
    billingLine1: text("billing_line1"),
    billingLine2: text("billing_line2"),
    billingCity: text("billing_city"),
    billingState: text("billing_state"),
    billingPostalCode: text("billing_postal_code"),
    billingCountry: text("billing_country"),
    // Where invoices are emailed, and who to call about them.
    billingEmail: text("billing_email"),
    phone: text("phone"),
    notes: text("notes"),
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
    uniqueIndex("customer_name_active").on(sql`lower(${table.name})`).where(sql`${table.archivedAt} is null`),
    index("customer_name_trgm_idx").using("gin", table.name.op("gin_trgm_ops")),
    check(
      "customer_billing_address_whole",
      sql`(${table.billingLine1} is null) = (${table.billingCity} is null)
        and (${table.billingLine1} is null) = (${table.billingState} is null)
        and (${table.billingLine1} is null) = (${table.billingCountry} is null)
        and (${table.billingLine1} is not null or (${table.billingLine2} is null and ${table.billingPostalCode} is null))`,
    ),
    check("customer_billing_country_code", sql`${table.billingCountry} ~ '^[A-Z]{2}$'`),
  ],
);
