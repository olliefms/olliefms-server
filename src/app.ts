import { OpenAPIHono } from "@hono/zod-openapi";
import { mountActions } from "./actions/registry.js";
import { mountApiKeys } from "./auth/apiKeys.js";
import type { Auth } from "./auth/betterAuth.js";
import { mountDeviceSessions } from "./auth/deviceSessions.js";
import { type PrincipalEnv, requireUser, resolvePrincipal } from "./auth/principal.js";
import type { Role } from "./auth/roles.js";
import { signInHandler, signInRoute } from "./auth/signIn.js";
import type { Config } from "./config.js";
import type { Db } from "./db/client.js";
import type { EventBus } from "./events/stream.js";
import { mountEventRoutes } from "./events/stream.js";
import type { HotState } from "./hotstate/types.js";
import { notFound, problemHandler, unauthorized, validation } from "./http/problems.js";
import { mountSystemRoutes } from "./system/routes.js";

export type AppDeps = {
  db: Db;
  auth: Auth;
  config: Config;
  version: string;
  driverProfileIdFor: (userId: string) => Promise<string | null>;
  issueSession: (userId: string, roles: Role[] | null) => Promise<string>;
  eventBus: EventBus;
  hotState: HotState;
};

export function buildApp(deps: AppDeps) {
  const app = new OpenAPIHono<PrincipalEnv>({
    defaultHook: (result, c) => {
      if (!result.success) return validation(result.error.issues).respond(c);
    },
  });
  app.onError(problemHandler);
  app.notFound((c) => notFound(`No route for ${c.req.method} ${c.req.path}`).respond(c));
  app.openapi(signInRoute, signInHandler(deps));
  app.use("/v1/*", resolvePrincipal(deps));
  mountSystemRoutes(app, deps);
  mountDeviceSessions(app, deps);
  mountApiKeys(app, deps);
  app.on(["GET", "POST"], "/v1/auth/*", (c) => deps.auth.handler(c.req.raw));
  app.get("/v1/me", requireUser(), (c) => {
    const p = c.get("principal");
    if (p.kind !== "user" && p.kind !== "apikey" && p.kind !== "agent") throw unauthorized();
    return c.json({
      id: p.userId,
      username: c.get("username"),
      roles: p.roles,
      scopes: p.scopes,
      scopedDown: p.kind === "agent" ? false : p.scopedDown,
      driverProfileId: p.driverProfileId ?? null,
    });
  });
  mountActions(app, deps);
  mountEventRoutes(app, deps);
  app.doc31("/openapi.json", { openapi: "3.1.0", info: { title: "olliefms", version: deps.version } });
  return app;
}
