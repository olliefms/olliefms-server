import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { decodeJwt, decodeProtectedHeader } from "jose";
import type { Config, IdpConfig } from "../config.js";
import {
  BUILTIN_ISSUER,
  declareRoute,
  findPrincipalBySubject,
  isReservedEmail,
  type PrincipalEnv,
  supportedScopeNames,
} from "../core/auth/public.js";
import type { Db } from "../db/client.js";
import { session as sessionTable, verification } from "../db/schema/auth.js";
import { oauthClient, oauthConsent, oauthRefreshToken } from "../db/schema/idp.js";
import { foreignOrigin } from "../http/cors.js";
import { canonicalResources, mcpResource } from "../http/mcpResource.js";
import { type AuthServer, CONSENT_PAGE, DENIED_PAGE, LOGIN_PAGE, OIDC_SCOPES } from "./authServer.js";
import { looksLikeMetadataId, type MetadataClients } from "./clientMetadata.js";
import { isStranger } from "./clients.js";
import { COLOR_STYLE_PATH, withCompany } from "./company.js";
import { unwantedPageFetch } from "./csrf.js";
import { oneHost } from "./dcr.js";
import { errorCodeOf, errorPage } from "./errors.js";
import { AuthorizationCodeValue, assessUserGrant, isOidcScope, splitScope } from "./grant.js";
import { type Branding, leavingPage } from "./html.js";
import {
  clearCookie,
  IDP_SESSION_KIND,
  idpCookieNames,
  resolveIdpSession,
  withoutCookie,
} from "./idpSession.js";
import { clientVersion, confirmIssued, discardIssued } from "./issuance.js";
import { keySetCache } from "./keys.js";
import {
  DONE_PAGE,
  ENROL_OPTIONS_PATH,
  ENROL_PAGE,
  LINK_SCRIPT_PATH,
  RESET_ACCOUNT_PATH,
  RESET_PAGE,
} from "./links.js";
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
export const PASSKEY_OPTIONS_PAGE = "/idp/sign-in/passkey-options";
// Where a company's own sign-in server sends its people back to
// (src/idp/companySignIn/). Registered there by hand, so it never changes.
export const COMPANY_RETURN_PAGE = "/idp/sign-in/company/callback";
export const ASSET_PATHS = {
  script: "/idp/assets/passkey.js",
  style: "/idp/assets/idp.css",
  logo: "/idp/assets/logo",
  mark: "/idp/assets/mark.svg",
  color: COLOR_STYLE_PATH,
} as const;

// Every route mounted here. Anything else under /idp is the app's 404.
export const AUTHORIZATION_SERVER_ROUTES = [
  { method: "GET", path: DISCOVERY_PATH },
  { method: "GET", path: RFC8414_DISCOVERY_PATH },
  { method: "GET", path: JWKS_PATH },
  { method: "GET", path: AUTHORIZE_PATH },
  { method: "POST", path: TOKEN_PATH },
  { method: "GET", path: USERINFO_PATH },
  { method: "POST", path: USERINFO_PATH },
  { method: "POST", path: REVOKE_PATH },
  { method: "GET", path: END_SESSION_PATH },
  { method: "POST", path: END_SESSION_PATH },
  { method: "POST", path: END_SESSION_CONFIRM_PATH },
  // The pages (src/idp/pages.ts).
  { method: "GET", path: LOGIN_PAGE },
  { method: "POST", path: LOGIN_PAGE },
  { method: "POST", path: PASSKEY_OPTIONS_PAGE },
  { method: "GET", path: COMPANY_RETURN_PAGE },
  { method: "GET", path: CONSENT_PAGE },
  { method: "POST", path: CONSENT_PAGE },
  { method: "GET", path: DENIED_PAGE },
  { method: "GET", path: ERROR_PAGE },
  { method: "GET", path: ASSET_PATHS.script },
  { method: "GET", path: ASSET_PATHS.style },
  { method: "GET", path: ASSET_PATHS.logo },
  { method: "GET", path: ASSET_PATHS.mark },
  { method: "GET", path: ASSET_PATHS.color },
  // The one-time link pages (src/idp/linkPages.ts).
  { method: "GET", path: RESET_PAGE },
  { method: "POST", path: RESET_PAGE },
  { method: "GET", path: ENROL_PAGE },
  { method: "POST", path: ENROL_PAGE },
  { method: "POST", path: ENROL_OPTIONS_PATH },
  { method: "POST", path: RESET_ACCOUNT_PATH },
  { method: "GET", path: DONE_PAGE },
  { method: "GET", path: LINK_SCRIPT_PATH },
] as const;

