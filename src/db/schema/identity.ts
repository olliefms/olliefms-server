import { integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { user } from "./auth.js";

export const deviceSessions = pgTable("device_sessions", {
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
  roles: text("roles").array(),
  lastUnlockAt: timestamp("last_unlock_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
