import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { session, user } from "./auth.js";
import { TENANT_COLUMN } from "./tenant.js";

// The built-in identity provider's authorization server: the tables of
// @better-auth/oauth-provider and of better-auth's jwt plugin, read and written
// only by src/idp. Each export is named after the plugin's model, and each
// property after the plugin's field, because better-auth's drizzle adapter finds
// them by those names. Nothing in the core reads them. State machines:
// docs/STATE_MACHINES.md ("Built-in authorization server").

// An OAuth client: an interactive one an admin registers (CLI, admin API or
// seed file), a service account (client_credentials, with a principal of its
// own), a public client that registered itself (IDP_DCR), or one known
// by the address of its metadata document (IDP_CIMD). The secret is
// stored hashed, never shown again. kind, description, last_used_at
// and metadata_expires_at are this server's own columns, which the plugin ignores: `npx auth generate`
// shows them as drift.
export const OAUTH_CLIENT_KINDS = ["interactive", "service", "dynamic", "metadata"] as const;
export type OauthClientKind = (typeof OAUTH_CLIENT_KINDS)[number];

export const oauthClient = pgTable(
  "oauth_client",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    clientId: text("client_id").notNull(),
    clientSecret: text("client_secret"),
    clientDiscoveryId: text("client_discovery_id"),
    disabled: boolean("disabled").default(false),
    skipConsent: boolean("skip_consent"),
    enableEndSession: boolean("enable_end_session"),
    subjectType: text("subject_type"),
    scopes: text("scopes").array(),
    clientCredentialsScopes: text("client_credentials_scopes").array().default([]),
    userId: uuid("user_id").references(() => user.id),
    createdAt: timestamp("created_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }),
    name: text("name"),
    uri: text("uri"),
    icon: text("icon"),
    contacts: text("contacts").array(),
    tos: text("tos"),
    policy: text("policy"),
    softwareId: text("software_id"),
    softwareVersion: text("software_version"),
    softwareStatement: text("software_statement"),
    redirectUris: text("redirect_uris").array().notNull(),
    postLogoutRedirectUris: text("post_logout_redirect_uris").array(),
    backchannelLogoutUri: text("backchannel_logout_uri"),
    backchannelLogoutSessionRequired: boolean("backchannel_logout_session_required"),
    tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
    applicationType: text("application_type"),
    jwks: text("jwks"),
    jwksUri: text("jwks_uri"),
    grantTypes: text("grant_types").array(),
    responseTypes: text("response_types").array(),
    requirePKCE: boolean("require_pkce"),
    dpopBoundAccessTokens: boolean("dpop_bound_access_tokens").default(false),
    referenceId: text("reference_id"),
    metadata: jsonb("metadata"),
    kind: text("kind", { enum: OAUTH_CLIENT_KINDS }).notNull().default("interactive"),
    // A service account's, as its admin wrote it. Never audited.
    description: text("description"),
    // The last token issued to it, at most once a minute (src/idp/oauthRoutes.ts).
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    // A metadata client's: until when what its document said is taken as
    // current (src/idp/clientMetadata.ts).
    metadataExpiresAt: timestamp("metadata_expires_at", { withTimezone: true }),
  },
  (table) => [
    // Per tenant: the same document may be a client of every one. The tables
    // that name a client refer to (tenant_id, client_id), with their rows
    // deleted when it is, by foreign keys written in migration 0083 and not
    // here, because drizzle leaves tenant_id undeclared (schema/tenant.ts).
    uniqueIndex("oauth_client_tenant_client_id").on(TENANT_COLUMN, table.clientId),
    index("oauth_client_user_id_idx").on(table.userId),
    index("oauth_client_kind_created_idx").on(table.kind, table.createdAt),
    check("oauth_client_kind", sql`${table.kind} in ('interactive', 'service', 'dynamic', 'metadata')`),
    // Exactly a service account may use client_credentials.
    check(
      "oauth_client_service_grant",
      sql`(${table.kind} = 'service') = coalesce('client_credentials' = any(${table.grantTypes}), false)`,
    ),
    // A client no administrator registered is public and is always asked for consent.
    check(
      "oauth_client_dynamic_public",
      sql`${table.kind} not in ('dynamic', 'metadata') or (${table.tokenEndpointAuthMethod} = 'none' and coalesce(${table.skipConsent}, false) = false)`,
    ),
    check(
      "oauth_client_metadata_expiry",
      sql`(${table.kind} = 'metadata') = (${table.metadataExpiresAt} is not null)`,
    ),
    check(
      "oauth_client_service_confidential",
      sql`${table.kind} <> 'service' or ${table.tokenEndpointAuthMethod} in ('client_secret_basic', 'client_secret_post')`,
    ),
  ],
);

