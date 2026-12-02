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
import type { AppDeps } from "./core/http/deps.js";
import { mountDevices } from "./core/http/devices.js";
import { type LimitClass, RateLimiter } from "./core/http/limiter.js";
import { mountPrincipalAdmin } from "./core/http/principals.js";
import { mountRetired } from "./core/http/retired.js";
import { mountEventRoutes } from "./events/stream.js";
import { CORS_PATHS, corsFor } from "./http/cors.js";
import { annotateScopes } from "./http/openapiScopes.js";
import { notFound, Problem, problemHandler, unauthenticated, validation } from "./http/problems.js";
import { mountNotificationRoutes } from "./notifications/routes.js";
import {
  assertRoutesClassified,
  classifyRoute,
  declareRoute,
  routeAuthFor,
  routeAuthOf,
} from "./policy/credentials.js";
import { mountSystemRoutes } from "./system/routes.js";

export type { AppDeps };

// The routes of the built-in identity provider (src/idp) are its own, and it
// mounts them in built-in mode only. Their declarations are the core's too
// (src/core/http/builtinRoutes.ts), so external mode answers them as before.

// Public: it reads its body with no credential, so it gets a smaller cap.
const DEVICE_UNLOCK_PATH = "/v1/devices/:id/unlock";

// Body-limit middleware is registered as ALL. Declared open so boot accepts it.
declareRoute("ALL", DEVICE_UNLOCK_PATH);
declareRoute("ALL", "/v1/*");
// CORS is registered as ALL too, on these paths.
for (const path of CORS_PATHS) declareRoute("ALL", path);

// Device unlock reads its body with no credential. One anonymous payload must
// not exhaust the process.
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
  expiresAt: z.string().datetime().nullable().openapi({
    description: "When the presented credential expires: an access token's exp or a device bearer's expiry.",
  }),
  issuer: z
    .string()
    .nullable()
    .openapi({
      description:
        "The identity provider that issued the access token presented: the external issuer, or the built-in " +
        "one (IDP_ISSUER). Null for a device.",
    }),
});

const meRoute = classifyRoute(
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
  // routes exist. Built-in mode: only the built-in issuer's tokens and device
  // bearers do.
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
  mountCors(app, deps.config.corsOrigins, builtin?.corsPaths ?? []);
  // Before the body limits and the resolver: a retired path reads nothing.
  mountRetired(app);
  // The smaller unauthenticated cap is registered first, so an anonymous unlock
  // body never reaches the wider limit that covers the authenticated routes.
  app.use(DEVICE_UNLOCK_PATH, limitUnauthenticatedAuthBody());
  app.use("/v1/*", limitAuthenticatedBody());
  app.use("/v1/*", resolvePrincipal(bound, issuerMode, builtinVerifier));
  // A path or method no route declares requires a signed-in caller, then falls
  // through to 404 or 405.
  app.use("/v1/*", async (c, next) => {
    if (routeAuthFor(c.req.method, c.req.path) === undefined && c.get("principal").kind === "anonymous") {
      throw signInRequired(c);
    }
    return next();
  });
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
  mountNotificationRoutes(app, bound);
  mountPrincipalAdmin(app, bound);
  // After every app.openapi call: the document is built once, from what is mounted.
  const openApiDocument = annotateScopes(
    app.getOpenAPI31Document({ openapi: "3.1.0", info: { title: "olliefms", version: deps.version } }),
    routeAuthOf,
    bound.config.scopePrefix,
    discoveryUrl(bound.config.oidc?.issuer ?? builtinIssuerOf(bound)),
  );
  declareRoute("GET", "/openapi.json", { kind: "public" });
  app.get("/openapi.json", (c) => c.json(openApiDocument));
  assertRoutesClassified(app.routes);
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
  extraPaths: readonly string[],
) {
  // Declared whether or not CORS is on: the paths are the same in every configuration.
  for (const path of extraPaths) declareRoute("ALL", path);
  if (!origins?.length) return;
  const handler = corsFor(origins);
  for (const path of [...CORS_PATHS, ...extraPaths]) app.use(path, handler);
}
