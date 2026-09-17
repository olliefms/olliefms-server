import { readFileSync } from "node:fs";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { mcpDescriptors } from "../actions/registry.js";
import type { AppDeps } from "../app.js";
import { type PrincipalEnv, requireUser } from "../auth/principal.js";
import { collectCapabilities } from "./capabilities.js";

const llms = readFileSync(new URL("../llms.txt", import.meta.url), "utf8");

export function mountSystemRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.get("/v1/system/version", (c) =>
    c.json({
      version: deps.version,
      apiMajor: 1,
      capabilities: collectCapabilities(),
      deprecations: [],
      minSdkVersion: "3.0.0",
    }),
  );
  app.get("/v1/system/health", (c) => c.json({ status: "ok" }));
  app.get("/v1/system/actions", requireUser(), (c) => c.json({ actions: mcpDescriptors() }));
  app.get("/llms.txt", (c) => c.text(llms));
}
