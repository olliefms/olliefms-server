import { oauthProvider } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { type JwtOptions, jwt } from "better-auth/plugins";
import type { Config, IdpConfig } from "../config.js";
import { supportedScopeNames } from "../core/auth/public.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema/index.js";

// The built-in identity provider's OAuth 2.1 / OpenID Connect authorization
// server: @better-auth/oauth-provider with better-auth's jwt plugin, on a
// better-auth instance of its own at /idp. It shares the database (users,
// sessions) with the legacy instance at /v1/auth (src/idp/betterAuth.ts) but
// none of that instance's behaviour: no bearer plugin, no password or passkey
// sign-in, and its own cookie names. One instance for both would have run the
// provider's after-hook on every legacy sign-in, mounted its endpoints under the
// legacy router, and changed the legacy endpoint surface.
//
// Nothing reaches this instance's handler except the routes src/idp/oauthRoutes.ts
// mounts. The paths below are also disabled inside better-auth, in case a route
// ever forwards more than it should.

// The OpenID Connect scopes the server accepts besides the catalog's.
export const OIDC_SCOPES = ["openid", "profile", "email", "offline_access"] as const;

// ID tokens live as long as the default access token, so a rotated key stays
// published long enough for both (src/idp/keys.ts).
export const ID_TOKEN_TTL_SECONDS = 15 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
export const AUTHORIZATION_CODE_TTL_SECONDS = 10 * 60;
// What a verifier allows for clock skew; a retired key stays published this
// much longer too.
export const KEY_GRACE_LEEWAY_SECONDS = 60;

// How long a retired signing key stays published: until every token it signed
// has expired, plus the leeway.
export const keyGraceSeconds = (idp: IdpConfig) =>
  Math.max(idp.accessTokenTtlSeconds, ID_TOKEN_TTL_SECONDS) + KEY_GRACE_LEEWAY_SECONDS;

// The endpoints that issue codes and tokens, or end what they started. The next
// stage forwards these, once every code and token is limited to what the user
// and the client may hold. Nothing is forwarded to this instance yet.
export const IDP_ISSUANCE_PATHS = [
  "/oauth2/authorize",
  "/oauth2/consent",
  "/oauth2/continue",
  "/oauth2/token",
  "/oauth2/userinfo",
  "/oauth2/revoke",
  "/oauth2/end-session",
  "/oauth2/end-session/confirm",
] as const;

// Every other endpoint the instance registers, disabled inside better-auth too,
// whatever forwards to it: client and consent CRUD (open to any signed-in user by
// default), introspection (the core verifies locally), dynamic registration
// (#17), the jwt plugin's session token (it would sign the whole user row with
// the API as its audience) and key set (src/idp/oauthRoutes.ts serves its own),
// and better-auth's account routes, which this instance does not offer. A path
// with a parameter cannot be listed (better-auth compares the path as sent); the
// app's allow-list is what keeps those out. A unit test checks that each
// registered path is in exactly one of the two lists.
export const DISABLED_IDP_PATHS = [
  "/.well-known/oauth-authorization-server",
  "/.well-known/openid-configuration",
  "/account-info",
  "/admin/oauth2/create-client",
  "/admin/oauth2/resources",
  "/admin/oauth2/update-client",
  "/change-email",
  "/change-password",
  "/delete-user",
  "/delete-user/callback",
  "/error",
  "/get-access-token",
  "/get-session",
  "/jwks",
  "/link-social",
  "/list-accounts",
  "/list-sessions",
  "/oauth2/client/rotate-keys",
  "/oauth2/client/rotate-secret",
  "/oauth2/create-client",
  "/oauth2/delete-client",
  "/oauth2/delete-consent",
  "/oauth2/get-client",
  "/oauth2/get-clients",
  "/oauth2/get-consent",
  "/oauth2/get-consents",
  "/oauth2/introspect",
  "/oauth2/public-client",
  "/oauth2/public-client-prelogin",
  "/oauth2/register",
  "/oauth2/update-client",
  "/oauth2/update-consent",
  "/ok",
  "/refresh-token",
  "/request-password-reset",
  "/reset-password",
  "/revoke-other-sessions",
  "/revoke-session",
  "/revoke-sessions",
  "/send-verification-email",
  "/sign-in/email",
  "/sign-in/social",
  "/sign-out",
  "/sign-up/email",
  "/token",
  "/unlink-account",
  "/update-session",
  "/update-user",
  "/verify-email",
  "/verify-password",
];