// The addresses that may answer with a page, which is headed with the company's
// name and logo.
const PAGE_PATHS = [
  AUTHORIZE_PATH,
  END_SESSION_PATH,
  END_SESSION_CONFIRM_PATH,
  LOGIN_PAGE,
  COMPANY_RETURN_PAGE,
  CONSENT_PAGE,
  DENIED_PAGE,
  ERROR_PAGE,
  RESET_PAGE,
  ENROL_PAGE,
  DONE_PAGE,
];

// The plugin paths the app forwards to from outside, each from its own route.
// Consent is reached only through the consent page, never by a client.
export const FORWARDED_IDP_PATHS = [
  ...new Set(
    AUTHORIZATION_SERVER_ROUTES.filter((r) => r.path.startsWith("/idp/oauth2/")).map((r) =>
      r.path.slice("/idp".length),
    ),
  ),
];

// The paths a browser client on a listed origin may call across origins: the
// documents and the endpoints a single-page client calls with fetch. Never
// authorize, consent or end-session, which are page navigations.
export const IDP_CORS_PATHS = [
  "/idp/.well-known/*",
  JWKS_PATH,
  TOKEN_PATH,
  REVOKE_PATH,
  USERINFO_PATH,
  // Dynamic client registration (src/idp/dcr.ts); 404 unless IDP_DCR=on.
  "/idp/oauth2/register",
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
    // Only while IDP_DCR=on (src/idp/dcr.ts).
    ...(idp.dcr ? { registration_endpoint: `${idp.issuer}/oauth2/register` } : {}),
    // Only while IDP_CIMD=on (src/idp/clientMetadata.ts).
    ...(idp.cimd ? { client_id_metadata_document_supported: true } : {}),
  };
}

// The grant types discovery names: client_credentials only while some enabled
// client may use it (none can until service accounts are registered).
export async function advertisedGrantTypes(db: Db): Promise<string[]> {
  const [row] = await db
    .select({ id: oauthClient.id })
    .from(oauthClient)
    .where(
      and(
        sql`'client_credentials' = any(${oauthClient.grantTypes})`,
        sql`coalesce(cardinality(${oauthClient.clientCredentialsScopes}), 0) > 0`,
        or(isNull(oauthClient.disabled), eq(oauthClient.disabled, false)),
      ),
    )
    .limit(1);
  return row
    ? ["authorization_code", "refresh_token", "client_credentials"]
    : ["authorization_code", "refresh_token"];
}

const DISCOVERY_CACHE = "public, max-age=300";
// Short: after a rotation, a client that cached the set sees the new key soon.
const JWKS_CACHE = "public, max-age=60";

const oauthError = (status: 400 | 500, error: string, description: string) =>
  new Response(JSON.stringify({ error, error_description: description }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", pragma: "no-cache" },
  });

export type ClientRow = {
  clientId: string;
  name: string | null;
  disabled: boolean | null;
  skipConsent: boolean | null;
  enableEndSession: boolean | null;
  redirectUris: string[];
  postLogoutRedirectUris: string[] | null;
  scopes: string[] | null;
  applicationType: string | null;
  kind: string;
};

