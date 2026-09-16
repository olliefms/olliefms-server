import { OpenAPIHono } from "@hono/zod-openapi";

export type AppDeps = Record<string, never>;

export function buildApp(_deps: AppDeps) {
  const app = new OpenAPIHono();
  app.get("/v1/system/health", (c) => c.json({ status: "ok" }));
  return app;
}
