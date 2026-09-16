import { OpenAPIHono } from "@hono/zod-openapi";
import { notFound, problemHandler, validation } from "./http/problems.js";

export type AppDeps = Record<string, never>;

export function buildApp(_deps: AppDeps) {
  const app = new OpenAPIHono({
    defaultHook: (result, c) => {
      if (!result.success) return validation(result.error.issues).respond(c);
    },
  });
  app.onError(problemHandler);
  app.notFound((c) => notFound(`No route for ${c.req.method} ${c.req.path}`).respond(c));
  app.get("/v1/system/health", (c) => c.json({ status: "ok" }));
  return app;
}
