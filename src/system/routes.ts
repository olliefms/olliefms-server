import { readFileSync } from "node:fs";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { mcpDescriptors } from "../actions/registry.js";
import type { AppDeps } from "../app.js";
import { type PrincipalEnv, requireUser } from "../auth/principal.js";
import { classifyRoute, declareRoute } from "../policy/credentials.js";
import { collectCapabilities } from "./capabilities.js";
import { checkHealth } from "./health.js";

const llms = readFileSync(new URL("../llms.txt", import.meta.url), "utf8");

const versionRoute = classifyRoute(
  "open",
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
            }),
          },
        },
      },
    },
  }),
  { kind: "public" },
);

const healthRoute = classifyRoute(
  "open",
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
  "open",
  createRoute({
    method: "get",
    path: "/v1/system/actions",
    tags: ["system"],
    operationId: "system.actions",
    middleware: [requireUser()],
    responses: {
      200: {
        description: "Registered actions",
        content: { "application/json": { schema: z.object({ actions: z.array(z.unknown()) }) } },
      },
    },
  }),
  { kind: "authenticated" },
);

export function mountSystemRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(versionRoute, (c) =>
    c.json({
      version: deps.version,
      apiMajor: 1,
      capabilities: collectCapabilities(),
      deprecations: [],
      minSdkVersion: "3.0.0",
    }),
  );
  app.openapi(healthRoute, async (c) => {
    const healthy = await checkHealth(deps.db);
    if (!healthy) return c.json({ status: "degraded" as const }, 503);
    return c.json({ status: "ok" as const }, 200);
  });
  app.openapi(actionsRoute, (c) => c.json({ actions: mcpDescriptors() }));
  declareRoute("GET", "/llms.txt", "open", { kind: "public" });
  app.get("/llms.txt", (c) => c.text(llms));
}