export async function findClient(db: Db, clientId: string): Promise<ClientRow | undefined> {
  const [row] = await db
    .select({
      clientId: oauthClient.clientId,
      name: oauthClient.name,
      disabled: oauthClient.disabled,
      skipConsent: oauthClient.skipConsent,
      enableEndSession: oauthClient.enableEndSession,
      redirectUris: oauthClient.redirectUris,
      postLogoutRedirectUris: oauthClient.postLogoutRedirectUris,
      scopes: oauthClient.scopes,
      applicationType: oauthClient.applicationType,
      kind: oauthClient.kind,
    })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .limit(1);
  return row;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
export const isLoopback = (url: URL): boolean => url.protocol === "http:" && LOOPBACK.has(url.hostname);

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
export async function trustedRedirect(db: Db, clientId: string | null, redirectUri: string | null) {
  if (!clientId || !redirectUri) return undefined;
  const client = await findClient(db, clientId);
  if (!client || client.disabled) return undefined;
  return redirectMatches(client.redirectUris, redirectUri, client.applicationType === "web")
    ? { client, redirectUri }
    : undefined;
}

// A client that registered itself (IDP_DCR) chose its own addresses, so
// nothing is sent there, not even an error, until the signed-in user has
// consented to that client; before that the user gets our error page instead.
// Otherwise any anonymous registration would make this server an open
// redirector. A metadata client (IDP_CIMD) is the same, and may have addresses
// on several hosts or change them, so an earlier consent counts for nothing:
// only the answer its user just gave on the consent page (src/idp/pages.ts)
// goes there. Every other client was registered by an admin.
export async function mayRedirectTo(
  db: Db,
  client: { clientId: string; kind: string },
  userId: string | null,
): Promise<boolean> {
  if (!isStranger(client)) return true;
  if (client.kind === "metadata" || userId === null) return false;
  const [row] = await db
    .select({ id: oauthConsent.id })
    .from(oauthConsent)
    .where(and(eq(oauthConsent.clientId, client.clientId), eq(oauthConsent.userId, userId)))
    .limit(1);
  return row !== undefined;
}

// Where a response sends the browser: a redirect's Location, or the JSON
// redirect the plugin answers with when asked for JSON.
async function destinationOf(res: Response): Promise<string | null> {
  if (res.status >= 300 && res.status < 400) return res.headers.get("location");
  if (res.status !== 200 || !(res.headers.get("content-type") ?? "").includes("json")) return null;
  const body = (await res
    .clone()
    .json()
    .catch(() => null)) as { redirect?: unknown; url?: unknown } | null;
  return body?.redirect === true && typeof body.url === "string" ? body.url : null;
}

export function errorRedirect(
  redirectUri: string,
  issuer: string,
  error: string,
  description: string,
  state: string | null,
): Response {
  return new Response(null, {
    status: 302,
    headers: {
      location: errorAddress(redirectUri, issuer, error, description, state),
      "cache-control": "no-store",
    },
  });
}

function errorAddress(
  redirectUri: string,
  issuer: string,
  error: string,
  description: string,
  state: string | null,
): string {
  const url = new URL(redirectUri);
  url.searchParams.set("error", error);
  url.searchParams.set("error_description", description);
  if (state !== null) url.searchParams.set("state", state);
  url.searchParams.set("iss", issuer);
  return url.toString();
}

// The request handed to the plugin: exactly the allow-listed path, whatever
// spelling of it the router matched, with the query given; the same headers,
// never a DPoP proof (this server binds no token to a key); and the body given.
export async function forward(
  authServer: AuthServer,
  raw: Request,
  path: string,
  search: string,
  body?: string,
  given?: Headers,
): Promise<Response> {
  const url = new URL(raw.url);
  url.pathname = path;
  url.search = search;
  const headers = new Headers(given ?? raw.headers);
  headers.delete("dpop");
  headers.delete("content-length");
  const init: RequestInit = { method: raw.method, headers };
  if (body !== undefined) init.body = body;
  else if (raw.method !== "GET" && raw.method !== "HEAD") init.body = await raw.arrayBuffer();
  return authServer.handler(new Request(url, init));
}

const searchOf = (c: Context) => new URL(c.req.url).search;

// The client a token this server just signed was issued to.
function issuedTo(token: string): string | null {
  try {
    const clientId = decodeJwt(token).client_id;
    return typeof clientId === "string" ? clientId : null;
  } catch {
    return null;
  }
}

// Whether the principal of the service account a client-credentials token was
// just issued to (its sub, the client id) is a service principal and active.
async function serviceActive(db: Db, token: string): Promise<boolean> {
  let sub: unknown;
  try {
    sub = decodeJwt(token).sub;
  } catch {
    return false;
  }
  if (typeof sub !== "string") return false;
  const principal = await findPrincipalBySubject(db, BUILTIN_ISSUER, sub);
  return principal?.kind === "service" && principal.status === "active";
}

// When a client last got a token (oauth_client.last_used_at), written at most
// once a minute per client. Bookkeeping: a failure is logged and never fails
// the issuance.
export async function noteUsed(db: Db, clientId: string | null): Promise<void> {
  if (clientId === null) return;
  try {
    // Never waits: a row another transaction holds (an admin change) is
    // skipped, and the use is recorded by a later token.
    await db.execute(sql`
      update ${oauthClient} set last_used_at = now()
      where ${oauthClient.id} in (
        select ${oauthClient.id} from ${oauthClient}
        where ${oauthClient.clientId} = ${clientId}
          and (${oauthClient.lastUsedAt} is null or ${oauthClient.lastUsedAt} < now() - interval '1 minute')
        for update skip locked)`);
  } catch (err) {
    console.error(`idp: last use of a client not recorded (${(err as { code?: string }).code ?? "error"})`);
  }
}

const JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function signingKid(token: string): string | undefined {
  try {
    return decodeProtectedHeader(token).kid;
  } catch {
    return undefined;
  }
}

// The session row a request's IdP cookie names, its signature checked, with
// better-auth's own refresh off: src/idp/idpSession.ts judges and extends it.
export const sessionLookup = (authServer: AuthServer) => (headers: Headers) =>
  authServer.api.getSession({ headers, query: { disableCookieCache: true, disableRefresh: true } });

export function mountAuthorizationServer(
  app: OpenAPIHono<PrincipalEnv>,
  deps: { db: Db; config: Config; authServer: AuthServer; branding: Branding; documents: MetadataClients },
) {
  const { db, config, authServer, branding, documents } = deps;
  if (!config.idp) throw new Error("the authorization server needs built-in mode");
  // Read per request: issuer and cookies follow the tenant's address
  // (src/tenancy/urls.ts).
  const live = () => config.idp as IdpConfig;
  const cookies = () => idpCookieNames(live().issuer);
  const lookup = sessionLookup(authServer);
  const prefix = config.scopePrefix;
  // The resources a request names, rewritten in place so that the plugin only
  // ever sees API_RESOURCE for the API's second name (src/http/mcpResource.ts).
  const readResources = (params: URLSearchParams): string[] => {
    const resources = canonicalResources(params.getAll("resource"), config.apiResource);
    params.delete("resource");
    for (const name of resources) params.append("resource", name);
    return resources;
  };
  const resourceRule = () => `resource must be ${config.apiResource} or ${mcpResource(config.apiResource)}`;
  // Built once per tenant address, on first use: the plugin's document depends
  // on nothing else that changes. Only the grant types follow the clients
  // registered.
  const discoveries = new Map<string, Promise<Record<string, unknown>>>();
  const document = () => {
    const idp = live();
    let discovery = discoveries.get(idp.issuer);
    if (!discovery) {
      discovery = authServer.api
        .getOpenIdConfig()
        .then((doc) => filterDiscovery(doc as unknown as Record<string, unknown>, idp))
        .catch((err: unknown) => {
          discoveries.delete(idp.issuer);
          throw err;
        });
      discoveries.set(idp.issuer, discovery);
    }
    return discovery;
  };
  const serveDiscovery = async (c: Context) => {
    const doc = await document();
    const grantTypes = await advertisedGrantTypes(db);
    return c.json({ ...doc, grant_types_supported: grantTypes }, 200, { "cache-control": DISCOVERY_CACHE });
  };

  // The token and revoke endpoints answer server clients (no Origin), this
  // server's pages and the browser clients CORS_ORIGINS lists; any other
  // Origin is a page on another site, refused before any work.
  const browserOrigins = () => [new URL(live().issuer).origin, ...config.corsOrigins];
  const originRefused = () =>
    oauthError(400, "invalid_request", "the request's Origin is not this server's or a listed one");

  declareRoute("ALL", "/idp/*");
  for (const route of AUTHORIZATION_SERVER_ROUTES) declareRoute(route.method, route.path, { kind: "public" });

  app.use(
    "/idp/*",
    bodyLimit({
      maxSize: IDP_BODY_MAX,
      onError: () => oauthError(400, "invalid_request", "the request body exceeds 64 KiB"),
    }),
  );

  const company = withCompany(db);
  for (const path of PAGE_PATHS) {
    declareRoute("ALL", path);
    app.use(path, company);
  }

  app.get(DISCOVERY_PATH, (c) => serveDiscovery(c));
  app.get(RFC8414_DISCOVERY_PATH, (c) => serveDiscovery(c));
  // From a cache of a few seconds (src/idp/keys.ts, keySetCache): a burst of
  // requests reads the table once.
  // One cache per tenant address: each tenant publishes its own keys.
  const keySets = new Map<string, ReturnType<typeof keySetCache>>();
  const keys = () => {
    const idp = live();
    let set = keySets.get(idp.issuer);
    if (!set) {
      set = keySetCache(db, idp);
      keySets.set(idp.issuer, set);
    }
    return set;
  };
  app.get(JWKS_PATH, async (c) => c.json({ keys: await keys().get() }, 200, { "cache-control": JWKS_CACHE }));

  // Authorize. With a client and a redirect URI the server can trust, the
  // request must name exactly the API resource, by either of its names (else no
  // token it buys would be a JWT for the API), and its scopes are reduced to those the client may ask
  // for and the server offers; a request left with no API scope is refused.
  // The claims parameter and DPoP binding are not supported, so they are
  // dropped. Anything the plugin can judge without these is left to it: a
  // request it refuses never reaches a client it cannot trust.
  // The same list the plugin is given (src/idp/authServer.ts).
  const offered = new Set<string>([...OIDC_SCOPES, ...supportedScopeNames(prefix)]);
  app.get(AUTHORIZE_PATH, async (c) => {
    if (unwantedPageFetch(c.req.raw.headers)) {
      return errorPage(branding, "forbidden", { detail: "authorize: not a navigation" });
    }
    const url = new URL(c.req.url);
    const params = url.searchParams;
    for (const key of new Set(params.keys())) {
      if (key !== "resource" && params.getAll(key).length > 1) {
        return errorPage(branding, "invalid_request", { detail: `repeated parameter ${key}` });
      }
    }
    // The browser's IdP session, judged before the plugin sees it: a session
    // that is not an IdP session under the IdP cookie name is refused (and the
    // cookie cleared; the database admits none since migration 0029), and one past its idle or absolute lifetime is forwarded as no
    // session at all, so the plugin asks the user to sign in.
    const current = await resolveIdpSession(db, lookup, c.req.raw.headers);
    if (current.state === "refused") {
      return errorPage(branding, "session_invalid", {
        detail: "authorize with a session that is not an IdP session",
        headers: new Headers({ "set-cookie": clearCookie(cookies().session, cookies().secure) }),
      });
    }
    const headers =
      current.state === "none" || current.state === "owed"
        ? withoutCookie(c.req.raw.headers, cookies().session)
        : c.req.raw.headers;
    params.delete("claims");
    params.delete("dpop_jkt");
    // A client known by the address of its document is made or refreshed first.
    const unusable = await documents.prepare(params.get("client_id"));
    if (unusable !== null) return errorPage(branding, unusable.code, { detail: unusable.detail });
    const trusted = await trustedRedirect(db, params.get("client_id"), params.get("redirect_uri"));
    // Judged by the id, not by the row: the document may change between this
    // read and the plugin's own, so what is not trusted here never reaches it.
    if (!trusted && looksLikeMetadataId(params.get("client_id") ?? "")) {
      return errorPage(branding, "invalid_redirect", {
        detail: "authorize: metadata client, disabled or not its address",
      });
    }
    // A client no administrator registered gets no redirect at all before its
    // user's consent; a metadata client's user is asked every time.
    let gated = false;
    if (trusted && isStranger(trusted.client)) {
      // Registration keeps a dynamic client's addresses on one host; a row
      // that does not is refused here too, since its consent is not per host.
      if (trusted.client.kind === "dynamic" && !oneHost(trusted.client.redirectUris)) {
        return errorPage(branding, "invalid_redirect", { detail: "dynamic client on more than one host" });
      }
      gated = !(await mayRedirectTo(
        db,
        trusted.client,
        current.state === "ok" ? current.session.userId : null,
      ));
      if (gated && (params.get("prompt") ?? "").split(" ").includes("none")) {
        return errorPage(branding, "session_invalid", {
          detail: `prompt=none for a ${trusted.client.kind} client before consent`,
        });
      }
      if (trusted.client.kind === "metadata") {
        const prompts = new Set((params.get("prompt") ?? "").split(" ").filter(Boolean));
        params.set("prompt", [...prompts.add("consent")].join(" "));
      }
    }
    const refuse = (error: string, description: string, state: string | null) =>
      trusted && !gated
        ? errorRedirect(trusted.redirectUri, live().issuer, error, description, state)
        : errorPage(branding, errorCodeOf(error), { detail: `authorize: ${error}` });
    if (trusted) {
      const state = params.get("state");
      const resources = readResources(params);
      if (resources.length !== 1 || resources[0] !== config.apiResource) {
        return refuse("invalid_target", resourceRule(), state);
      }
      const allowed = trusted.client.scopes ? new Set(trusted.client.scopes) : offered;
      const kept = splitScope(params.get("scope")).filter((name) => offered.has(name) && allowed.has(name));
      if (!kept.some((name) => !isOidcScope(name))) {
        return refuse("access_denied", "no API scope was requested", state);
      }
      params.set("scope", [...new Set(kept)].join(" "));
    }
    const res = await forward(authServer, c.req.raw, AUTHORIZE_PATH, url.search, undefined, headers);
    if (!gated) return res;
    // The plugin's own answers (an error before any page, say): only to this
    // server's pages.
    const destination = await destinationOf(res);
    if (destination && new URL(destination, live().issuer).origin !== new URL(live().issuer).origin) {
      const error = new URL(destination).searchParams.get("error");
      return errorPage(branding, errorCodeOf(error), {
        detail: `authorize: ${error ?? "redirect"} before consent`,
      });
    }
    return res;
  });

  // The token endpoint. Checked before the plugin sees the request, without
  // consuming anything: a code's account and session are still usable, and a
  // refresh is narrowed to what the account and the client hold now. The
  // token the plugin then mints is checked once more (src/idp/authServer.ts).
  app.post(TOKEN_PATH, async (c) => {
    if (foreignOrigin(c.req.raw.headers, browserOrigins())) return originRefused();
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
    const resources = readResources(params);
    const resourceOk = resources.length === 1 && resources[0] === config.apiResource;
    const grantType = params.get("grant_type");
    if (grantType === "client_credentials" && !resourceOk) {
      return oauthError(400, "invalid_target", resourceRule());
    }
    if (
      (grantType === "authorization_code" || grantType === "refresh_token") &&
      resources.length > 0 &&
      !resourceOk
    ) {
      return oauthError(400, "invalid_target", resourceRule());
    }
    // What a user grant stands on, read before the plugin runs, to confirm the
    // grant once it has been written (src/idp/issuance.ts).
    let grant: UserGrant | null = null;
    if (grantType === "authorization_code") {
      const checked = await checkCode(db, prefix, params.get("code"));
      if (checked.refusal) return oauthError(400, "invalid_grant", checked.refusal);
      grant = checked.grant ?? null;
    }
    if (grantType === "refresh_token") {
      const narrowed = await narrowRefresh(
        db,
        prefix,
        config.apiResource,
        params.get("refresh_token"),
        params.get("scope"),
      );
      if (narrowed.refusal) return oauthError(400, "invalid_grant", narrowed.refusal);
      if (narrowed.elsewhere) params.delete("resource");
      if (narrowed.scope !== undefined) params.set("scope", narrowed.scope);
      grant = narrowed.grant ?? null;
    }
    // Turning IDP_CIMD off, or taking a host off its list, ends what such a
    // client holds as well as new sign-ins.
    if (grant && !documents.usable(grant.client.clientId)) {
      return oauthError(400, "invalid_grant", "the client is no longer allowed");
    }
    const res = await forward(authServer, c.req.raw, TOKEN_PATH, searchOf(c), params.toString());
    if (res.status !== 200) return res;
    const body = (await res.clone().json()) as { access_token?: unknown; refresh_token?: unknown };
    // Every access token is a JWT. Anything else is never handed out.
    if (typeof body.access_token !== "string" || !JWS.test(body.access_token)) {
      console.error("idp: the token endpoint produced an access token that is not a JWT; withheld");
      return oauthError(500, "server_error", "no token could be issued");
    }
    // A service account's token only while its principal is active: principal
    // disable stops new tokens as well as old ones. Nothing is stored for a
    // client-credentials token, so withholding it leaves nothing behind.
    if (grantType === "client_credentials" && !(await serviceActive(db, body.access_token))) {
      return oauthError(400, "unauthorized_client", "the service account is disabled");
    }
    if (grantType === "authorization_code" || grantType === "refresh_token") {
      const issued = typeof body.refresh_token === "string" ? body.refresh_token : null;
      // A user grant the request could not tie to what it stood on is never handed out.
      const stands = grant ? await confirmIssued(db, grant, issued) : false;
      if (!stands) {
        if (!grant && issued) await discardIssued(db, issued);
        return oauthError(400, "invalid_grant", "the authorization is no longer valid");
      }
    }
    // The key set this process serves holds the key that signed it.
    keys().noteSigned(signingKid(body.access_token));
    await noteUsed(db, issuedTo(body.access_token));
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

  app.post(REVOKE_PATH, (c) => {
    if (foreignOrigin(c.req.raw.headers, browserOrigins())) return originRefused();
    return forward(authServer, c.req.raw, REVOKE_PATH, searchOf(c));
  });
  // End-session, its confirmation, the sign-in and consent pages and the
  // error page are the browser's: src/idp/pages.ts.

  // The post-login page: the plugin sends a signed-in user here when the scope
  // rule leaves them nothing (src/idp/authServer.ts, postLogin). The signed
  // request names the client; it gets access_denied at a redirect URI it
  // registered, or the user gets a page.
  app.get(DENIED_PAGE, async (c) => {
    const query = new URL(c.req.url).search.slice(1);
    if (!(await verifyOAuthQueryParams(query, config.authSecret))) {
      return errorPage(branding, "invalid_request", { detail: "denied page: signature" });
    }
    const params = new URLSearchParams(query);
    const trusted = await trustedRedirect(db, params.get("client_id"), params.get("redirect_uri"));
    if (!trusted) return errorPage(branding, "access_denied", { detail: "denied page: no trusted redirect" });
    if (isStranger(trusted.client)) {
      const current = await resolveIdpSession(db, lookup, c.req.raw.headers);
      const userId = current.state === "ok" || current.state === "inactive" ? current.session.userId : null;
      if (!(await mayRedirectTo(db, trusted.client, userId))) {
        return errorPage(branding, "access_denied", {
          detail: "denied page: unregistered client before consent",
        });
      }
    }
    // A page, not a redirect: the sign-in form is answered with a redirect to
    // here, so one from here would still be the form's (leavingPage).
    const address = errorAddress(
      trusted.redirectUri,
      live().issuer,
      "access_denied",
      "the account cannot grant any of the requested scopes",
      params.get("state"),
    );
    return leavingPage(branding, address, []);
  });
}

type UserGrant = Parameters<typeof confirmIssued>[1];

// A code still backed by an active account and a live, unnarrowed session, and
// what its grant stands on. An unknown code is left to the plugin, which
// refuses it.
async function checkCode(
  db: Db,
  prefix: string,
  code: string | null,
): Promise<{ refusal?: string; grant?: UserGrant }> {
  if (!code) return {};
  const [row] = await db
    .select({ value: verification.value, expiresAt: verification.expiresAt })
    .from(verification)
    .where(eq(verification.identifier, hashSecret(code)))
    .limit(1);
  if (!row) return {};
  let json: unknown;
  try {
    json = JSON.parse(row.value);
  } catch {
    return { refusal: "invalid code" };
  }
  const parsed = AuthorizationCodeValue.safeParse(json);
  if (!parsed.success) return { refusal: "invalid code" };
  const client = await clientVersion(db, parsed.data.query.client_id);
  const assessed = await assessUserGrant(db, prefix, {
    userId: parsed.data.userId,
    sessionId: parsed.data.sessionId,
    requested: splitScope(parsed.data.query.scope),
  });
  if (!assessed.ok) return { refusal: "the authorization is no longer valid" };
  // A client that is gone or disabled is left to the plugin, which refuses it;
  // with no grant to confirm, nothing it issued would be handed out.
  if (!client) return {};
  return { grant: { userId: parsed.data.userId, client, anchor: { sessionId: parsed.data.sessionId } } };
}

// A refresh narrowed to the account's entitlement and the client's scopes now:
// the scope parameter the plugin receives. A refresh token already used or
// revoked is left to the plugin, whose replay rule then revokes the family.
async function narrowRefresh(
  db: Db,
  prefix: string,
  apiResource: string,
  token: string | null,
  scope: string | null,
): Promise<{ refusal?: string; elsewhere?: boolean; scope?: string; grant?: UserGrant }> {
  if (!token) return {};
  const tokenHash = hashSecret(token);
  const [row] = await db
    .select({
      userId: oauthRefreshToken.userId,
      clientId: oauthRefreshToken.clientId,
      sessionId: oauthRefreshToken.sessionId,
      scopes: oauthRefreshToken.scopes,
      revoked: oauthRefreshToken.revoked,
      resources: oauthRefreshToken.resources,
    })
    .from(oauthRefreshToken)
    .where(eq(oauthRefreshToken.token, tokenHash))
    .limit(1);
  if (!row) return {};
  // Made while the server had another address. The plugin would say
  // invalid_target, which tells a client to fix its request; invalid_grant
  // tells it to sign in again. A token already used still goes to the plugin,
  // which revokes its family, but without the resource it would stop at.
  const elsewhere = !!row.resources?.length && !row.resources.includes(apiResource);
  if (row.revoked) return { elsewhere };
  if (elsewhere) {
    return { refusal: "the authorization was made for another address of this server" };
  }
  const client = await clientVersion(db, row.clientId);
  const requested = scope === null ? row.scopes : splitScope(scope);
  // A name the token does not hold is passed on for the plugin to refuse.
  const foreign = requested.filter((name) => !row.scopes.includes(name));
  const assessed = await assessUserGrant(db, prefix, {
    userId: row.userId,
    clientId: row.clientId,
    requested: requested.filter((name) => row.scopes.includes(name)),
  });
  if (!assessed.ok || !client) return { refusal: "the authorization is no longer valid" };
  // The session the grant was made in, if it still exists, must be an IdP
  // session (kind "idp", which the database now requires of every session).
  if (row.sessionId && (await notIdpSession(db, row.sessionId))) {
    return { refusal: "the authorization is no longer valid" };
  }
  return {
    scope: [...assessed.grant.scopes, ...foreign].join(" "),
    grant: { userId: row.userId, client, anchor: { refreshTokenHash: tokenHash } },
  };
}

async function notIdpSession(db: Db, sessionId: string): Promise<boolean> {
  const [row] = await db
    .select({ kind: sessionTable.kind })
    .from(sessionTable)
    .where(eq(sessionTable.id, sessionId))
    .limit(1);
  return row !== undefined && row.kind !== IDP_SESSION_KIND;
}
