import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { session, user } from "./auth.js";
import { TENANT_COLUMN, tenantId } from "./tenant.js";

// A company's own sign-in server, an OpenID Connect provider its people may
// prove themselves at (src/idp/companySignIn/, docs/design/company-sign-in.md).
// One a company at most.
export const companySignIn = pgTable(
  "company_sign_in",
  {
    tenantId: tenantId().primaryKey(),
    // A new one with every issuer or client: what a sign-in under way was
    // started for.
    configId: uuid("config_id")
      .notNull()
      .$defaultFn(() => uuidv7()),
    // What the button says after "Sign in with".
    name: text("name").notNull(),
    // Exactly as the provider writes it.
    issuer: text("issuer").notNull(),
    clientId: text("client_id").notNull(),
    // v1.<iv>.<tag>.<ciphertext> (src/modules/secrets.ts). Null: a public client.
    clientSecretSealed: text("client_secret_sealed"),
    enabled: boolean("enabled").notNull(),
    // Everyone but administrators signs in there, and again after recheckDays.
    required: boolean("required").notNull(),
    matchEmail: boolean("match_email").notNull(),
    recheckDays: integer("recheck_days").notNull(),
    // The scope that makes the provider list a person's apps. Null: not asked.
    appsScope: text("apps_scope"),
    // When someone first got in through this issuer and client.
    provenAt: timestamp("proven_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("company_sign_in_required_enabled", sql`${t.enabled} or not ${t.required}`),
    check("company_sign_in_recheck_days", sql`${t.recheckDays} between 1 and 90`),
  ],
);

// Which account each of the provider's people has here. The pair (issuer,
// subject) is the only thing a person is known by after the first time.
export const companyIdentity = pgTable(
  "company_identity",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    issuer: text("issuer").notNull(),
    subject: text("subject").notNull(),
    // email: the provider said the account's address is theirs. sign-in: they
    // signed in here too, once.
    linkedBy: text("linked_by", { enum: ["email", "sign-in"] }).notNull(),
    linkedAt: timestamp("linked_at", { withTimezone: true }).notNull(),
    lastSignInAt: timestamp("last_sign_in_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("company_identity_subject").on(TENANT_COLUMN, t.issuer, t.subject),
    uniqueIndex("company_identity_user").on(TENANT_COLUMN, t.userId),
    check("company_identity_linked_by", sql`${t.linkedBy} in ('email', 'sign-in')`),
  ],
);

// One of a person's apps at the company, checked (src/idp/companySignIn/apps.ts).
export type CompanyApp = { name: string; url: string; icon: string | null };

// The apps the provider listed at a sign-in, for as long as its session is there.
export const companySessionApps = pgTable("company_session_apps", {
  sessionId: uuid("session_id")
    .primaryKey()
    .references(() => session.id, { onDelete: "cascade" }),
  // The issuer and client it came from: a list of any other is never answered.
  configId: uuid("config_id").notNull(),
  apps: jsonb("apps").$type<CompanyApp[]>().notNull(),
});

// One sign-in on its way to the provider and back, for ten minutes. The state
// and the browser's value are stored as hashes.
//   sent: the browser went to the provider
//   spent: it came back, and the answer is being checked
//   unknown: the provider vouched for somebody with no account here (subject)
//   matched: for somebody with one (user_id), who may be signed in, once
export const companySignInAttempt = pgTable(
  "company_sign_in_attempt",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    stateHash: text("state_hash").notNull().unique(),
    browserHash: text("browser_hash").notNull(),
    configId: uuid("config_id").notNull(),
    stage: text("stage", { enum: ["sent", "spent", "unknown", "matched"] }).notNull(),
    nonce: text("nonce").notNull(),
    codeVerifier: text("code_verifier").notNull(),
    // The signed authorization request the sign-in is for.
    oauthQuery: text("oauth_query").notNull(),
    subject: text("subject"),
    // How the provider names the person, for the page that connects them.
    shownAs: text("shown_as"),
    // Whether the list of apps was asked for, and what came.
    appsAsked: boolean("apps_asked").notNull().default(false),
    apps: jsonb("apps").$type<CompanyApp[]>(),
    userId: uuid("user_id").references(() => user.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    check("company_sign_in_attempt_stage", sql`${t.stage} in ('sent', 'spent', 'unknown', 'matched')`),
    check("company_sign_in_attempt_unknown", sql`${t.stage} <> 'unknown' or ${t.subject} is not null`),
    check("company_sign_in_attempt_matched", sql`(${t.stage} = 'matched') = (${t.userId} is not null)`),
  ],
);
