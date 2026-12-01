import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import { bodyLimit } from "hono/body-limit";
import { mountActions } from "./actions/registry.js";
import type { Config } from "./config.js";
import { shownIssuer } from "./core/auth/directory.js";
import { discoveryUrl, type IssuerVerifier, remoteIssuerVerifier } from "./core/auth/issuer.js";
import { toWire } from "./core/auth/prefix.js";
import {
  type IssuerMode,
  type PrincipalEnv,
  requireCaller,
  resolvePrincipal,
  sessionUserInactive,
  signInRequired,
} from "./core/auth/principal.js";
import { Provisioner } from "./core/auth/provisioning.js";
import { ALL_SCOPES, hasScope } from "./core/auth/scopes.js";
import { RemoteUserinfo, type UserinfoSource } from "./core/auth/userinfo.js";
import { mountDevices } from "./core/http/devices.js";
import { mountPrincipalAdmin } from "./core/http/principals.js";
import type { Db } from "./db/client.js";
import { session as sessionTable } from "./db/schema/index.js";
import type { EventBus } from "./events/stream.js";
import { mountEventRoutes } from "./events/stream.js";
import { CORS_PATHS, corsFor, EXPOSE_HEADERS } from "./http/cors.js";
import { annotateScopes } from "./http/openapiScopes.js";
import {
  forbidden,
  notFound,
  Problem,
  problemHandler,
  unauthenticated,
  validation,
} from "./http/problems.js";
import { findActiveAccount } from "./idp/account.js";
import type { Auth } from "./idp/betterAuth.js";
import { mountUserCredentials } from "./idp/credentials.js";
import { signInHandler, signInRoute, throttleForwardedSignIn } from "./idp/signIn.js";
import {
  assertRoutesClassified,
  canManageCredentials,
  classifyRoute,
  credentialDecision,
  declareRoute,
  PASSKEY_MANAGEMENT_SUBPATHS,
  routeAuthOf,
  UNLISTED_AUTH_METHOD,
} from "./policy/credentials.js";
import { isDeny } from "./policy/types.js";
import { mountSystemRoutes } from "./system/routes.js";

// better-auth exposes many sub-routes under its own handler (sign-up among
// them), some of which would let a caller mint credentials or accounts the API
// layer never intended to grant.
// Only the sub-paths we actually rely on are forwarded to it; everything
// else falls through to a standard 404.
// Methods are the ones better-auth actually mounts. The wildcard handler
// accepts GET and POST; this list is what the router forwards.
const PUBLIC = { kind: "public" } as const;
// Public, like sign-in, so it gets the same smaller body cap.
const DEVICE_UNLOCK_PATH = "/v1/devices/:id/unlock";
const AUTHENTICATED = { kind: "authenticated" } as const;
export const FORWARDED_AUTH_ROUTES = [
  { method: "POST", sub: "sign-in/username", access: "open", auth: PUBLIC },
  { method: "POST", sub: "sign-in/email", access: "open", auth: PUBLIC },
  { method: "POST", sub: "sign-out", access: "open", auth: PUBLIC },
  { method: "GET", sub: "get-session", access: "open", auth: PUBLIC },
  { method: "GET", sub: "passkey/generate-register-options", access: "credential", auth: AUTHENTICATED },
  { method: "POST", sub: "passkey/verify-registration", access: "credential", auth: AUTHENTICATED },
  { method: "GET", sub: "passkey/generate-authenticate-options", access: "open", auth: PUBLIC },
  { method: "POST", sub: "passkey/verify-authentication", access: "open", auth: PUBLIC },
  // Names and dates. Same rule as the other credential-management routes.
  { method: "GET", sub: "passkey/list-user-passkeys", access: "credential", auth: AUTHENTICATED },
  { method: "POST", sub: "passkey/delete-passkey", access: "credential", auth: AUTHENTICATED },
  { method: "POST", sub: "passkey/update-passkey", access: "credential", auth: AUTHENTICATED },
  { method: "GET", sub: "ok", access: "open", auth: PUBLIC },
  { method: "GET", sub: "error", access: "open", auth: PUBLIC },
] as const;

for (const route of FORWARDED_AUTH_ROUTES) {
  declareRoute(route.method, `/v1/auth/${route.sub}`, route.access, route.auth);
}

// Body-limit middleware is registered as ALL. Declared open so boot accepts it.
declareRoute("ALL", "/v1/auth/*", "open");
declareRoute("ALL", DEVICE_UNLOCK_PATH, "open");
declareRoute("ALL", "/v1/*", "open");
// CORS is registered as ALL too, on these paths.
for (const path of CORS_PATHS) declareRoute("ALL", path, "open");