// The signing key's parameters for IDP_SIGNING_ALG.
// The plugin's ES256 key needs no curve named: P-256 is the only one.
export const keyPairConfig = (alg: IdpConfig["signingAlg"]) =>
  alg === "ES256" ? ({ alg: "ES256" } as const) : ({ alg: "RS256", modulusLength: 2048 } as const);

const deny = () => false;

// The jwt plugin's options, which src/idp/keys.ts needs too, to make and check
// keys the way the plugin does.
export function jwtPluginOptions(config: Config) {
  const idp = builtinOnly(config);
  return {
    jwks: {
      keyPairConfig: keyPairConfig(idp.signingAlg),
      gracePeriod: keyGraceSeconds(idp),
    },
    jwt: {
      issuer: idp.issuer,
      // Only the plugin's own session token would use these, and its endpoint
      // is disabled. An audience that is never API_RESOURCE.
      audience: idp.issuer,
      expirationTime: idp.accessTokenTtlSeconds,
    },
    disableSettingJwtHeader: true,
  } satisfies JwtOptions;
}

function builtinOnly(config: Config): IdpConfig {
  if (!config.idp) throw new Error("the authorization server needs built-in mode (OIDC_ISSUER unset)");
  return config.idp;
}

// quiet turns better-auth's own logging off, for a caller that controls what is
// printed (the CLI).
export function createAuthServer(db: Db, config: Config, options: { quiet?: boolean } = {}) {
  const idp = builtinOnly(config);
  const ttl = idp.accessTokenTtlSeconds;
  const catalog = supportedScopeNames(config.scopePrefix);
  return betterAuth({
    logger: { disabled: options.quiet ?? false },
    // The issuer is an origin followed by /idp (src/config.ts), so the router's
    // base path is /idp and every endpoint URL it publishes is under the issuer.
    baseURL: idp.issuer,
    basePath: "/idp",
    secret: config.authSecret,
    // The plugin's own per-endpoint limits rely on better-auth's router limiter,
    // which keys on one shared address here. docs/design/rate-limiter.md.
    rateLimit: { enabled: false },
    database: drizzleAdapter(db, { provider: "pg", schema }),
    emailAndPassword: { enabled: false },
    disabledPaths: DISABLED_IDP_PATHS,
    user: {
      additionalFields: {
        roles: { type: "string[]", required: false, defaultValue: [], input: false },
        extraScopes: { type: "string[]", required: false, defaultValue: [], input: false },
        status: { type: "string", required: true, defaultValue: "active", input: false },
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
      additionalFields: {
        scopes: { type: "string[]", required: false, input: false },
      },
    },
    advanced: {
      database: { generateId: false },
      // Never the legacy instance's cookie names.
      cookiePrefix: "olliefms-idp",
    },
    plugins: [
      jwt(jwtPluginOptions(config)),
      oauthProvider({
        // The pages arrive with the sign-in item. Until then authorize is not mounted.
        loginPage: "/idp/sign-in",
        consentPage: "/idp/consent",
        scopes: [...OIDC_SCOPES, ...catalog],
        grantTypes: ["authorization_code", "refresh_token", "client_credentials"],
        accessTokenExpiresIn: ttl,
        m2mAccessTokenExpiresIn: ttl,
        idTokenExpiresIn: ID_TOKEN_TTL_SECONDS,
        refreshTokenExpiresIn: REFRESH_TOKEN_TTL_SECONDS,
        codeExpiresIn: AUTHORIZATION_CODE_TTL_SECONDS,
        allowDynamicClientRegistration: false,
        allowUnauthenticatedClientRegistration: false,
        clientPrivileges: deny,
        resourcePrivileges: deny,
        resources: [
          {
            identifier: config.apiResource,
            name: "olliefms API",
            accessTokenTtl: ttl,
          },
        ],
        resourceSeedMode: "overwrite",
        enforcePerClientResources: true,
        advertisedMetadata: {
          scopes_supported: [...OIDC_SCOPES, ...catalog],
          claims_supported: [
            "sub",
            "iss",
            "aud",
            "exp",
            "iat",
            "sid",
            "auth_time",
            "azp",
            "name",
            "preferred_username",
            "email",
            "email_verified",
          ],
          token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
        },
      }),
    ],
  });
}
export type AuthServer = ReturnType<typeof createAuthServer>;
