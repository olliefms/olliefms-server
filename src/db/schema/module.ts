import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { principal } from "./principal.js";
import { tenantId } from "./tenant.js";

// The state of each module this instance has loaded (OLLIE_MODULES), written
// only by src/modules/state.ts. A row is created the first time a module is
// loaded and is never deleted: taking a module out of OLLIE_MODULES leaves its
// row, its schema (mod_<name>) and its data. Keyed by name until tenancy adds
// tenant_id (docs/adr/0002-modules-and-tenancy.md, phase 2).
export const moduleState = pgTable(
  "module_state",
  {
    tenantId: tenantId(),
    name: text("name").notNull(),
    // Loaded modules start disabled. A disabled module gets no events and its
    // jobs are held; its settings can still be changed.
    enabled: boolean("enabled").notNull().default(false),
    // Settings that are not secret, as the module's settings schema allows.
    settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
    // Secret settings: field name to ciphertext (src/modules/secrets.ts).
    secrets: jsonb("secrets").$type<Record<string, string>>().notNull().default({}),
    // What the connect flow returned, encrypted. Null when not connected.
    credentials: text("credentials"),
    connectionStatus: text("connection_status", { enum: ["not_connected", "connected", "error"] })
      .notNull()
      .default("not_connected"),
    // A label for the connected account at the outside system, from the module.
    connectionAccount: text("connection_account"),
    connectionError: text("connection_error"),
    connectedAt: timestamp("connected_at", { withTimezone: true }),
    // Event delivery: the id of the last journal event handled (or skipped as
    // not subscribed). Set to the newest event when the module is enabled, so
    // history is never replayed.
    eventCursor: bigint("event_cursor", { mode: "number" }),
    // Why delivery stopped, when its job gave up; cleared when it resumes.
    deliveryError: text("delivery_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.name] }),
    check("module_state_name", sql`${t.name} ~ '^[a-z][a-z0-9_]{0,31}$'`),
    check(
      "module_state_connection",
      sql`${t.connectionStatus} IN ('not_connected', 'connected', 'error') AND ((${t.connectionStatus} = 'not_connected') = (${t.credentials} IS NULL))`,
    ),
  ],
);

// One pending connect flow: the hash of the state handed to the outside
// system, single use, for ten minutes.
export const moduleConnectState = pgTable(
  "module_connect_state",
  {
    tenantId: tenantId(),
    stateHash: text("state_hash").primaryKey(),
    // With tenant_id, the module_state row.
    module: text("module").notNull(),
    principalId: uuid("principal_id")
      .notNull()
      .references(() => principal.id),
    // The OAuth client that started the flow, for the audit row at its end.
    clientId: text("client_id"),
    // Where to send the browser afterwards, checked when the flow started.
    returnTo: text("return_to"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.tenantId, t.module], foreignColumns: [moduleState.tenantId, moduleState.name] }),
    index("module_connect_state_expires_idx").on(t.expiresAt),
  ],
);