// A protected resource (RFC 8707). The one this server seeds is API_RESOURCE.
export const oauthResource = pgTable("oauth_resource", {
  id: uuid("id")
    .primaryKey()
    .$defaultFn(() => uuidv7()),
  identifier: text("identifier").notNull().unique(),
  name: text("name").notNull(),
  accessTokenTtl: integer("access_token_ttl"),
  refreshTokenTtl: integer("refresh_token_ttl"),
  signingAlgorithm: text("signing_algorithm"),
  signingKeyId: text("signing_key_id"),
  allowedScopes: text("allowed_scopes").array(),
  customClaims: jsonb("custom_claims"),
  dpopBoundAccessTokensRequired: boolean("dpop_bound_access_tokens_required").default(false),
  disabled: boolean("disabled").default(false),
  createdAt: timestamp("created_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }),
  policyVersion: integer("policy_version").default(1),
  metadata: jsonb("metadata"),
});

// Which client may ask for which resource.
export const oauthClientResource = pgTable(
  "oauth_client_resource",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    clientId: text("client_id").notNull(),
    resourceId: text("resource_id")
      .notNull()
      .references(() => oauthResource.identifier, { onDelete: "cascade" }),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at", { withTimezone: true }),
  },
  (table) => [
    index("oauth_client_resource_client_id_idx").on(table.clientId),
    index("oauth_client_resource_resource_id_idx").on(table.resourceId),
    unique("oauth_client_resource_client_id_resource_id_unique").on(table.clientId, table.resourceId),
  ],
);

// A refresh token, stored hashed. Each use rotates it; reusing a rotated one
// revokes every grant of that client and user. Removing a client removes its
// tokens and consents.
export const oauthRefreshToken = pgTable(
  "oauth_refresh_token",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    token: text("token").notNull().unique(),
    clientId: text("client_id").notNull(),
    sessionId: uuid("session_id").references(() => session.id, { onDelete: "set null" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }),
    revoked: timestamp("revoked", { withTimezone: true }),
    rotatedAt: timestamp("rotated_at", { withTimezone: true }),
    rotationReplayResponse: text("rotation_replay_response"),
    rotationReplayExpiresAt: timestamp("rotation_replay_expires_at", { withTimezone: true }),
    authTime: timestamp("auth_time", { withTimezone: true }),
    confirmation: jsonb("confirmation"),
    scopes: text("scopes").array().notNull(),
  },
  (table) => [
    index("oauth_refresh_token_client_id_idx").on(table.clientId),
    index("oauth_refresh_token_session_id_idx").on(table.sessionId),
    index("oauth_refresh_token_user_id_idx").on(table.userId),
    index("oauth_refresh_token_authorization_code_id_idx").on(table.authorizationCodeId),
  ],
);

// The plugin's opaque access tokens. This server issues only JWT access tokens
// (a request must name the resource), so no row is expected here.
export const oauthAccessToken = pgTable(
  "oauth_access_token",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    token: text("token").unique(),
    clientId: text("client_id").notNull(),
    sessionId: uuid("session_id").references(() => session.id, { onDelete: "set null" }),
    userId: uuid("user_id").references(() => user.id),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    refreshId: uuid("refresh_id").references(() => oauthRefreshToken.id),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }),
    revoked: timestamp("revoked", { withTimezone: true }),
    confirmation: jsonb("confirmation"),
    scopes: text("scopes").array().notNull(),
  },
  (table) => [
    index("oauth_access_token_client_id_idx").on(table.clientId),
    index("oauth_access_token_session_id_idx").on(table.sessionId),
    index("oauth_access_token_user_id_idx").on(table.userId),
    index("oauth_access_token_authorization_code_id_idx").on(table.authorizationCodeId),
    index("oauth_access_token_refresh_id_idx").on(table.refreshId),
  ],
);

// A user's remembered consent to a client's scopes.
export const oauthConsent = pgTable(
  "oauth_consent",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    clientId: text("client_id").notNull(),
    userId: uuid("user_id").references(() => user.id),
    referenceId: text("reference_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    scopes: text("scopes").array().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }),
  },
  (table) => [
    index("oauth_consent_client_id_idx").on(table.clientId),
    index("oauth_consent_user_id_idx").on(table.userId),
  ],
);

// Used client assertion ids (private_key_jwt), which this server refuses. The id
// is the plugin's own, not a UUID.
export const oauthClientAssertion = pgTable("oauth_client_assertion", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

// The authorization server's signing keys. The id is the kid. The private key is
// encrypted with AUTH_SECRET, so changing the secret loses the key: rotate then.
// A key signs while expires_at is null or in the future, and stays published
// until expires_at plus the grace period (src/idp/keys.ts).
export const jwks = pgTable(
  "jwks",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    publicKey: text("public_key").notNull(),
    privateKey: text("private_key").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    // Only the algorithms IDP_SIGNING_ALG allows, so a key the plugin would mint
    // with its own default (EdDSA) is refused.
    alg: text("alg").notNull(),
    crv: text("crv"),
  },
  (table) => [check("jwks_alg", sql`${table.alg} in ('RS256', 'ES256')`)],
);
