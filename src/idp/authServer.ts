import { oauthProvider } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError } from "better-auth/api";
import { type JwtOptions, jwt } from "better-auth/plugins";
import { eq } from "drizzle-orm";
import type { Config, IdpConfig } from "../config.js";
import {
  addressKeyOf,
  advertisedScopeNames,
  isReservedEmail,
  onTenantGone,
  supportedScopeNames,
  tenantAddressKey,
} from "../core/auth/public.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema/index.js";
import { user as userTable } from "../db/schema/index.js";
import {
  assessUserGrant,
  entitlementOf,
  grantScopes,
  isOidcScope,
  narrowAuthorizationCode,
  OIDC_SCOPES,
} from "./grant.js";
import {
  IDP_SESSION_IDLE_SECONDS,
  IDP_SESSION_KIND,
  IDP_SESSION_UPDATE_AGE_SECONDS,
  idpCookieNames,
} from "./idpSession.js";
import { hashSecret } from "./secrets.js";
import { IDP_SIGN_IN_PATHS, idpSignIn } from "./signInPlugin.js";

// The built-in identity provider's OAuth 2.1 / OpenID Connect authorization
// server: @better-auth/oauth-provider with better-auth's jwt plugin, on a
// better-auth instance of its own at /idp. It makes the only sessions there
// are (src/idp/idpSession.ts) and shares the user and account tables with the
// account store (src/idp/accountStore.ts), which is never mounted. It has no
// bearer plugin, and its sign-in is its own plugin (src/idp/signInPlugin.ts),
// reached only through the pages.
//
// Nothing reaches this instance's handler except the routes src/idp/oauthRoutes.ts
// mounts. The paths below are also disabled inside better-auth, in case a route
// ever forwards more than it should.
//
// The plugin does not know the server's scope rule (requested ∩ entitlement ∩
// client). src/idp/grant.ts states it and lists every place it is applied; the
// hooks below are the ones inside this instance.

export { OIDC_SCOPES };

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

// The endpoints that issue codes and tokens, or end what they started:
// src/idp/oauthRoutes.ts forwards these, and only these, after its own checks.
// Consent is reached only through the consent page (src/idp/pages.ts).
export const IDP_ISSUANCE_PATHS = [
  "/oauth2/authorize",
  "/oauth2/consent",
  "/oauth2/token",
  "/oauth2/userinfo",
  "/oauth2/revoke",
  "/oauth2/end-session",
  "/oauth2/end-session/confirm",
] as const;

// The sign-in endpoints (src/idp/signInPlugin.ts): enabled in better-auth, and
// called only by the sign-in page, never forwarded from outside.
export { IDP_SIGN_IN_PATHS };

// Every other endpoint the instance registers, disabled inside better-auth too,
// whatever forwards to it: client and consent CRUD (open to any signed-in user by
// default), introspection (the core verifies locally), dynamic registration
// (#17), the jwt plugin's session token (it would sign the whole user row with
// the API as its audience) and key set (src/idp/oauthRoutes.ts serves its own),
// the continuation of account selection, sign-up and post-login pages (none
// exists), and better-auth's account routes, which this instance does not
// offer. A path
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
  "/oauth2/continue",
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

// How long a new RSA signing key is. NIST expects 3072 bits to last past 2030,
// and 2048 not to. Keys made before 2026-12-23 are 2048 bits and keep working;
// `olliefms idp key rotate` replaces one (docs/design/post-quantum.md).
export const RSA_KEY_BITS = 3072;

// The signing key's parameters for IDP_SIGNING_ALG.
// The plugin's ES256 key needs no curve named: P-256 is the only one.
export const keyPairConfig = (alg: IdpConfig["signingAlg"]) =>
  alg === "ES256" ? ({ alg: "ES256" } as const) : ({ alg: "RS256", modulusLength: RSA_KEY_BITS } as const);

const deny = () => false;

