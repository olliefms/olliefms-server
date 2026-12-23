import { relations, sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { principal } from "./principal.js";
import { TENANT_COLUMN, tenantId } from "./tenant.js";

export const user = pgTable(
  "user",
  {
    // A user cannot be committed without a principal of the same id. Migration
    // 0018 makes this key DEFERRABLE INITIALLY DEFERRED, which drizzle cannot
    // express: a change to it has to keep that in the SQL.
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7())
      .references(() => principal.id),
    name: text("name").notNull(),
    email: text("email").notNull(),
    emailVerified: boolean("email_verified").default(false).notNull(),
    image: text("image"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    username: text("username"),
    displayUsername: text("display_username"),
    roles: text("roles").array().default([]).notNull(),
    extraScopes: text("extra_scopes").array().default([]),
    status: text("status").default("active").notNull(),
  },
  // Unique within a tenant (migration 0046). tenant_id is in the table but not
  // declared here (src/db/schema/tenant.ts). Nor is set_up_at (migration 0095):
  // when the account first had a password or a passkey, set by triggers on
  // account and passkey and never cleared. Only src/idp/ownerInvitation.ts reads
  // it, so the account store never selects it.
  (table) => [
    uniqueIndex("user_email_unique").on(TENANT_COLUMN, table.email),
    uniqueIndex("user_username_unique").on(TENANT_COLUMN, table.username),
  ],
);

export const session = pgTable(
  "session",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .$onUpdate(() => new Date())
      .notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Which better-auth instance made the session. Only the authorization
    // server makes sessions (its sign-in at /idp), so the only value is "idp".
    // No default: a session written without one (the account store, any other
    // instance) is refused by the database. Migration 0029 removed the legacy
    // /v1/auth sessions.
    kind: text("kind").notNull(),
  },
  (table) => [
    index("session_userId_idx").on(table.userId),
    check("session_kind_idp", sql`${table.kind} = 'idp'`),
  ],
);

export const account = pgTable(
  "account",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index("account_userId_idx").on(table.userId)],
);

export const verification = pgTable(
  "verification",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)],
);

export const passkey = pgTable(
  "passkey",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    name: text("name"),
    publicKey: text("public_key").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    credentialID: text("credential_id").notNull(),
    counter: integer("counter").notNull(),
    deviceType: text("device_type").notNull(),
    backedUp: boolean("backed_up").notNull(),
    transports: text("transports"),
    createdAt: timestamp("created_at", { withTimezone: true }),
    aaguid: text("aaguid"),
  },
  (table) => [
    index("passkey_userId_idx").on(table.userId),
    // One credential, one row: migration 0025 removed later duplicates first.
    uniqueIndex("passkey_credentialID_idx").on(table.credentialID),
  ],
);

// One row per submitted username or per submitted email.
// chargeFailure inserts or updates a row. undoCharge updates or deletes it.
// resetFailures deletes it. pruneExpiredFailures deletes rows past the horizon.
export const authFailure = pgTable(
  "auth_failure",
  {
    tenantId: tenantId(),
    key: text("key").notNull(),
    failures: integer("failures").notNull(),
    nextAllowedAt: timestamp("next_allowed_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.key] }),
    index("auth_failure_next_allowed_at_key_idx").on(table.nextAllowedAt, table.key),
  ],
);

// A network on which an identifier completed a password sign-in, keyed like
// the failure rows (`name:<username> net:<network>`): attempts from it skip the
// identifier's pace for 90 days (src/idp/LIMITER.md). Written on a password
// success, pruned by age, deleted with the user's credentials
// (revokeUserCredentials); `user unlock` keeps it.
export const authKnownNetwork = pgTable(
  "auth_known_network",
  {
    tenantId: tenantId(),
    key: text("key").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    lastSignInAt: timestamp("last_sign_in_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.key] }),
    index("auth_known_network_user_id_idx").on(table.userId),
    index("auth_known_network_last_sign_in_at_key_idx").on(table.lastSignInAt, table.key),
  ],
);

// A one-time link (src/idp/links.ts): a password reset or a passkey enrolment
// for one user, at most one of each purpose. Only the token's SHA-256 is
// stored. Deleted when it is redeemed, replaced by a newer link of its
// purpose, or by the user's sign-out everywhere (revokeUserCredentials), and
// with the user. created_by_principal_id is the admin API's caller (null for
// the CLI); not a foreign key, the record stands on its own.
export const accountLink = pgTable(
  "account_link",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    purpose: text("purpose", { enum: ["password-reset", "passkey-enrol"] }).notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    createdByPrincipalId: uuid("created_by_principal_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("account_link_user_purpose_idx").on(table.userId, table.purpose),
    index("account_link_expires_at_idx").on(table.expiresAt),
    check("account_link_purpose", sql`${table.purpose} IN ('password-reset', 'passkey-enrol')`),
  ],
);

export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
  passkeys: many(passkey),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, {
    fields: [session.userId],
    references: [user.id],
  }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, {
    fields: [account.userId],
    references: [user.id],
  }),
}));

export const passkeyRelations = relations(passkey, ({ one }) => ({
  user: one(user, {
    fields: [passkey.userId],
    references: [user.id],
  }),
}));
