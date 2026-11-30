import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { user } from "./auth.js";

export const deviceSessions = pgTable(
  "device_sessions",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    deviceName: text("device_name").notNull(),
    platform: text("platform").notNull(),
    secretHash: text("secret_hash").notNull(),
    pinHash: text("pin_hash"),
    pinFailures: integer("pin_failures").notNull().default(0),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    passkeyId: text("passkey_id"),
    // Copied onto each session this device unlocks. NULL is not narrowed.
    scopes: text("scopes").array(),
    lastUnlockAt: timestamp("last_unlock_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    // The device session that minted this one. No foreign key: devices are revoked, not deleted.
    mintedByDeviceSessionId: uuid("minted_by_device_session_id"),
  },
  (table) => [
    index("device_sessions_mintedByDeviceSessionId_idx").on(table.mintedByDeviceSessionId),
    check(
      "device_sessions_scopes_not_empty",
      sql`${table.scopes} IS NULL OR cardinality(${table.scopes}) > 0`,
    ),
  ],
);
