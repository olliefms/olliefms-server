import { sql } from "drizzle-orm";
import { boolean, check, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { TENANT_COLUMN } from "./tenant.js";

// A label for audit and filtering. It grants nothing and refuses nothing.
export type PrincipalKind = "user" | "service" | "device";
export type PrincipalStatus = "active" | "disabled";

// Who may act, one row per (issuer, subject). Domain tables reference id. There
// is no roles column. Rows are never deleted. src/core/auth/directory.ts is the
// code that reads and writes it.
export const principal = pgTable(
  "principal",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    kind: text("kind").$type<PrincipalKind>().notNull(),
    // For a built-in account this is a stored sentinel, never shown. See BUILTIN_ISSUER.
    issuer: text("issuer").notNull(),
    subject: text("subject").notNull(),
    // The local kill switch, whoever the issuer is.
    status: text("status").$type<PrincipalStatus>().notNull().default("active"),
    displayName: text("display_name").notNull(),
    username: text("username"),
    name: text("name"),
    // Never a key and not unique. NULL when there is no real address.
    email: text("email"),
    emailVerified: boolean("email_verified").notNull().default(false),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    // When they were last signed out everywhere. An access token issued before
    // it may still have minutes to run, but registers no push subscription.
    signedOutAt: timestamp("signed_out_at", { withTimezone: true }),
    // Own preferences (decision ME1, PATCH /v1/me). Null: not set. A time
    // zone is an IANA name; the server falls back to the home terminal's zone,
    // then the company's. The API itself always answers in UTC and miles.
    timeZone: text("time_zone"),
    distanceUnit: text("distance_unit").$type<"mi" | "km">(),
    language: text("language"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("principal_issuer_subject_unique").on(TENANT_COLUMN, table.issuer, table.subject),
    check("principal_kind", sql`${table.kind} in ('user', 'service', 'device')`),
    check("principal_status", sql`${table.status} in ('active', 'disabled')`),
    check(
      "principal_distance_unit",
      sql`${table.distanceUnit} is null or ${table.distanceUnit} in ('mi', 'km')`,
    ),
  ],
);
