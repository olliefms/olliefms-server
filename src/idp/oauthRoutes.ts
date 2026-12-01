import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Config, IdpConfig } from "../config.js";
import {
  declareRoute,
  isReservedEmail,
  type PrincipalEnv,
  supportedScopeNames,
} from "../core/auth/public.js";
import type { Db } from "../db/client.js";
import { session as sessionTable, verification } from "../db/schema/auth.js";
import { oauthClient, oauthRefreshToken } from "../db/schema/idp.js";
import { type AuthServer, CONSENT_PAGE, DENIED_PAGE, LOGIN_PAGE, OIDC_SCOPES } from "./authServer.js";
import { AuthorizationCodeValue, assessUserGrant, isOidcScope, splitScope } from "./grant.js";
import { publishedKeys } from "./keys.js";
import { hashSecret } from "./secrets.js";

// The authorization server's routes, the only way into it. Each is mounted by
// its exact path and method, so every other endpoint of the plugins answers
// the app's 404 and never reaches better-auth.
//
// Served here: discovery (both forms), the key set, the placeholder pages and
// the access-denied answer. Forwarded to the plugin, after the checks below:
// authorize, consent, token, userinfo, revocation and end-session. The scope
// rule they enforce is described in src/idp/grant.ts.

export const DISCOVERY_PATH = "/idp/.well-known/openid-configuration";
// RFC 8414 §3: the well-known name inserted before the issuer's path.
export const RFC8414_DISCOVERY_PATH = "/.well-known/oauth-authorization-server/idp";
export const JWKS_PATH = "/idp/jwks";
export const AUTHORIZE_PATH = "/idp/oauth2/authorize";
export const CONSENT_PATH = "/idp/oauth2/consent";
export const TOKEN_PATH = "/idp/oauth2/token";
export const USERINFO_PATH = "/idp/oauth2/userinfo";
export const REVOKE_PATH = "/idp/oauth2/revoke";
export const END_SESSION_PATH = "/idp/oauth2/end-session";
export const END_SESSION_CONFIRM_PATH = "/idp/oauth2/end-session/confirm";
export const ERROR_PAGE = "/idp/error";

// Every route mounted here. Anything else under /idp is the app's 404.
export const AUTHORIZATION_SERVER_ROUTES = [
  { method: "GET", path: DISCOVERY_PATH },
  { method: "GET", path: RFC8414_DISCOVERY_PATH },
  { method: "GET", path: JWKS_PATH },
  { method: "GET", path: AUTHORIZE_PATH },
  { method: "POST", path: CONSENT_PATH },
  { method: "POST", path: TOKEN_PATH },
  { method: "GET", path: USERINFO_PATH },
  { method: "POST", path: USERINFO_PATH },
  { method: "POST", path: REVOKE_PATH },
  { method: "GET", path: END_SESSION_PATH },
  { method: "POST", path: END_SESSION_PATH },
  { method: "POST", path: END_SESSION_CONFIRM_PATH },
  { method: "GET", path: LOGIN_PAGE },
  { method: "GET", path: CONSENT_PAGE },
  { method: "GET", path: DENIED_PAGE },
  { method: "GET", path: ERROR_PAGE },
] as const;

// The paths a browser client on a listed origin may call across origins: the
// documents and the endpoints a single-page client calls with fetch. Never
// authorize, consent or end-session, which are page navigations.
export const IDP_CORS_PATHS = [
  "/idp/.well-known/*",
  JWKS_PATH,
  TOKEN_PATH,
  REVOKE_PATH,
  USERINFO_PATH,
] as const;

// The same cap as the other unauthenticated auth bodies.
export const IDP_BODY_MAX = 64 * 1024;

// What the discovery document may say. Everything else the plugin advertises
// is something this server refuses or does not offer: introspection,
// private_key_jwt, the claims parameter, back-channel logout, DPoP, dynamic
// registration, prompt=create and select_account.
const AUTH_METHODS = ["client_secret_basic", "client_secret_post", "none"];
const KEPT = [
  "issuer",
  "authorization_endpoint",
  "token_endpoint",
  "userinfo_endpoint",
  "jwks_uri",
  "revocation_endpoint",
  "end_session_endpoint",
  "scopes_supported",
  "claims_supported",
  "response_types_supported",
  "response_modes_supported",
  "grant_types_supported",
  "subject_types_supported",
  "code_challenge_methods_supported",
  "authorization_response_iss_parameter_supported",
] as const;

