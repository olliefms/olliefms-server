import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { mountBankRoutes } from "./accounting/bankRoutes.js";
import { mountPayableRoutes } from "./accounting/payableRoutes.js";
import { mountAccountingRoutes } from "./accounting/routes.js";
import { mountActions } from "./actions/registry.js";
import { mountAgentLinkRoutes } from "./agentLinks/routes.js";
import { mountAttentionRoutes } from "./attention/routes.js";
import { mountChromeRoutes } from "./chrome/routes.js";
import { mountPermitBookRoutes } from "./compliance/bookRoutes.js";
import type { Config } from "./config.js";
import { BUILTIN_ISSUER } from "./core/auth/directory.js";
import {
  discoveryUrl,
  remoteIssuerVerifier,
  type TokenVerifier,
  tenantBuiltinVerifier,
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
import { allScopes, hasScope } from "./core/auth/scopes.js";
import { RemoteUserinfo } from "./core/auth/userinfo.js";
import { mountMeRoutes, Preferences, preferencesOf } from "./me/routes.js";
import { mountTabletMeRoutes } from "./me/tabletRoutes.js";
import "./core/http/builtinRoutes.js";
import { mountAssetRoutes } from "./assets/routes.js";
import { seatedNow, truckLabel } from "./assets/store.js";
import { mountBonusRoutes } from "./bonuses/routes.js";
import { mountCarrierStatementRoutes } from "./carrierStatements/routes.js";
import { mountCheckCallRoutes } from "./checkCalls/routes.js";
import { mountCompanyTimeZoneRoutes } from "./company/timeZone.js";
import { mountComplianceRoutes } from "./compliance/routes.js";
import type { BuiltinAccounts, LimitedRoute } from "./core/auth/builtin.js";
import { requestClientNetwork, trustedProxySet } from "./core/http/clientAddress.js";
import type { AppDeps } from "./core/http/deps.js";
import { mountDevicePairing } from "./core/http/devicePairing.js";
import { mountDevices } from "./core/http/devices.js";
import { bucketKey, noteRefusal, RateLimiter } from "./core/http/limiter.js";
import { mountPrincipalAdmin } from "./core/http/principals.js";
import { mountRetired } from "./core/http/retired.js";
import { mountTabletSettings, TabletSettingsView } from "./core/http/tabletSettings.js";
import { mountCustomerRoutes } from "./customers/routes.js";
import { CLOSED_REASONS, DELETE_REASONS } from "./db/schema/tenant.js";
import { demoGate } from "./demo/gate.js";
import {
  DEMO_FILE_BYTES,
  DEMO_FILES,
  DEMO_UPLOAD_BYTES,
  uploadsFull,
  whileUploading,
} from "./demo/visitors.js";
import { blobStoreFor } from "./documents/blobStore.js";
import {
  DOCUMENT_UPLOAD_BODY,
  DOCUMENT_UPLOAD_PATH,
  mountDocumentRoutes,
  UPLOAD_OVERHEAD_BYTES,
} from "./documents/routes.js";
import { mountDriverRoutes } from "./drivers/routes.js";
import { brandShown } from "./email/brand.js";
import { menuColorField, paletteField } from "./email/paletteSchema.js";
import { mountBrandAssets, mountEmailRoutes } from "./email/routes.js";
import { mountEventRoutes } from "./events/stream.js";
import { mountReimbursementRoutes } from "./expenses/reimbursementRoutes.js";
import { mountExpenseRoutes } from "./expenses/routes.js";
import { mountExportRoutes } from "./export/routes.js";
import { mountFacilityRoutes } from "./facilities/routes.js";
import { mountFacilityTipRoutes } from "./facilityTips/routes.js";
import { mountFactoringRoutes } from "./factoring/routes.js";
import { featureGate } from "./features/gate.js";
import { mountFeatureRoutes } from "./features/routes.js";
import { featuresOff, featuresOn } from "./features/store.js";
import { mountFleetRoutes } from "./fleets/routes.js";
import { mountHosRoutes } from "./hos/routes.js";
import { CORS_PATHS, corsFor, foreignOrigin } from "./http/cors.js";
import { DEFAULT_LISTS, listLimits } from "./http/listLimits.js";
import { annotateContract } from "./http/openapiContract.js";
import { annotateFeatures } from "./http/openapiFeatures.js";
import { annotateScopes } from "./http/openapiScopes.js";
import {
  forbidden,
  notFound,
  Problem,
  problemHandler,
  tooManyRequests,
  unauthenticated,
  validation,
} from "./http/problems.js";
import { mountIftaRoutes } from "./ifta/routes.js";
import { mountInvoiceRoutes } from "./invoices/routes.js";
import { mountLeaseRoutes } from "./leases/routes.js";
import { mountLoadRoutes } from "./loads/routes.js";
import { mountMaintenanceRoutes } from "./maintenance/routes.js";
import { mountMinimumPayRoutes } from "./minimumPay/routes.js";
import { mountModuleRoutes } from "./modules/routes.js";
import { refreshAudience } from "./notifications/audience.js";
import { mountNotificationRoutes } from "./notifications/routes.js";
import { mountPayPlanRoutes } from "./payPlans/routes.js";
import { mountPerDiemRoutes } from "./perDiem/routes.js";
import { mountPerformanceRoutes } from "./performance/routes.js";
import {
  assertRoutesClassified,
  classifyRoute,
  declareRoute,
  honoPath,
  routeAuthFor,
  routeAuthOf,
} from "./policy/credentials.js";
import { mountPositionRoutes } from "./positions/routes.js";
import { mountPushRoutes } from "./push/routes.js";
import { mountReceivablesRoutes } from "./receivables/routes.js";
import { mountSafetyRoutes } from "./safety/routes.js";
import { mountScaleTicketRoutes } from "./scaleTickets/routes.js";
import { mountSettlementRoutes } from "./settlements/routes.js";
import { mountSystemRoutes } from "./system/routes.js";
import { closedCompanyGate } from "./tenancy/closed.js";
import { currentTenantId } from "./tenancy/context.js";
import { singleTenant, suspendedGate, tenantMiddleware } from "./tenancy/provider.js";
import { mountTenancyRoutes } from "./tenancy/routes.js";
import { companyShown, demoNow, noteUsed } from "./tenancy/service.js";
import { setInstanceTunablesFrom } from "./tenancy/settings.js";
import { tenantAddressKey, tenantConfig } from "./tenancy/urls.js";
import { mountTerminalRoutes } from "./terminals/routes.js";
import { THEME_BODY_MAX } from "./themes/check.js";
import { THEME_PATH } from "./themes/paths.js";
import { mountThemeFiles, mountThemeRoutes } from "./themes/routes.js";
import { mountTollRoutes } from "./tolls/routes.js";
import {
  mountTrackingRoutes,
  TRACKING_JSON_PATH,
  TRACKING_PAGE_PATH,
  TRACKING_SIGNUP_PATHS,
} from "./tracking/routes.js";
import { mountTripChangeRoutes } from "./trips/changeRoutes.js";
import { mountTripRoutes } from "./trips/routes.js";
import { meterRequests } from "./usage/meter.js";
import { mountUsageRoutes } from "./usage/routes.js";
import { mountV2ImportRoutes, V2_IMPORT_PATHS, V2_MANIFEST_MAX, V2_PART_BODY } from "./v2import/routes.js";
import { PART_MAX } from "./v2import/uploads.js";
import { mountWebhookRoutes } from "./webhooks/routes.js";

export type { AppDeps };

// The routes of the built-in identity provider (src/idp) are its own, and it
// mounts them in built-in mode only. Their declarations are the core's too
// (src/core/http/builtinRoutes.ts), so external mode answers them as before.

// Public: it reads its body with no credential, so it gets a smaller cap.
const DEVICE_UNLOCK_PATH = "/v1/devices/:id/unlock";
// Public too: a one-time pairing code in the body is the credential.
const DEVICE_PAIR_PATH = "/v1/devices/pair";
const DEVICE_PUBLIC_PATHS = [DEVICE_UNLOCK_PATH, DEVICE_PAIR_PATH];

// The browser origins device unlock and pairing answer: this server's and the ones
// CORS_ORIGINS lists. A device sends no Origin; any other Origin is a page on
// another site, refused before any work and charged nothing.
const unlockOrigins = (config: Config) => [new URL(config.publicBaseUrl).origin, ...config.corsOrigins];

// The core's own per-network limited routes (docs/design/rate-limiter.md),
// in both modes. The built-in identity provider declares its own
// (BuiltinAccounts.limitedRoutes); mountRateLimits applies both.
export function coreLimitedRoutes(config: Config): LimitedRoute[] {
  // Read per request: the tenant's own origin (src/tenancy/urls.ts).
  const allowed = () => unlockOrigins(config);
  return [
    {
      method: "POST",
      path: DEVICE_UNLOCK_PATH,
      limitClass: "unlock",
      spends: (req) => !foreignOrigin(req.headers, allowed()),
      refusal: (retryAfterSeconds) =>
        tooManyRequests("Too many unlocks from this client network", retryAfterSeconds).toResponse(),
    },
    {
      method: "POST",
      path: DEVICE_PAIR_PATH,
      limitClass: "pair",
      spends: (req) => !foreignOrigin(req.headers, allowed()),
      refusal: (retryAfterSeconds) =>
        tooManyRequests(
          "Too many pairing codes tried from this client network",
          retryAfterSeconds,
        ).toResponse(),
    },
    // The public tracking page and JSON: guessing tokens is charged as failure.
    ...[TRACKING_PAGE_PATH, TRACKING_JSON_PATH].map(
      (path): LimitedRoute => ({
        method: "GET",
        path,
        limitClass: "tracking",
        failure: {
          limitClass: "tracking-failure",
          failed: async (res) => res.status === 404 || res.status === 410,
        },
        refusal: (retryAfterSeconds) =>
          tooManyRequests("Too many requests from this client network", retryAfterSeconds).toResponse(),
      }),
    ),
    // Signing up for a load's updates: a few an hour per network.
    ...TRACKING_SIGNUP_PATHS.map(
      (path): LimitedRoute => ({
        method: "POST",
        path,
        limitClass: "tracking-signup",
        // A page on another site is refused before any work, charged nothing.
        spends: (req) => !foreignOrigin(req.headers, [new URL(config.publicBaseUrl).origin]),
        refusal: (retryAfterSeconds) =>
          tooManyRequests("Too many sign-ups from this client network", retryAfterSeconds).toResponse(),
      }),
    ),
  ];
}

// Every route the per-network limiter guards in this mode.
export function limitedRoutesFor(
  config: Config,
  builtin: BuiltinAccounts | undefined,
): readonly LimitedRoute[] {
  return [...coreLimitedRoutes(config), ...(builtin?.limitedRoutes ?? [])];
}

// Body-limit middleware is registered as ALL. Declared open so boot accepts it.
for (const path of DEVICE_PUBLIC_PATHS) declareRoute("ALL", path);
declareRoute("ALL", "/track/:token/*");
declareRoute("ALL", "/v1/*");
// The tenant middleware, before everything (src/tenancy/provider.ts).
declareRoute("ALL", "/*");
// CORS is registered as ALL too, on these paths.
for (const path of CORS_PATHS) declareRoute("ALL", path);

// Device unlock and pairing read their body with no credential. One anonymous payload must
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
  const limit = bodyLimit({
    maxSize: AUTHENTICATED_BODY_MAX,
    onError: () => {
      throw new Problem(413, "payload-too-large", "Payload Too Large", "Request body exceeds 1 MiB");
    },
  });
  // A document upload has its own, wider limit (limitDocumentUpload), and so
  // has a v2 export and a theme with its files (limitWide).
  return createMiddleware<PrincipalEnv>(async (c, next) => {
    if (c.req.method === "POST" && c.req.path === DOCUMENT_UPLOAD_PATH) return next();
    if (c.req.method === "PUT" && c.req.path.startsWith(`${V2_IMPORT_PATHS.state}/`)) return next();
    if (c.req.method === "PUT" && c.req.path === THEME_PATH) return next();
    return limit(c, next);
  });
}