// Routes that read the caller's better-auth session. An inactive account must
// not pass here even when the session row is still present.
const CALLER_SESSION_SUBPATHS = new Set<string>([
  "get-session",
  "passkey/generate-register-options",
  "passkey/verify-registration",
  ...PASSKEY_MANAGEMENT_SUBPATHS,
]);

// Sign-in, device unlock, and the other forwarded auth routes read the body
// with no session. One anonymous payload must not exhaust the process.
export const UNAUTHENTICATED_AUTH_BODY_MAX = 64 * 1024;
export const AUTHENTICATED_BODY_MAX = 1024 * 1024;

const JSON_TYPE = /^application\/([a-z0-9.+-]*\+)?json/i;

function limitUnauthenticatedAuthBody() {
  return bodyLimit({
    maxSize: UNAUTHENTICATED_AUTH_BODY_MAX,
    onError: () => {
      throw new Problem(413, "payload-too-large", "Payload Too Large", "Request body exceeds 64 KiB");
    },
  });
}

function limitAuthenticatedBody() {
  return bodyLimit({
    maxSize: AUTHENTICATED_BODY_MAX,
    onError: () => {
      throw new Problem(413, "payload-too-large", "Payload Too Large", "Request body exceeds 1 MiB");
    },
  });
}

// better-auth's verify-registration calls internalAdapter.createSession when
// this field is set. That would mint a full session from a passkey registration.
// Drop the field before the handler.
export async function stripCreateSession(req: Request): Promise<Request> {
  if (!JSON_TYPE.test(req.headers.get("content-type") ?? "")) return req;
  const text = await req.clone().text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return req;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !("createSession" in parsed)) {
    return req;
  }
  const rest = { ...(parsed as Record<string, unknown>) };
  delete rest.createSession;
  const headers = new Headers(req.headers);
  headers.delete("content-length");
  return new Request(req.url, { method: req.method, headers, body: JSON.stringify(rest) });
}

function authenticationFailed(): Response {
  return new Response(JSON.stringify({ message: "Authentication failed", code: "AUTHENTICATION_FAILED" }), {
    status: 401,
    headers: { "content-type": "application/json" },
  });
}

// verify-authentication always mints a session. A disabled user must not keep it,
// and the body must match a failed authentication, with no session cookie.
async function refuseInactivePasskeyAuthentication(deps: AppDeps, res: Response): Promise<Response> {
  if (!res.ok) return res;
  const body = (await res
    .clone()
    .json()
    .catch(() => null)) as {
    session?: { id?: unknown; token?: unknown; userId?: unknown };
    user?: { id?: unknown };
    token?: unknown;
  } | null;
  const userId =
    typeof body?.user?.id === "string"
      ? body.user.id
      : typeof body?.session?.userId === "string"
        ? body.session.userId
        : undefined;
  if (!userId) return res;
  if (await findActiveAccount(deps.db, userId)) return res;
  const token =
    typeof body?.session?.token === "string"
      ? body.session.token
      : typeof body?.token === "string"
        ? body.token
        : undefined;
  const sessionId = typeof body?.session?.id === "string" ? body.session.id : undefined;
  if (token) await deps.db.delete(sessionTable).where(eq(sessionTable.token, token));
  if (sessionId) await deps.db.delete(sessionTable).where(eq(sessionTable.id, sessionId));
  return authenticationFailed();
}

export type AppDeps = {
  db: Db;
  auth: Auth;
  config: Config;
  version: string;
  driverProfileIdFor: (principalId: string) => Promise<string | null>;
  eventBus: EventBus;
  // SSE keepalive and the principal re-check. Defaults to 25s inside the stream.
  sseHeartbeatMs?: number;
  // External mode only. Defaults to a verifier that fetches the configured
  // issuer's keys. Tests pass one with their own clock.
  issuerVerifier?: IssuerVerifier;
  // External mode only. Defaults to the configured issuer's userinfo endpoint,
  // unless OIDC_USERINFO is off. Tests pass one with a shorter timeout.
  userinfo?: UserinfoSource;
};