export function filterDiscovery(doc: Record<string, unknown>, idp: IdpConfig): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const name of KEPT) if (doc[name] !== undefined) kept[name] = doc[name];
  return {
    ...kept,
    // Exactly the configured issuer, which is what iss carries.
    issuer: idp.issuer,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    code_challenge_methods_supported: ["S256"],
    subject_types_supported: ["public"],
    token_endpoint_auth_methods_supported: AUTH_METHODS,
    revocation_endpoint_auth_methods_supported: AUTH_METHODS,
    id_token_signing_alg_values_supported: [idp.signingAlg],
    prompt_values_supported: ["none", "login", "consent"],
    claims_parameter_supported: false,
    request_parameter_supported: false,
    request_uri_parameter_supported: false,
  };
}

const DISCOVERY_CACHE = "public, max-age=300";
// Short: after a rotation, a client that cached the set sees the new key soon.
const JWKS_CACHE = "public, max-age=60";

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

// A server-rendered page: no script, no style, no form, framed by nobody.
function page(title: string, body: string, status: 200 | 400 = 200): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>` +
      `<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p></main></body></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy":
          "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      },
    },
  );
}

const oauthError = (status: 400 | 500, error: string, description: string) =>
  new Response(JSON.stringify({ error, error_description: description }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", pragma: "no-cache" },
  });

type ClientRow = {
  clientId: string;
  disabled: boolean | null;
  redirectUris: string[];
  scopes: string[] | null;
  applicationType: string | null;
};