const limitWide = (maxBytes: number) =>
  bodyLimit({
    maxSize: maxBytes,
    onError: () => {
      throw new Problem(
        413,
        "payload-too-large",
        "Payload Too Large",
        `Request body exceeds ${maxBytes / (1024 * 1024)} MiB`,
      );
    },
  });

// DOCUMENT_MAX_MB for the files, plus the multipart envelope around them.
function limitDocumentUpload(maxBytes: number) {
  return bodyLimit({
    maxSize: maxBytes + UPLOAD_OVERHEAD_BYTES,
    onError: () => {
      throw new Problem(
        413,
        "payload-too-large",
        "Payload Too Large",
        `The upload exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB (DOCUMENT_MAX_MB)`,
      );
    },
  });
}

const Me = z.object({
  id: z.string().openapi({ description: "The principal id" }),
  username: z.string().optional(),
  displayName: z.string().openapi({
    description: "The principal's display name, the name, else the username, else the id",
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
    .object({ id: z.string(), unitNumber: z.string() })
    .optional()
    .openapi({ description: "A device only: the truck it belongs to" }),
  roster: z
    .array(z.object({ driverProfileId: z.string(), name: z.string() }))
    .optional()
    .openapi({
      description:
        "A device only: the drivers seated in its truck now, in the order they were seated (together: id order).",
    }),
  tablet: TabletSettingsView.optional().openapi({
    description:
      "A device only: the features its company lets it use, and how often it sends its location, on and off " +
      "its charger. Read it again when a request answers tablet-feature-off.",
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
  brand: z
    .object({
      name: z.string(),
      mainColor: z.string().nullable().openapi({
        description: "#rrggbb, as the company chose it; null: the app's own color. Paint with palette",
      }),
      menuColor: menuColorField,
      palette: paletteField,
      logoUrl: z.string().nullable().openapi({
        description: "A path on this server, public; it changes when the logo does. null: no logo",
      }),
    })
    .openapi({ description: "The company, as its apps show it (PATCH /v1/system/brand)" }),
  company: z
    .object({
      status: z.enum(["active", "closed"]).openapi({
        description:
          "closed: only signing in, the export (GET /v1/export, with company:export) and taking a person's or a " +
          "program's access away still work; every other request answers 403 company-closed",
      }),
      closing: z
        .object({
          from: z.string().datetime(),
          reason: z.enum(CLOSED_REASONS),
          recordsKeptUntil: z.string().datetime().nullable(),
          deletion: z
            .object({ after: z.string().datetime(), reason: z.enum(DELETE_REASONS) })
            .nullable()
            .openapi({
              description:
                "Its records are deleted for good on or after this time, unless the account is switched back on " +
                "first. requested: the company asked; year-over: the time they were kept is over. null: not planned",
            }),
        })
        .nullable()
        .openapi({
          description:
            "Only to a caller with company:export or system:admin: when the company closes (from still to come) or closed. " +
            "null: no end is set, or the caller may not know",
        }),
      accountUrl: z
        .string()
        .nullable()
        .openapi({
          description:
            "Only to a caller with system:admin: where the company manages its account with whoever hosts it, " +
            "and switches a closed one back on (ACCOUNT_URL). null: there is no such place",
        }),
    })
    .openapi({ description: "Whether the company's account is open" }),
  features: z.array(z.string()).openapi({
    description:
      "The features the company has switched on, out of those it can switch off (GET /v1/settings/features). " +
      "Show nothing of one that is not here. x-feature on an operation names the one it belongs to; an " +
      "operation without it is always on.",
  }),
  preferences: Preferences.openapi({
    description: "Your time zone, distance unit and language (PATCH /v1/me), and the zone the server uses",
  }),
});

const meRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/me",
    tags: ["auth"],
    operationId: "me.get",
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

export function buildApp(given: AppDeps) {
  // The config as each request's tenant sees it: its base URL stands in for
  // PUBLIC_BASE_URL, and its issuer for IDP_ISSUER (src/tenancy/urls.ts).
  const deps: AppDeps = { ...given, config: tenantConfig(given.config) };
  // The fleet tunables a tenant may override (src/tenancy/settings.ts).
  setInstanceTunablesFrom(deps.config);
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
  // One per tenant address: each tenant's built-in identity provider is its
  // own issuer (src/tenancy/urls.ts).
  const builtinVerifier: TokenVerifier | null = builtin
    ? (deps.issuerVerifier ?? tenantBuiltinVerifier(deps.config, builtin.issuer, tenantAddressKey))
    : null;
  const app = new OpenAPIHono<PrincipalEnv>({
    defaultHook: (result, c) => {
      if (!result.success) return validation(result.error.issues).respond(c);
    },
  });
  app.onError(problemHandler);
  app.notFound((c) => notFound(`No route for ${c.req.method} ${c.req.path}`).respond(c));
  // Before everything: which tenant the request is for. An unknown host is
  // answered 404 with nothing read; everything after runs as the tenant, so
  // every query it makes sees that tenant's rows only.
  app.use("*", tenantMiddleware(deps.db, deps.tenancy ?? singleTenant, builtin?.prepareTenant));
  app.use("*", meterRequests);
  // First, so a preflight is never limited, resolved or guarded, and every
  // later answer, refusals included, carries the headers. None when no origin
  // is listed.
  mountCors(app, deps.config, builtin?.corsPaths ?? []);
  app.use("*", suspendedGate);
  // A closed company's people may sign in and export its records, nothing else.
  app.use("*", closedCompanyGate(deps.db));
  app.use("*", demoGate(deps.db));
  // Before the body limits and the resolver: a retired path reads nothing.
  mountRetired(app);
  // After CORS, so a 429 carries its headers; before every body limit (the
  // module's under /idp included) and the resolver, so a refused request reads
  // no body and verifies no credential.
  mountRateLimits(app, deps, limitedRoutesFor(deps.config, builtin));
  // Whatever RATE_LIMIT says, before the body limit and the resolver.
  app.on("POST", DEVICE_PUBLIC_PATHS, async (c, next) => {
    if (foreignOrigin(c.req.raw.headers, unlockOrigins(deps.config))) {
      throw forbidden("A browser page on another origin may not unlock or pair a device");
    }
    return next();
  });
  // The smaller unauthenticated cap is registered first, so an anonymous unlock
  // body never reaches the wider limit that covers the authenticated routes.
  for (const path of DEVICE_PUBLIC_PATHS) app.use(path, limitUnauthenticatedAuthBody());
  // The public tracking page's forms (sign-up, confirm, unsubscribe) read
  // their bodies with no credential too.
  app.use(`${TRACKING_PAGE_PATH}/*`, limitUnauthenticatedAuthBody());
  app.use("/v1/*", limitAuthenticatedBody());
  app.use("/v1/*", resolvePrincipal(bound, issuerMode, builtinVerifier));
  // After the resolver, unlike the other limits: these hold a whole file in
  // memory, which only a signed-in caller may ask for.
  const signedIn = createMiddleware<PrincipalEnv>(async (c, next) => {
    if (c.get("principal").kind === "anonymous") throw signInRequired(c);
    return next();
  });
  // A visitor's demo holds a few papers, not a stranger's files.
  app.post(DOCUMENT_UPLOAD_PATH, signedIn, async (c, next) => {
    if ((await demoNow(deps.db)) !== "visitor") return next();
    const mb = (bytes: number) => `${bytes / (1024 * 1024)} MB`;
    const coming = Number(c.req.header("content-length"));
    // Without it nobody could tell beforehand whether the file fits.
    if (!c.req.header("content-length") || !Number.isSafeInteger(coming))
      throw new Problem(411, "length-required", "Length Required", "Send a Content-Length");
    if (coming > DEMO_UPLOAD_BYTES + UPLOAD_OVERHEAD_BYTES)
      throw new Problem(
        413,
        "payload-too-large",
        "Payload Too Large",
        `A demo takes files of up to ${mb(DEMO_UPLOAD_BYTES)}.`,
      );
    const upload = await whileUploading(async () => {
      if (await uploadsFull(deps.db, coming))
        throw new Problem(
          403,
          "demo-full",
          "Demo Full",
          `A demo holds ${DEMO_FILES} files and ${mb(DEMO_FILE_BYTES)} at most.`,
        );
      await next();
    });
    if (!upload) throw tooManyRequests("Too many uploads at once in this demo", 5);
  });
  app.post(DOCUMENT_UPLOAD_PATH, limitDocumentUpload(deps.config.documents.maxBytes));
  app.put(V2_IMPORT_PATHS.upload, signedIn, limitWide(V2_MANIFEST_MAX));
  app.put(honoPath(V2_IMPORT_PATHS.part), signedIn, limitWide(PART_MAX));
  app.put(THEME_PATH, signedIn, limitWide(THEME_BODY_MAX));
  mountWriteLimit(app, deps);
  // Whoever uses a visitor's demo keeps it (src/demo/visitors.ts).
  app.use("/v1/*", async (c, next) => {
    const tenant = currentTenantId();
    if (tenant && c.get("principal").kind !== "anonymous" && (await demoNow(deps.db)) === "visitor") {
      c.set("visitorDemo", true);
      await noteUsed(deps.db, tenant);
    }
    return next();
  });
  // Writes to a feature the company switched off.
  app.use("/v1/*", featureGate(deps.db));
  // Last, so that only the list itself is limited, not signing in before it.
  const lists = listLimits(deps.config.lists ?? DEFAULT_LISTS, honoPath);
  app.use("/v1/*", lists.guard);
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
  builtin?.mountAuthorizationServer(app);
  mountDevices(app, bound);
  mountDevicePairing(app, bound);
  mountTabletSettings(app, bound);
  app.openapi(meRoute, async (c) => {
    const p = c.get("principal");
    const caller = c.get("caller");
    if (p.kind === "anonymous" || !caller) throw unauthenticated();
    // Apps read /v1/me on start: it keeps the caller's notification audience
    // record current (src/notifications/audience.ts).
    await refreshAudience(bound.db, p);
    const { scopePrefix } = bound.config;
    return c.json({
      id: p.principalId,
      ...(caller.username ? { username: caller.username } : {}),
      displayName: p.displayName,
      kind: p.label,
      scopes: allScopes()
        .filter((s) => hasScope(p.scopes, s))
        .map((s) => toWire(s, scopePrefix)),
      scopePrefix,
      driverProfileId: p.kind === "device" ? null : (p.driverProfileId ?? null),
      expiresAt: caller.expiresAt.toISOString(),
      // The issuer's URL: a built-in token's principal stores a marker instead.
      issuer: p.kind === "token" ? (p.issuer === BUILTIN_ISSUER ? builtinIssuerOf(bound) : p.issuer) : null,
      preferences: await preferencesOf(bound.db, p),
      brand: await brandShown(bound.db),
      features: featuresOn(await featuresOff(bound.db)),
      company: await companyShown(bound.db, bound.config.accountUrl, p.scopes),
      ...(p.kind === "device"
        ? {
            truck: await truckLabel(bound.db, p.truckId),
            roster: await seatedNow(bound.db, p.truckId),
            tablet: p.tablet,
          }
        : {}),
    });
  });
  mountActions(app, bound);
  mountEventRoutes(app, bound);
  mountNotificationRoutes(app, bound);
  mountPushRoutes(app, bound);
  mountWebhookRoutes(app, bound);
  mountPrincipalAdmin(app, bound);
  mountModuleRoutes(app, bound);
  mountEmailRoutes(app, bound);
  mountThemeRoutes(app, bound);
  mountTenancyRoutes(app, bound);
  mountUsageRoutes(app, bound);
  mountFeatureRoutes(app, bound);
  mountChromeRoutes(app, bound);
  mountBrandAssets(app, bound);
  mountThemeFiles(app, bound);
  mountTrackingRoutes(app, bound);
  mountTerminalRoutes(app, bound);
  mountFleetRoutes(app, bound);
  mountPayPlanRoutes(app, bound);
  mountCompanyTimeZoneRoutes(app, bound);
  mountFacilityRoutes(app, bound);
  mountDriverRoutes(app, bound);
  mountMeRoutes(app, bound);
  mountTabletMeRoutes(app, bound);
  mountAssetRoutes(app, bound);
  mountCustomerRoutes(app, bound);
  mountLoadRoutes(app, bound);
  mountInvoiceRoutes(app, bound);
  mountReceivablesRoutes(app, bound);
  mountCarrierStatementRoutes(app, bound);
  mountFactoringRoutes(app, bound);
  mountExpenseRoutes(app, bound);
  mountReimbursementRoutes(app, bound);
  mountTollRoutes(app, bound);
  mountSettlementRoutes(app, bound);
  mountPerDiemRoutes(app, bound);
  mountMinimumPayRoutes(app, bound);
  mountBonusRoutes(app, bound);
  mountSafetyRoutes(app, bound);
  mountMaintenanceRoutes(app, bound);
  mountComplianceRoutes(app, bound);
  mountLeaseRoutes(app, bound);
  mountIftaRoutes(app, bound);
  mountHosRoutes(app, bound);
  mountScaleTicketRoutes(app, bound);
  mountFacilityTipRoutes(app, bound);
  mountAccountingRoutes(app, bound);
  mountPayableRoutes(app, bound);
  mountBankRoutes(app, bound);
  mountTripRoutes(app, bound);
  mountTripChangeRoutes(app, bound);
  mountAttentionRoutes(app, bound);
  mountPerformanceRoutes(app, bound);
  mountAgentLinkRoutes(app, bound);
  mountCheckCallRoutes(app, bound);
  mountPositionRoutes(app, bound);
  const blobs = deps.blobStore ?? blobStoreFor(deps.config.documents);
  mountDocumentRoutes(app, bound, blobs);
  mountPermitBookRoutes(app, bound, blobs);
  mountExportRoutes(app, bound, blobs);
  mountV2ImportRoutes(app, bound, blobs);
  // After every app.openapi call: the document is built once, from what is mounted.
  const openApiDocument = annotateContract(
    annotateFeatures(
      annotateScopes(
        app.getOpenAPI31Document({ openapi: "3.1.0", info: { title: "olliefms", version: deps.version } }),
        routeAuthOf,
        bound.config.scopePrefix,
        discoveryUrl(bound.config.oidc?.issuer ?? builtinIssuerOf(bound)),
      ),
    ),
    { "documents.create": DOCUMENT_UPLOAD_BODY, "v2Import.sendPart": V2_PART_BODY },
  );
  lists.learn(openApiDocument);
  declareRoute("GET", "/openapi.json", { kind: "public" });
  app.get("/openapi.json", (c) => c.json(openApiDocument));
  assertRoutesClassified(app.routes);
  return app;
}

// The per-network limiter on the routes given (docs/design/rate-limiter.md),
// keyed by client network. RATE_LIMIT=off mounts nothing, whatever limiter was
// given. A request spends at most one token in its class and, after a failure,
// one in its failure class; a refused one spends nothing more and never reaches
// the handler, so it changes no row.
const READS = new Set(["GET", "HEAD", "OPTIONS"]);

// How fast one signed-in caller may write (docs/design/rate-limiter.md). Many
// writes wait on their fleet's one write lock, so a script or a stuck client
// must not take every turn. After the resolver, which says who the caller is;
// before the handler takes any lock.
function mountWriteLimit(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  if (deps.config.rateLimit === "off") return;
  const limiter = deps.limiter ?? new RateLimiter();
  app.use("/v1/*", async (c, next) => {
    const p = c.get("principal");
    if (p.kind === "anonymous") return next();
    const tenant = currentTenantId();
    const reads = READS.has(c.req.method);
    const demo = await demoNow(deps.db);
    if (reads && !demo) return next();
    if (demo === "visitor") {
      const together = reads ? "read-visitor-company" : "write-visitor-company";
      const all = await limiter.take(together, bucketKey(tenant, "all"));
      if (!all.ok) {
        noteRefusal(together);
        throw tooManyRequests(`Too many ${reads ? "reads" : "writes"} in this demo`, all.retryAfterSeconds);
      }
    }
    const limitClass =
      demo === "visitor"
        ? reads
          ? "read-visitor"
          : "write-visitor"
        : demo
          ? reads
            ? "read-demo"
            : "write-demo"
          : p.label === "service"
            ? "write-service"
            : "write";
    const taken = await limiter.take(limitClass, bucketKey(tenant, p.principalId));
    if (taken.ok) return next();
    noteRefusal(limitClass);
    throw tooManyRequests(`Too many ${reads ? "reads" : "writes"} from this caller`, taken.retryAfterSeconds);
  });
}

function mountRateLimits(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps, routes: readonly LimitedRoute[]) {
  if (deps.config.rateLimit === "off" || !routes.length) return;
  const limiter = deps.limiter ?? new RateLimiter();
  const proxies = trustedProxySet(deps.config.trustedProxies, deps.config.trustedProxySecret);
  for (const route of routes) {
    const refuse = (retryAfterSeconds: number) => {
      noteRefusal(route.limitClass);
      return refusalResponse(route, retryAfterSeconds);
    };
    app.on(route.method, route.path, async (c, next) => {
      if (route.spends && !route.spends(c.req.raw)) return next();
      // Per tenant: one fleet's failures never refuse another's users.
      const key = bucketKey(currentTenantId(), requestClientNetwork(c, proxies));
      // Checked, never spent: a network that has failed too often is refused
      // outright. Between this check and the charge below, concurrent failures
      // can slip past it; they are still bounded by the route's own class.
      if (route.failure) {
        const failing = await limiter.peek(route.failure.limitClass, key);
        if (!failing.ok) {
          noteRefusal(route.failure.limitClass);
          return refusalResponse(route, failing.retryAfterSeconds);
        }
      }
      const taken = await limiter.take(route.limitClass, key);
      if (!taken.ok) return refuse(taken.retryAfterSeconds);
      await next();
      // At most one token, and none below empty: the result is ignored.
      if (route.failure && (await route.failure.failed(c.res.clone()))) {
        await limiter.take(route.failure.limitClass, key);
      }
    });
  }
}

// The route's refusal body, as a new response the core owns the headers of.
function refusalResponse(route: LimitedRoute, retryAfterSeconds: number): Response {
  const given = route.refusal
    ? route.refusal(retryAfterSeconds)
    : new Response(JSON.stringify({ error: "temporarily_unavailable" }), {
        headers: { "content-type": "application/json" },
      });
  const headers = new Headers(given.headers);
  headers.set("retry-after", String(retryAfterSeconds));
  headers.set("cache-control", "no-store");
  return new Response(given.body, { status: 429, headers });
}

// IDP_ISSUER in built-in mode, where the app is built with one.
function builtinIssuerOf(deps: AppDeps): string {
  const idp = deps.config.idp;
  if (!idp)
    throw new Error("built-in mode (OIDC_ISSUER unset) needs the built-in identity provider's settings");
  return idp.issuer;
}

function mountCors(app: OpenAPIHono<PrincipalEnv>, config: Config, extraPaths: readonly string[]) {
  // Declared whether or not CORS is on: the paths are the same in every configuration.
  for (const path of extraPaths) declareRoute("ALL", path);
  if (!config.corsOrigins?.length) return;
  const handler = corsFor(() => config.corsOrigins);
  for (const path of [...CORS_PATHS, ...extraPaths]) app.use(path, handler);
}
