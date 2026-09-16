import { OpenAPIHono } from "@hono/zod-openapi";
import type { Auth } from "./auth/betterAuth.js";
import type { Config } from "./config.js";
import type { Db } from "./db/client.js";
import { notFound, problemHandler, validation } from "./http/problems.js";

export type AppDeps = { db: Db; auth: Auth; config: Config };

export function buildApp(deps: AppDeps) {
  const app = new OpenAPIHono({
    defaultHook: (result, c) => {
      if (!result.success) return validation(result.error.issues).respond(c);
    },
  });
  app.onError(problemHandler);
  app.notFound((c) => notFound(`No route for ${c.req.method} ${c.req.path}`).respond(c));
  app.get("/v1/system/health", (c) => c.json({ status: "ok" }));
  app.on(["GET", "POST"], "/v1/auth/*", (c) => deps.auth.handler(c.req.raw));
  return app;
}
