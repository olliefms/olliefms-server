import { sql } from "drizzle-orm";
import { check, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";

// What an administrator did, and what was refused: through the CLI, the admin
// API (os_user "(api)") and provisioning ("(server)"). Append-only: triggers
// reject UPDATE, DELETE and TRUNCATE. detail never holds a password, a hash, a
// token or an email address (src/cli/audit.ts, src/core/http/principals.ts).
export const adminAudit = pgTable(
  "admin_audit",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    command: text("command").notNull(),
    // The user id, or for a principal change the principal id. For one that was
    // not found, the typed reference if it is an id, else null. For a refused
    // create, the requested username.
    target: text("target"),
    osUser: text("os_user").notNull(),
    result: text("result", { enum: ["ok", "refused"] }).notNull(),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
    // The principal that made an API call. NULL for the CLI and the server. Not a
    // foreign key: the record stands on its own.
    actorPrincipalId: uuid("actor_principal_id"),
    // The OAuth client whose access token made the call: the program, where
    // actorPrincipalId is whom it acted for. NULL for a device, the CLI, the
    // server, and rows from before migration 0084.
    actorClientId: text("actor_client_id"),
  },
  (t) => [check("admin_audit_result", sql`${t.result} IN ('ok', 'refused')`)],
);
