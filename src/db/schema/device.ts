import { sql } from "drizzle-orm";
import { check, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { truck } from "./asset.js";
import { principal } from "./principal.js";
import { TENANT_COLUMN } from "./tenant.js";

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
    // The principal that enrolled it.
    enrolledBy: uuid("enrolled_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    secretRotatedAt: timestamp("secret_rotated_at", { withTimezone: true }),
    lastUnlockAt: timestamp("last_unlock_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [index("device_truck_id_idx").on(table.truckId)],
);

// What a truck chose for its tablets where it differs from the company's
// default (tenant_setting truckTablets, src/core/auth/deviceScopes.ts): the
// settings it sets itself. No row: the company's for all.
export const truckTablet = pgTable(
  "truck_tablet",
  {
    truckId: uuid("truck_id")
      .primaryKey()
      .references(() => truck.id, { onDelete: "cascade" }),
    settings: jsonb("settings").$type<Record<string, unknown>>().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check("truck_tablet_settings_object", sql`jsonb_typeof(${table.settings}) = 'object'`)],
);

// A one-time code that pairs a tablet to a truck (src/core/auth/pairing.ts).
// Its state is derived: used, cancelled, expired, else waiting. Only a
// waiting code has its hash.
export const devicePairing = pgTable(
  "device_pairing",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    truckId: uuid("truck_id")
      .notNull()
      .references(() => truck.id, { onDelete: "cascade" }),
    // The name the new device gets, or the existing one has.
    name: text("name").notNull(),
    // The device the code is for, or once used, the one it made.
    deviceId: uuid("device_id").references(() => device.id),
    // SHA-256 of the code, hex. Null once used or cancelled.
    codeHash: text("code_hash"),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("device_pairing_code").on(TENANT_COLUMN, table.codeHash),
    // One code waits per truck.
    uniqueIndex("device_pairing_waiting")
      .on(TENANT_COLUMN, table.truckId)
      .where(sql`${table.codeHash} is not null`),
    index("device_pairing_device_idx").on(table.deviceId),
    check(
      "device_pairing_done",
      sql`(${table.codeHash} is null) = (${table.usedAt} is not null or ${table.cancelledAt} is not null)`,
    ),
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
