import { readFileSync } from "node:fs";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { mcpDescriptors } from "../actions/registry.js";
import { type PrincipalEnv, requireCaller } from "../core/auth/principal.js";
import type { AppDeps } from "../core/http/deps.js";
import { RESOURCE_METADATA_PATH } from "../http/challenges.js";
import { MCP_PATH, mcpResource } from "../http/mcpResource.js";
import { classifyRoute, declareRoute } from "../policy/credentials.js";
import { collectCapabilities } from "./capabilities.js";
import { checkHealth } from "./health.js";
import { advertisedScopeNames, publishedScopes, SCOPE_STATUSES } from "./scopeList.js";

const llms = readFileSync(new URL("../llms.txt", import.meta.url), "utf8");

const versionRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/system/version",
    tags: ["system"],
    operationId: "system.version",
    responses: {
      200: {
        description: "Server version and capabilities",
        content: {
          "application/json": {
            schema: z.object({
              version: z.string(),
              apiMajor: z.number(),
              capabilities: z.array(z.string()),
              deprecations: z.array(z.string()),
              minSdkVersion: z.string(),
              scopePrefix: z.string().openapi({ description: "The prefix on each name in scopes" }),
              scopes: z
                .array(
                  z.object({
                    name: z.string(),
                    description: z.string(),
                    status: z.enum(SCOPE_STATUSES),
                  }),
                )
                .openapi({
                  description:
                    "The scope catalog. active: a route requires the scope. reserved: no route requires " +
                    "it yet. backlog: no feature is planned.",
                }),
              modules: z
                .array(z.object({ name: z.string(), publisher: z.string(), version: z.string() }))
                .openapi({
                  description:
                    "The modules this server loads (OLLIE_MODULES), enabled or not, in load order. Public, as " +
                    "the OllieFMS Module Exception asks.",
                }),
            }),
          },
        },
      },
    },
  }),
  { kind: "public" },
);

const healthRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/system/health",
    tags: ["system"],
    operationId: "system.health",
    responses: {
      200: {
        description: "Healthy",
        content: { "application/json": { schema: z.object({ status: z.literal("ok") }) } },
      },
      503: {
        description: "Degraded",
        content: { "application/json": { schema: z.object({ status: z.literal("degraded") }) } },
      },
    },
  }),
  { kind: "public" },
);

const actionsRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/system/actions",
    tags: ["system"],
    operationId: "system.actions",
    middleware: [requireCaller()],
    responses: {
      200: {
        description: "Registered actions",
        content: { "application/json": { schema: z.object({ actions: z.array(z.unknown()) }) } },
      },
    },
  }),
  { kind: "authenticated" },
);

// builtinCapabilities are the built-in identity provider's, in built-in mode.
export function mountSystemRoutes(
  app: OpenAPIHono<PrincipalEnv>,
  deps: AppDeps,
  external = false,
  builtinCapabilities: readonly string[] = [],
) {
  const { scopePrefix } = deps.config;
  const scopes = publishedScopes(scopePrefix);
  const modules = (deps.modules?.modules ?? []).map(({ def }) => ({
    name: def.name,
    publisher: def.publisher,
    version: def.version,
  }));
  app.openapi(versionRoute, (c) =>
    c.json({
      version: deps.version,
      apiMajor: 1,
      capabilities: collectCapabilities(external, builtinCapabilities),
      deprecations: [],
      minSdkVersion: "3.0.0",
      scopePrefix,
      scopes,
      modules,
    }),
  );
  app.openapi(healthRoute, async (c) => {
    const healthy = await checkHealth(deps.db);
    if (!healthy) return c.json({ status: "degraded" as const }, 503);
    return c.json({ status: "ok" as const }, 200);
  });
  app.openapi(actionsRoute, (c) => c.json({ actions: mcpDescriptors(deps.config.scopePrefix) }));
  declareRoute("GET", "/llms.txt", { kind: "public" });
  app.get("/llms.txt", (c) => c.text(llms));
  mountResourceMetadata(app, deps);
}

// The protected-resource metadata of RFC 9728: where to get a token for this
// API (the external issuer, or the built-in one), and what to ask for. Like
// /openapi.json it is not in the OpenAPI document. API_RESOURCE is an origin, so
// its document has no path suffix. The one suffixed form is the MCP address's
// (src/http/mcpResource.ts), whose client requires resource to be exactly the
// address its user typed.
function mountResourceMetadata(app: OpenAPIHono<PrincipalEnv>, { config }: AppDeps) {
  if (!(config.oidc?.issuer ?? config.idp?.issuer))
    throw new Error("no issuer to name in the protected-resource metadata");
  // Built per request: the resource and the built-in issuer are the tenant's
  // (src/tenancy/urls.ts).
  const metadata = (resource: string) => ({
    resource,
    authorization_servers: [(config.oidc?.issuer ?? config.idp?.issuer) as string],
    scopes_supported: advertisedScopeNames(config.scopePrefix),
    bearer_methods_supported: ["header"],
  });
  const documents = [
    { path: RESOURCE_METADATA_PATH, resource: () => config.apiResource },
    { path: `${RESOURCE_METADATA_PATH}${MCP_PATH}`, resource: () => mcpResource(config.apiResource) },
  ];
  for (const { path, resource } of documents) {
    declareRoute("GET", path, { kind: "public" });
    app.get(path, (c) => c.json(metadata(resource()), 200, { "cache-control": "public, max-age=300" }));
  }
}
