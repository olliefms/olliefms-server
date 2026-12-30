import { sql } from "drizzle-orm";
import { boolean, check, date, index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { truck } from "./asset.js";
import { customer } from "./customer.js";
import { principal } from "./principal.js";
import { tenantId } from "./tenant.js";

// A lease of the company's trucks to a carrier whose authority they run under
// (docs/design/leases.md). The carrier is a customer: its loads, invoices and
// statements are entered that way. Never deleted: one entered by mistake is
// archived. src/leases/store.ts writes both tables.
export const carrierLease = pgTable(
  "carrier_lease",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    carrierId: uuid("carrier_id")
      .notNull()
      .references(() => customer.id),
    // The carrier's number for it, such as a Landstar BCO number.
    number: text("number"),
    startsOn: date("starts_on", { mode: "string" }).notNull(),
    // The last day. Null: until one of them ends it.
    endsOn: date("ends_on", { mode: "string" }),
    // Whether the crew's permit book shows the agreement itself, which says
    // what the carrier pays, and not only a statement of lease.
    agreementInCab: boolean("agreement_in_cab").notNull().default(false),
    notes: text("notes"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("carrier_lease_carrier_idx").on(t.carrierId),
    check("carrier_lease_dates", sql`${t.endsOn} is null or ${t.startsOn} <= ${t.endsOn}`),
  ],
);

// A truck on a lease, from addedOn through the day before removedOn, and never
// outside the lease's own days.
export const carrierLeaseTruck = pgTable(
  "carrier_lease_truck",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    leaseId: uuid("lease_id")
      .notNull()
      .references(() => carrierLease.id, { onDelete: "cascade" }),
    truckId: uuid("truck_id")
      .notNull()
      .references(() => truck.id),
    addedOn: date("added_on", { mode: "string" }).notNull(),
    removedOn: date("removed_on", { mode: "string" }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("carrier_lease_truck_lease_idx").on(t.leaseId),
    index("carrier_lease_truck_truck_idx").on(t.truckId),
    check("carrier_lease_truck_days", sql`${t.removedOn} is null or ${t.removedOn} > ${t.addedOn}`),
  ],
);
