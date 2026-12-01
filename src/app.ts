import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { mountActions } from "./actions/registry.js";
import { BUILTIN_ISSUER } from "./core/auth/directory.js";
import {
  builtinIssuerVerifier,
  discoveryUrl,
  type IssuerVerifier,
  remoteIssuerVerifier,
} from "./core/auth/issuer.js";
import { toWire } from "./core/auth/prefix.js";
import {
  type IssuerMode,
  type PrincipalEnv,
  requireCaller,
  resolvePrincipal,
  signInRequired,
} from "./core/auth/principal.js";
import { Provisioner } from "./core/auth/provisioning.js";
import { ALL_SCOPES, hasScope } from "./core/auth/scopes.js";
import { RemoteUserinfo } from "./core/auth/userinfo.js";
import "./core/http/builtinRoutes.js";
import { requestClientNetwork, trustedProxySet } from "./core/http/clientAddress.js";
import { cookieOriginGuard } from "./core/http/cookieOrigin.js";
import type { AppDeps } from "./core/http/deps.js";
import { mountDevices } from "./core/http/devices.js";
import { type LimitClass, RateLimiter } from "./core/http/limiter.js";
import { mountPrincipalAdmin } from "./core/http/principals.js";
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
import {
  assertRoutesClassified,
  canManageCredentials,
  classifyRoute,
  credentialDecision,
  declareRoute,
  routeAuthOf,
  UNLISTED_AUTH_METHOD,
} from "./policy/credentials.js";
import { isDeny } from "./policy/types.js";
import { mountSystemRoutes } from "./system/routes.js";

export type { AppDeps };

// The routes of the built-in identity provider (src/idp) are its own, and it
// mounts them in built-in mode only. Their declarations are the core's too
// (src/core/http/builtinRoutes.ts), so external mode answers them as before.

// Public, like sign-in, so it gets the same smaller body cap.
const DEVICE_UNLOCK_PATH = "/v1/devices/:id/unlock";

// Body-limit middleware is registered as ALL. Declared open so boot accepts it.
declareRoute("ALL", "/v1/auth/*", "open");
declareRoute("ALL", DEVICE_UNLOCK_PATH, "open");
declareRoute("ALL", "/v1/*", "open");
// CORS is registered as ALL too, on these paths.
for (const path of CORS_PATHS) declareRoute("ALL", path, "open");

// Sign-in, device unlock, and the other forwarded auth routes read the body
// with no session. One anonymous payload must not exhaust the process.
export const UNAUTHENTICATED_AUTH_BODY_MAX = 64 * 1024;
export const AUTHENTICATED_BODY_MAX = 1024 * 1024;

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
  issuer: z
    .string()
    .nullable()
    .openapi({
      description:
        "The identity provider that issued the access token presented: the external issuer, or the built-in " +
        "one (IDP_ISSUER). Null for a built-in session and for a device.",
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
    if (deps.userinfo) throw new Error("a userinfo source was given but OIDC_ISSUER is not set");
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
  // and the built-in identity provider is not loaded, so none of its account
  // routes (sign-in, sessions, passkeys) exist.
  const external = issuerMode !== null;
  const { builtin } = deps;
  if (external && builtin) {
    throw new Error("the built-in identity provider was given but OIDC_ISSUER is set");
  }
  if (!external && !builtin) {
    throw new Error("built-in mode (OIDC_ISSUER unset) needs the built-in identity provider");
  }
  // Built-in mode: the built-in identity provider's tokens, verified by the same
  // rules as an external issuer's, with its keys read in process.
  const builtinVerifier: IssuerVerifier | null = builtin
    ? (deps.issuerVerifier ?? builtinIssuerVerifier(deps.config, builtin.issuer))
    : null;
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
  mountCors(app, deps.config.corsOrigins, builtin?.exposeHeaders ?? [], builtin?.corsPaths ?? []);
  // The smaller auth cap is registered first, so an anonymous auth body never
  // reaches the wider limit that covers the authenticated routes.
  app.use("/v1/auth/*", limitUnauthenticatedAuthBody());
  app.use(DEVICE_UNLOCK_PATH, limitUnauthenticatedAuthBody());
  app.use("/v1/*", limitAuthenticatedBody());
  app.use("/v1/*", resolvePrincipal(bound, issuerMode, builtinVerifier));
  // A session cookie's write from another site's page is refused on every /v1
  // route but the forwarded /v1/auth/* ones, which keep their own checks.
  app.use("/v1/*", cookieOriginGuard(deps.config));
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
          if (await builtin?.inactiveSession(c.req.raw.headers)) {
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
  builtin?.mountSignIn(app);
  mountSystemRoutes(app, bound, external, builtin?.capabilities ?? []);
  builtin?.mountAccountRoutes(app);
  // Before the module's routes, so a refused request's body is never read.
  limitRoutes(app, deps, builtin?.limitedRoutes ?? []);
  builtin?.mountAuthorizationServer(app);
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
      // The issuer's URL: a built-in token's principal stores a marker instead.
      issuer: p.kind === "token" ? (p.issuer === BUILTIN_ISSUER ? builtinIssuerOf(bound) : p.issuer) : null,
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
    discoveryUrl(bound.config.oidc?.issuer ?? builtinIssuerOf(bound)),
  );
  declareRoute("GET", "/openapi.json", "open", { kind: "public" });
  app.get("/openapi.json", (c) => c.json(openApiDocument));
  assertRoutesClassified(app.routes, builtin?.forwardedRoutes ?? []);
  return app;
}

// The per-network limiter on the routes given (docs/design/rate-limiter.md).
// A refusal is the OAuth endpoints' JSON: 429 temporarily_unavailable with
// Retry-After.
function limitRoutes(
  app: OpenAPIHono<PrincipalEnv>,
  deps: AppDeps,
  routes: readonly { method: "POST"; path: string; limitClass: LimitClass; accepts?: string }[],
) {
  if (!routes.length) return;
  const limiter = deps.limiter ?? new RateLimiter();
  const proxies = trustedProxySet(deps.config.trustedProxies);
  for (const route of routes) {
    app.on(route.method, route.path, async (c, next) => {
      const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
      if (route.accepts !== undefined && type !== route.accepts) return next();
      const taken = limiter.take(route.limitClass, requestClientNetwork(c, proxies));
      if (taken.ok) return next();
      return new Response(JSON.stringify({ error: "temporarily_unavailable" }), {
        status: 429,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
          "retry-after": String(taken.retryAfterSeconds),
        },
      });
    });
  }
}

// IDP_ISSUER in built-in mode, where the app is built with one.
function builtinIssuerOf(deps: AppDeps): string {
  const idp = deps.config.idp;
  if (!idp)
    throw new Error("built-in mode (OIDC_ISSUER unset) needs the built-in identity provider's settings");
  return idp.issuer;
}

function mountCors(
  app: OpenAPIHono<PrincipalEnv>,
  origins: string[] | undefined,
  extra: readonly string[],
  extraPaths: readonly string[],
) {
  // Declared whether or not CORS is on: the paths are the same in every configuration.
  for (const path of extraPaths) declareRoute("ALL", path, "open");
  if (!origins?.length) return;
  // Built-in mode: the identity provider names the headers it adds, such as the
  // new session token better-auth hands back.
  const exposed = extra.length ? [...EXPOSE_HEADERS, ...extra] : EXPOSE_HEADERS;
  const handler = corsFor(origins, exposed);
  for (const path of [...CORS_PATHS, ...extraPaths]) app.use(path, handler);
}