// Where the plugin sends a signed-in user whom the scope rule gives nothing:
// src/idp/oauthRoutes.ts answers it with access_denied to the client.
export const DENIED_PAGE = "/idp/denied";
export const LOGIN_PAGE = "/idp/sign-in";
export const CONSENT_PAGE = "/idp/consent";

const invalidGrant = (description: string) =>
  new APIError("BAD_REQUEST", { error: "invalid_grant", error_description: description });

// The claims the ID token and userinfo add about the user: name and
// preferred_username with profile, and the address with email only when it is
// a real one. The placeholder address is never emitted.
async function profileClaims(
  db: Db,
  user: { id: string; name?: string | null; email?: string | null; emailVerified?: boolean | null },
  scopes: readonly string[],
): Promise<Record<string, unknown>> {
  const claims: Record<string, unknown> = {};
  if (scopes.includes("profile")) {
    const [row] = await db
      .select({ username: userTable.username })
      .from(userTable)
      .where(eq(userTable.id, user.id))
      .limit(1);
    if (user.name) claims.name = user.name;
    if (row?.username) claims.preferred_username = row.username;
  }
  if (scopes.includes("email") && user.email && !isReservedEmail(user.email) && user.email.includes("@")) {
    claims.email = user.email;
    claims.email_verified = user.emailVerified === true;
  }
  return claims;
}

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
  const prefix = config.scopePrefix;
  const catalog = supportedScopeNames(prefix);
  const settings = { prefix, apiResource: config.apiResource };
  const cookies = idpCookieNames(idp.issuer);
  // The attributes every cookie of this instance gets. better-auth's own
  // __Secure- prefix is off: the session cookie is named here, with __Host-
  // on HTTPS (better-call then forces Secure, Path=/ and no Domain).
  const cookieAttributes = { secure: cookies.secure, sameSite: "lax", path: "/", httpOnly: true } as const;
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
      // Idle 30 days. better-auth's own extension is off: src/idp/idpSession.ts
      // extends a session at most once a day and never past 90 days from sign-in.
      expiresIn: IDP_SESSION_IDLE_SECONDS,
      updateAge: IDP_SESSION_UPDATE_AGE_SECONDS,
      disableSessionRefresh: true,
      // Every request reads the session row: a revocation takes effect at once.
      cookieCache: { enabled: false },
      additionalFields: {
        // Every session this instance makes is an IdP session.
        kind: { type: "string", required: true, defaultValue: IDP_SESSION_KIND, input: false },
      },
    },
    advanced: {
      database: { generateId: false },
      // Its own cookie names, never better-auth's defaults.
      cookiePrefix: "olliefms-idp",
      useSecureCookies: false,
      defaultCookieAttributes: cookieAttributes,
      cookies: { session_token: { name: cookies.session, attributes: cookieAttributes } },
    },
    databaseHooks: {
      verification: {
        create: {
          // Every authorization code, whichever path mints it, is stored with
          // the scope rule applied, or not at all (the plugin then answers the
          // client server_error). Nothing else goes through this instance's
          // adapter into the verification table: its other writers are disabled
          // paths, and passkey challenges are written directly
          // (src/idp/signInPlugin.ts).
          before: async (data) => {
            const narrowed = await narrowAuthorizationCode(db, settings, data.value);
            if (!narrowed.ok) {
              console.warn(`idp: no authorization code issued (${narrowed.refusal})`);
              return false;
            }
            return { data: { ...data, value: narrowed.value } };
          },
        },
      },
    },
    plugins: [
      idpSignIn({ db, rpId: config.rpId, expectedOrigin: new URL(idp.issuer).origin }),
      jwt(jwtPluginOptions(config)),
      oauthProvider({
        // The pages in src/idp/pages.ts.
        loginPage: LOGIN_PAGE,
        consentPage: CONSENT_PAGE,
        // Runs before consent and before any code: a narrowed or inactive
        // session, or a request the entitlement covers no API scope of, goes
        // to the denied page, which answers the client access_denied.
        postLogin: {
          page: DENIED_PAGE,
          consentReferenceId: () => undefined,
          shouldRedirect: async ({ user, session, scopes }) => {
            const assessed = await assessUserGrant(db, prefix, {
              userId: user.id,
              sessionId: session.id,
              requested: scopes,
            });
            return !assessed.ok;
          },
        },
        // The last check, on every access token whatever path led to it: its
        // scopes are within the rule, for an active account, for the API
        // resource. Also adds scp (the scopes as an array) and nbf.
        customAccessTokenClaims: async ({ user, scopes, resources }) => {
          if (resources?.length !== 1 || resources[0] !== config.apiResource) {
            throw invalidGrant("the token must name the API resource");
          }
          const unique = [...new Set(scopes)];
          if (user) {
            const entitled = await entitlementOf(db, user.id);
            if (!entitled) throw invalidGrant("the account is not active");
            const grant = grantScopes(unique, entitled, prefix);
            if (grant.scopes.length !== unique.length || grant.api.length === 0) {
              throw invalidGrant("the requested scopes are no longer held");
            }
          } else {
            // client_credentials: the client's registered list, already
            // checked by the plugin; never an OpenID Connect scope.
            const grant = grantScopes(unique, null, prefix);
            if (grant.scopes.length !== unique.length || grant.api.length === 0 || unique.some(isOidcScope)) {
              throw invalidGrant("the requested scopes cannot be issued");
            }
          }
          // nbf: the second the claims are made, which is iat or one after.
          return { scp: unique, nbf: Math.floor(Date.now() / 1000) };
        },
        customIdTokenClaims: ({ user, scopes }) => profileClaims(db, user, scopes),
        // userinfo answers only for an active account. The placeholder address
        // the plugin adds under email is removed by src/idp/oauthRoutes.ts.
        customUserInfoClaims: async ({ user, scopes }) => {
          if (!(await entitlementOf(db, user.id))) {
            throw new APIError("UNAUTHORIZED", {
              error: "invalid_token",
              error_description: "the account is not active",
            });
          }
          const {
            email: _email,
            email_verified: _verified,
            ...claims
          } = await profileClaims(db, user, scopes);
          return claims;
        },
        // Every access token is a JWT for the API: a request without the
        // resource is refused before it gets here, and this makes sure.
        generateOpaqueAccessToken: () => {
          throw new APIError("BAD_REQUEST", {
            error: "invalid_target",
            error_description: "resource is required",
          });
        },
        // Hashed by src/idp/secrets.ts, which the client commands share.
        storeClientSecret: { hash: hashSecret },
        storeTokens: { hash: (token) => hashSecret(token) },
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
          scopes_supported: [...OIDC_SCOPES, ...advertisedScopeNames(prefix)],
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

// One authorization server per tenant address (src/tenancy/urls.ts): issuer,
// cookies, passkey RP ID and the published endpoints all follow the tenant's
// base URL, so each is made on first use inside its tenant, from the config as
// that tenant sees it, and kept. The value returned stands for whichever one
// the current tenant has: every property is read from it at the moment it is
// used.
export function perTenantAuthServer(db: Db, config: Config): AuthServer {
  const servers = new Map<string, AuthServer>();
  onTenantGone((t) => servers.delete(addressKeyOf(t)));
  const current = (): AuthServer => {
    const key = tenantAddressKey();
    let server = servers.get(key);
    if (!server) {
      server = createAuthServer(db, config, { quiet: servers.size > 0 });
      servers.set(key, server);
    }
    return server;
  };
  return new Proxy({} as AuthServer, {
    get(_target, prop) {
      const server = current();
      const value = Reflect.get(server as object, prop, server);
      return typeof value === "function" ? value.bind(server) : value;
    },
    has(_target, prop) {
      return Reflect.has(current() as object, prop);
    },
  });
}