const Me = z.object({
  id: z.string().openapi({ description: "The principal id" }),
  username: z.string().optional(),
  displayName: z.string().openapi({
    description: "The principal's display name, set from the username, else the name, else the id",
  }),
  kind: z.enum(["user", "service", "device"]),
  scopes: z.array(z.string()).openapi({
    description:
      "The scopes the caller holds now, with the prefix, in catalog order. A scope without :self also " +
      "satisfies its :self form.",
  }),
  scopePrefix: z.string(),
  scopedDown: z.boolean(),
  driverProfileId: z.string().nullable(),
  truck: z
    .object({ id: z.string() })
    .optional()
    .openapi({ description: "A device only: the truck it belongs to" }),
  roster: z
    .array(z.object({ driverProfileId: z.string() }))
    .optional()
    .openapi({
      description: "A device only: the drivers seated in its truck now. Empty until rosters exist.",
    }),
  expiresAt: z
    .string()
    .datetime()
    .nullable()
    .openapi({
      description:
        "When the presented credential expires: an access token's exp, a device bearer's expiry, or a " +
        "session's expiry. A session's expiry may be extended as it is used.",
    }),
  issuer: z.string().nullable().openapi({
    description:
      "The identity provider that issued the principal. Null for a built-in account and for a device.",
  }),
});

const meRoute = classifyRoute(
  "open",
  createRoute({
    method: "get",
    path: "/v1/me",
    tags: ["auth"],
    operationId: "me",
    description:
      "Who the caller is and what it may do, for any signed-in caller. A convenience for clients that " +
      "decide what to show, never a check: the server enforces every request.",
    middleware: [requireCaller()],
    responses: {
      200: {
        description: "The current principal",
        content: { "application/json": { schema: Me } },
      },
    },
  }),
  { kind: "authenticated" },
);

// The verifier and provisioner for external mode, or null in built-in mode.
// Built when the app is: they fetch nothing until a token arrives, so boot
// never needs the issuer.
function issuerModeFor(deps: AppDeps): IssuerMode | null {
  const { oidc, provisioning, scopePrefix } = deps.config;
  if (!oidc || !provisioning) {
    if (deps.issuerVerifier || deps.userinfo) {
      throw new Error("an issuer verifier or userinfo source was given but OIDC_ISSUER is not set");
    }
    return null;
  }
  const verifier = deps.issuerVerifier ?? remoteIssuerVerifier(oidc, { scopePrefix });
  const userinfo =
    provisioning.userinfo === "off" ? null : (deps.userinfo ?? new RemoteUserinfo({ issuer: oidc.issuer }));
  // Nothing to do under off without a bootstrap subject: every unmapped subject is refused.
  const idle = provisioning.mode === "off" && provisioning.bootstrapSubject === null;
  const provisioner = idle
    ? null
    : new Provisioner({ db: deps.db, issuer: oidc.issuer, settings: provisioning, userinfo });
  return { verifier, provisioner };
}