async function findClient(db: Db, clientId: string): Promise<ClientRow | undefined> {
  const [row] = await db
    .select({
      clientId: oauthClient.clientId,
      disabled: oauthClient.disabled,
      redirectUris: oauthClient.redirectUris,
      scopes: oauthClient.scopes,
      applicationType: oauthClient.applicationType,
    })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .limit(1);
  return row;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

// The plugin's redirect rule: an exact match, or for a native client an http
// loopback address that differs only in its port (RFC 8252 §7.3).
export function redirectMatches(registered: readonly string[], requested: string, web: boolean): boolean {
  if (registered.includes(requested)) return true;
  if (web || requested.includes("#")) return false;
  let url: URL;
  try {
    url = new URL(requested);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" || !LOOPBACK.has(url.hostname) || url.username || url.password) return false;
  const portless = (u: URL) => `${u.protocol}//${u.hostname}${u.pathname}${u.search}`;
  return registered.some((entry) => {
    try {
      const candidate = new URL(entry);
      return candidate.protocol === "http:" && portless(candidate) === portless(url);
    } catch {
      return false;
    }
  });
}

// The redirect URI an error may go to: only one registered for an enabled client.
async function trustedRedirect(db: Db, clientId: string | null, redirectUri: string | null) {
  if (!clientId || !redirectUri) return undefined;
  const client = await findClient(db, clientId);
  if (!client || client.disabled) return undefined;
  return redirectMatches(client.redirectUris, redirectUri, client.applicationType === "web")
    ? { client, redirectUri }
    : undefined;
}

function errorRedirect(
  redirectUri: string,
  issuer: string,
  error: string,
  description: string,
  state: string | null,
): Response {
  const url = new URL(redirectUri);
  url.searchParams.set("error", error);
  url.searchParams.set("error_description", description);
  if (state !== null) url.searchParams.set("state", state);
  url.searchParams.set("iss", issuer);
  return new Response(null, {
    status: 302,
    headers: { location: url.toString(), "cache-control": "no-store" },
  });
}

// The request handed to the plugin: exactly the allow-listed path, whatever
// spelling of it the router matched, with the query given; the same headers,
// never a DPoP proof (this server binds no token to a key); and the body given.
async function forward(
  authServer: AuthServer,
  raw: Request,
  path: string,
  search: string,
  body?: string,
): Promise<Response> {
  const url = new URL(raw.url);
  url.pathname = path;
  url.search = search;
  const headers = new Headers(raw.headers);
  headers.delete("dpop");
  headers.delete("content-length");
  const init: RequestInit = { method: raw.method, headers };
  if (body !== undefined) init.body = body;
  else if (raw.method !== "GET" && raw.method !== "HEAD") init.body = await raw.arrayBuffer();
  return authServer.handler(new Request(url, init));
}

const searchOf = (c: Context) => new URL(c.req.url).search;

const JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export function mountAuthorizationServer(
  app: OpenAPIHono<PrincipalEnv>,
  deps: { db: Db; config: Config; authServer: AuthServer },
) {
  const { db, config, authServer } = deps;
  const idp = config.idp;
  if (!idp) throw new Error("the authorization server needs built-in mode");
  const prefix = config.scopePrefix;
  // Built once, on first use: the plugin's document depends on nothing that changes.
  let discovery: Promise<Record<string, unknown>> | null = null;
  const document = () => {
    discovery ??= authServer.api
      .getOpenIdConfig()
      .then((doc) => filterDiscovery(doc as unknown as Record<string, unknown>, idp))
      .catch((err: unknown) => {
        discovery = null;
        throw err;
      });
    return discovery;
  };
  const serveDiscovery = async (c: Context) =>
    c.json(await document(), 200, { "cache-control": DISCOVERY_CACHE });

  declareRoute("ALL", "/idp/*", "open");
  for (const route of AUTHORIZATION_SERVER_ROUTES)
    declareRoute(route.method, route.path, "open", { kind: "public" });

  app.use(
    "/idp/*",
    bodyLimit({
      maxSize: IDP_BODY_MAX,
      onError: () => oauthError(400, "invalid_request", "the request body exceeds 64 KiB"),
    }),
  );

  app.get(DISCOVERY_PATH, (c) => serveDiscovery(c));
  app.get(RFC8414_DISCOVERY_PATH, (c) => serveDiscovery(c));
  app.get(JWKS_PATH, async (c) =>
    c.json({ keys: await publishedKeys(db, idp) }, 200, { "cache-control": JWKS_CACHE }),
  );

  // Authorize. With a client and a redirect URI the server can trust, the
  // request must name exactly the API resource (else no token it buys would be
  // a JWT for the API), and its scopes are reduced to those the client may ask
  // for and the server offers; a request left with no API scope is refused.
  // The claims parameter and DPoP binding are not supported, so they are
  // dropped. Anything the plugin can judge without these is left to it: a
  // request it refuses never reaches a client it cannot trust.
  // The same list the plugin is given (src/idp/authServer.ts).
  const offered = new Set<string>([...OIDC_SCOPES, ...supportedScopeNames(prefix)]);
  app.get(AUTHORIZE_PATH, async (c) => {
    const url = new URL(c.req.url);
    const params = url.searchParams;
    for (const key of new Set(params.keys())) {
      if (key !== "resource" && params.getAll(key).length > 1) {
        return page("Sign-in request refused", `The parameter ${key} appears more than once.`, 400);
      }
    }
    params.delete("claims");
    params.delete("dpop_jkt");
    const trusted = await trustedRedirect(db, params.get("client_id"), params.get("redirect_uri"));
    if (trusted) {
      const state = params.get("state");
      const resources = params.getAll("resource");
      if (resources.length !== 1 || resources[0] !== config.apiResource) {
        return errorRedirect(
          trusted.redirectUri,
          idp.issuer,
          "invalid_target",
          `resource must be ${config.apiResource}`,
          state,
        );
      }
      const allowed = trusted.client.scopes ? new Set(trusted.client.scopes) : offered;
      const kept = splitScope(params.get("scope")).filter((name) => offered.has(name) && allowed.has(name));
      if (!kept.some((name) => !isOidcScope(name))) {
        return errorRedirect(
          trusted.redirectUri,
          idp.issuer,
          "access_denied",
          "no API scope was requested",
          state,
        );
      }
      params.set("scope", [...new Set(kept)].join(" "));
    }
    return forward(authServer, c.req.raw, AUTHORIZE_PATH, url.search);
  });

  app.post(CONSENT_PATH, (c) => forward(authServer, c.req.raw, CONSENT_PATH, searchOf(c)));

  // The token endpoint. Checked before the plugin sees the request, without
  // consuming anything: a code's account and session are still usable, and a
  // refresh is narrowed to what the account and the client hold now. The
  // token the plugin then mints is checked once more (src/idp/authServer.ts).
  app.post(TOKEN_PATH, async (c) => {
    const type = c.req.header("content-type") ?? "";
    if (!type.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
      return oauthError(400, "invalid_request", "the body must be application/x-www-form-urlencoded");
    }
    const params = new URLSearchParams(await c.req.text());
    for (const key of new Set(params.keys())) {
      if (key !== "resource" && params.getAll(key).length > 1) {
        return oauthError(400, "invalid_request", `${key} must not be repeated`);
      }
    }
    params.delete("dpop_jkt");
    const resources = params.getAll("resource");
    const resourceOk = resources.length === 1 && resources[0] === config.apiResource;
    const grantType = params.get("grant_type");
    if (grantType === "client_credentials" && !resourceOk) {
      return oauthError(400, "invalid_target", `resource must be ${config.apiResource}`);
    }
    if (
      (grantType === "authorization_code" || grantType === "refresh_token") &&
      resources.length > 0 &&
      !resourceOk
    ) {
      return oauthError(400, "invalid_target", `resource must be ${config.apiResource}`);
    }
    if (grantType === "authorization_code") {
      const refusal = await checkCode(db, prefix, params.get("code"));
      if (refusal) return oauthError(400, "invalid_grant", refusal);
    }
    if (grantType === "refresh_token") {
      const narrowed = await narrowRefresh(db, prefix, params.get("refresh_token"), params.get("scope"));
      if (narrowed.refusal) return oauthError(400, "invalid_grant", narrowed.refusal);
      if (narrowed.scope !== undefined) params.set("scope", narrowed.scope);
    }
    const res = await forward(authServer, c.req.raw, TOKEN_PATH, searchOf(c), params.toString());
    if (res.status !== 200) return res;
    const body = (await res.clone().json()) as { access_token?: unknown };
    // Every access token is a JWT. Anything else is never handed out.
    if (typeof body.access_token !== "string" || !JWS.test(body.access_token)) {
      console.error("idp: the token endpoint produced an access token that is not a JWT; withheld");
      return oauthError(500, "server_error", "no token could be issued");
    }
    return res;
  });

  // userinfo, without the placeholder address the plugin would list under email.
  const userinfo = async (c: Context) => {
    const res = await forward(authServer, c.req.raw, USERINFO_PATH, searchOf(c));
    if (res.status !== 200) return res;
    const claims = (await res.clone().json()) as Record<string, unknown>;
    if (typeof claims.email !== "string" || (claims.email.includes("@") && !isReservedEmail(claims.email))) {
      return res;
    }
    const { email: _email, email_verified: _verified, ...rest } = claims;
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    return new Response(JSON.stringify(rest), { status: 200, headers });
  };
  app.get(USERINFO_PATH, userinfo);
  app.post(USERINFO_PATH, userinfo);

  app.post(REVOKE_PATH, (c) => forward(authServer, c.req.raw, REVOKE_PATH, searchOf(c)));
  app.get(END_SESSION_PATH, (c) => forward(authServer, c.req.raw, END_SESSION_PATH, searchOf(c)));
  app.post(END_SESSION_PATH, (c) => forward(authServer, c.req.raw, END_SESSION_PATH, searchOf(c)));
  app.post(END_SESSION_CONFIRM_PATH, (c) =>
    forward(authServer, c.req.raw, END_SESSION_CONFIRM_PATH, searchOf(c)),
  );

  // Placeholders until the sign-in and consent pages arrive. The plugin sends a
  // browser here; nothing on them acts.
  app.get(LOGIN_PAGE, () =>
    page("Sign-in unavailable", "This server cannot sign you in from a browser yet."),
  );
  app.get(CONSENT_PAGE, () =>
    page("Consent unavailable", "This server cannot ask for your consent from a browser yet."),
  );
  app.get(ERROR_PAGE, (c) => {
    const error = c.req.query("error") ?? "";
    const known = /^[a-z_]{1,64}$/.test(error) ? error : "invalid_request";
    return page("Sign-in request refused", `The request was refused: ${known}.`, 400);
  });

  // The post-login page: the plugin sends a signed-in user here when the scope
  // rule leaves them nothing (src/idp/authServer.ts, postLogin). The signed
  // request names the client; it gets access_denied at a redirect URI it
  // registered, or the user gets a page.
  app.get(DENIED_PAGE, async (c) => {
    const query = new URL(c.req.url).search.slice(1);
    if (!(await verifyOAuthQueryParams(query, config.authSecret))) {
      return page("Sign-in request refused", "The request is not valid or has expired.", 400);
    }
    const params = new URLSearchParams(query);
    const trusted = await trustedRedirect(db, params.get("client_id"), params.get("redirect_uri"));
    if (!trusted) return page("Access denied", "Your account cannot grant this application access.", 400);
    return errorRedirect(
      trusted.redirectUri,
      idp.issuer,
      "access_denied",
      "the account cannot grant any of the requested scopes",
      params.get("state"),
    );
  });
}

// A code still backed by an active account and a live, unnarrowed session.
// An unknown code is left to the plugin, which refuses it.
async function checkCode(db: Db, prefix: string, code: string | null): Promise<string | null> {
  if (!code) return null;
  const [row] = await db
    .select({ value: verification.value, expiresAt: verification.expiresAt })
    .from(verification)
    .where(eq(verification.identifier, hashSecret(code)))
    .limit(1);
  if (!row) return null;
  let json: unknown;
  try {
    json = JSON.parse(row.value);
  } catch {
    return "invalid code";
  }
  const parsed = AuthorizationCodeValue.safeParse(json);
  if (!parsed.success) return "invalid code";
  const assessed = await assessUserGrant(db, prefix, {
    userId: parsed.data.userId,
    sessionId: parsed.data.sessionId,
    requested: splitScope(parsed.data.query.scope),
  });
  return assessed.ok ? null : "the authorization is no longer valid";
}

// A refresh narrowed to the account's entitlement and the client's scopes now:
// the scope parameter the plugin receives. A refresh token already used or
// revoked is left to the plugin, whose replay rule then revokes the family.
async function narrowRefresh(
  db: Db,
  prefix: string,
  token: string | null,
  scope: string | null,
): Promise<{ refusal?: string; scope?: string }> {
  if (!token) return {};
  const [row] = await db
    .select({
      userId: oauthRefreshToken.userId,
      clientId: oauthRefreshToken.clientId,
      sessionId: oauthRefreshToken.sessionId,
      scopes: oauthRefreshToken.scopes,
      revoked: oauthRefreshToken.revoked,
    })
    .from(oauthRefreshToken)
    .where(eq(oauthRefreshToken.token, hashSecret(token)))
    .limit(1);
  if (!row || row.revoked) return {};
  const requested = scope === null ? row.scopes : splitScope(scope);
  // A name the token does not hold is passed on for the plugin to refuse.
  const foreign = requested.filter((name) => !row.scopes.includes(name));
  const assessed = await assessUserGrant(db, prefix, {
    userId: row.userId,
    clientId: row.clientId,
    requested: requested.filter((name) => row.scopes.includes(name)),
  });
  if (!assessed.ok) return { refusal: "the authorization is no longer valid" };
  // The session the grant was made in, if it still exists, must not be narrowed.
  if (row.sessionId && (await narrowedSession(db, row.sessionId))) {
    return { refusal: "the authorization is no longer valid" };
  }
  return { scope: [...assessed.grant.scopes, ...foreign].join(" ") };
}

async function narrowedSession(db: Db, sessionId: string): Promise<boolean> {
  const [row] = await db
    .select({ scopes: sessionTable.scopes })
    .from(sessionTable)
    .where(eq(sessionTable.id, sessionId))
    .limit(1);
  return row !== undefined && row.scopes !== null;
}
