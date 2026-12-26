import { sql } from "drizzle-orm";
import { index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { payPlan } from "./payPlan.js";
import { principal } from "./principal.js";
import { TENANT_COLUMN } from "./tenant.js";

// A group of drivers, trucks and trailers that run together: over the road,
// regional, one customer's dedicated trucks. Optional, and apart from the
// terminal, which says where they are based (docs/design/fleets.md). Each is
// in at most one. Elsewhere in this code "the fleet" is the whole company.
// Never deleted: a fleet no longer used is archived. src/fleets/store.ts is
// the code that writes it.
export const fleet = pgTable(
  "fleet",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    name: text("name").notNull(),
    notes: text("notes"),
    // How its drivers are paid, unless a driver has a plan of their own; null:
    // the company plan.
    payPlanId: uuid("pay_plan_id").references(() => payPlan.id),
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
    uniqueIndex("fleet_name_unique").on(TENANT_COLUMN, sql`lower(${table.name})`),
    index("fleet_pay_plan_idx").on(table.payPlanId),
  ],
);