export function buildApp(deps: AppDeps) {
  const bound = deps;
  const issuerMode = issuerModeFor(deps);
  // External mode: only the issuer's tokens and device bearers authenticate,
  // and the built-in account routes (sign-in, sessions, passkeys) are not
  // mounted. better-auth may exist but is never consulted.
  const external = issuerMode !== null;
  const app = new OpenAPIHono<PrincipalEnv>({
    defaultHook: (result, c) => {
      if (!result.success) return validation(result.error.issues).respond(c);
    },
  });
  app.onError(problemHandler);
  app.notFound((c) => notFound(`No route for ${c.req.method} ${c.req.path}`).respond(c));
  // First, so a preflight is never limited, resolved or guarded, and every
  // later answer, refusals included, carries the headers. None when no origin
  // is listed.
  mountCors(app, deps.config.corsOrigins, external);
  // The smaller auth cap is registered first, so an anonymous auth body never
  // reaches the wider limit that covers the authenticated routes.
  app.use("/v1/auth/*", limitUnauthenticatedAuthBody());
  app.use(DEVICE_UNLOCK_PATH, limitUnauthenticatedAuthBody());
  app.use("/v1/*", limitAuthenticatedBody());
  app.use("/v1/*", resolvePrincipal(bound, issuerMode));
  // Credential routes require a full session. A known auth path whose method
  // is not the one that path declared is refused. An unknown path or method
  // requires a signed-in caller and then falls through to 404 or 405.
  app.use("/v1/*", async (c, next) => {
    const decision = credentialDecision(c.req.method, c.req.path);
    // No credential route is mounted in external mode, and none is consulted.
    if (external && (decision === "refuse" || decision === "guard")) {
      throw notFound(`No route for ${c.req.method} ${c.req.path}`);
    }
    if (decision === "refuse") throw forbidden(UNLISTED_AUTH_METHOD);
    if (decision === "unknown") {
      if (c.get("principal").kind === "anonymous") throw signInRequired(c);
      return next();
    }
    if (decision === "guard") {
      const p = c.get("principal");
      // A refused credential (a JWS in built-in mode) is answered as such and
      // never handed to better-auth below.
      const authError = c.get("authError");
      if (authError) throw authError;
      const verdict = canManageCredentials(p);
      if (isDeny(verdict)) {
        if (p.kind === "anonymous") {
          const session = await bound.auth.api.getSession({ headers: c.req.raw.headers });
          if (session && (await sessionUserInactive(bound.db, session.session.id))) {
            throw forbidden("Credential management requires an active user");
          }
          throw unauthenticated(verdict.deny);
        }
        throw forbidden(verdict.deny);
      }
    }
    return next();
  });
  // After the principal resolver. Body limits stay first.
  if (!external) app.openapi(signInRoute, signInHandler(bound));
  mountSystemRoutes(app, bound, external);
  if (!external) {
    mountUserCredentials(app, bound);
    mountForwardedAuth(app, bound);
  }
  mountDevices(app, bound);
  app.openapi(meRoute, (c) => {
    const p = c.get("principal");
    const caller = c.get("caller");
    if (p.kind === "anonymous" || !caller) throw unauthenticated();
    const { scopePrefix } = bound.config;
    return c.json({
      id: p.principalId,
      ...(caller.username ? { username: caller.username } : {}),
      displayName: p.displayName,
      kind: p.label,
      scopes: ALL_SCOPES.filter((s) => hasScope(p.scopes, s)).map((s) => toWire(s, scopePrefix)),
      scopePrefix,
      scopedDown: p.kind === "user" ? p.scopedDown : false,
      driverProfileId: p.kind === "device" ? null : (p.driverProfileId ?? null),
      expiresAt: caller.expiresAt.toISOString(),
      issuer: p.kind === "token" ? shownIssuer(p.issuer) : null,
      // No roster exists until trucks and rosters do.
      ...(p.kind === "device" ? { truck: { id: p.truckId }, roster: [] } : {}),
    });
  });
  mountActions(app, bound);
  mountEventRoutes(app, bound);
  mountPrincipalAdmin(app, bound);
  // After every app.openapi call: the document is built once, from what is mounted.
  const openApiDocument = annotateScopes(
    app.getOpenAPI31Document({ openapi: "3.1.0", info: { title: "olliefms", version: deps.version } }),
    routeAuthOf,
    bound.config.scopePrefix,
    external && bound.config.oidc ? discoveryUrl(bound.config.oidc.issuer) : undefined,
  );
  declareRoute("GET", "/openapi.json", "open", { kind: "public" });
  app.get("/openapi.json", (c) => c.json(openApiDocument));
  assertRoutesClassified(app.routes, external ? [] : FORWARDED_AUTH_ROUTES);
  return app;
}

function mountCors(app: OpenAPIHono<PrincipalEnv>, origins: string[] | undefined, external: boolean) {
  if (!origins?.length) return;
  // Built-in mode: better-auth hands a new session token back in this header.
  const exposed = external ? EXPOSE_HEADERS : [...EXPOSE_HEADERS, "set-auth-token"];
  const handler = corsFor(origins, exposed);
  for (const path of CORS_PATHS) app.use(path, handler);
}

// The better-auth routes on the allowlist, built-in mode only.
function mountForwardedAuth(app: OpenAPIHono<PrincipalEnv>, bound: AppDeps) {
  app.on(["GET", "POST"], "/v1/auth/*", async (c) => {
    // A refused credential (a JWS) never reaches better-auth, nor does a device's.
    const authError = c.get("authError");
    if (authError) throw authError;
    if (c.get("principal").kind === "device")
      throw forbidden("A device credential cannot use account routes");
    const sub = c.req.path.slice("/v1/auth/".length);
    const method = c.req.method.toUpperCase();
    const listed = FORWARDED_AUTH_ROUTES.find((route) => route.sub === sub && route.method === method);
    if (!listed) {
      // HEAD is dispatched to this GET handler with method HEAD. It is not a
      // listed method, so it is not forwarded. The same for POST on a GET sub.
      if (FORWARDED_AUTH_ROUTES.some((route) => route.sub === sub)) throw forbidden(UNLISTED_AUTH_METHOD);
      return notFound(`No route for ${c.req.method} ${c.req.path}`).respond(c);
    }
    if (CALLER_SESSION_SUBPATHS.has(sub)) {
      const session = await bound.auth.api.getSession({ headers: c.req.raw.headers });
      const sessionId = session?.session.id;
      if (sessionId && (await sessionUserInactive(bound.db, sessionId))) {
        if (sub === "get-session") return c.json(null);
        throw forbidden("Credential management requires an active user");
      }
    }
    const request = sub === "passkey/verify-registration" ? await stripCreateSession(c.req.raw) : c.req.raw;
    const res = await throttleForwardedSignIn(c, bound, sub, () => bound.auth.handler(request));
    if (sub === "passkey/verify-authentication") return refuseInactivePasskeyAuthentication(bound, res);
    return res;
  });
}
