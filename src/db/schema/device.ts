import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { truck } from "./asset.js";
import { principal } from "./principal.js";

// A truck-bound device. Its id is its principal's id (kind and issuer device,
// subject the id), created in the same transaction. Rows are never deleted: a
// device is revoked. src/core/auth/devices.ts is the code that reads and writes it.
export const device = pgTable(
  "device",
  {
    id: uuid("id")
      .primaryKey()
      .references(() => principal.id),
    // The truck the device belongs to. Enrolment needs an active truck, and a
    // truck with an unrevoked device cannot be archived (src/assets/store.ts).
    truckId: uuid("truck_id")
      .notNull()
      .references(() => truck.id),
    name: text("name").notNull(),
    // SHA-256 of the device secret, hex. The secret itself is never stored.
    secretHash: text("secret_hash").notNull(),
    // The concrete scopes stored at enrolment. Never re-derived.
    scopes: text("scopes").array().notNull(),
    // The principal that enrolled it.
    enrolledBy: uuid("enrolled_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    secretRotatedAt: timestamp("secret_rotated_at", { withTimezone: true }),
    lastUnlockAt: timestamp("last_unlock_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [
    index("device_truck_id_idx").on(table.truckId),
    check("device_scopes_not_empty", sql`cardinality(${table.scopes}) > 0`),
  ],
);

// One olldv_ bearer that an unlock issued. Only its SHA-256 is stored. Deleted
// on revoke, rotation and principal disable, and pruned once expired.
export const deviceCredential = pgTable(
  "device_credential",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    deviceId: uuid("device_id")
      .notNull()
      .references(() => device.id),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("device_credential_device_id_idx").on(table.deviceId)],
);
