import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { mountActions } from "./actions/registry.js";
import { mountApiKeys } from "./auth/apiKeys.js";
import type { Auth, SessionWriter } from "./auth/betterAuth.js";
import { mountDeviceSessions } from "./auth/deviceSessions.js";
import { type PrincipalEnv, requireUser, resolvePrincipal, sessionDeviceRevoked } from "./auth/principal.js";
import type { Role } from "./auth/roles.js";
import { signInHandler, signInRoute, throttleForwardedSignIn } from "./auth/signIn.js";
import type { Config } from "./config.js";
import type { Db } from "./db/client.js";
import type { EventBus } from "./events/stream.js";
import { mountEventRoutes } from "./events/stream.js";
import { notFound, problemHandler, unauthorized, validation } from "./http/problems.js";
import { mountSystemRoutes } from "./system/routes.js";

// better-auth exposes many sub-routes under its own handler (including
// api-key create/list/delete and sign-up), some of which would let a
// signed-in caller mint credentials the API layer never intended to grant.
// Only the sub-paths we actually rely on are forwarded to it; everything
// else falls through to a standard 404.
const BETTER_AUTH_ALLOWLIST = new Set([
  "sign-in/username",
  "sign-in/email",
  "sign-out",
  "get-session",
  "passkey/generate-register-options",
  "passkey/verify-registration",
  "passkey/generate-authenticate-options",
  "passkey/verify-authentication",
  "passkey/list-user-passkeys",
  "passkey/delete-passkey",
  "passkey/update-passkey",
  "ok",
  "error",
]);

export type AppDeps = {
  db: Db;
  auth: Auth;
  config: Config;
  version: string;
  driverProfileIdFor: (userId: string) => Promise<string | null>;
  issueSession: (
    userId: string,
    roles: Role[] | null,
    store?: SessionWriter,
    deviceSessionId?: string,
  ) => Promise<string>;
  eventBus: EventBus;
};

const meRoute = createRoute({
  method: "get",
  path: "/v1/me",
  tags: ["auth"],
  operationId: "me",
  middleware: [requireUser()],
  responses: {
    200: {
      description: "The current principal",
      content: {
        "application/json": {
          schema: z.object({
            id: z.string(),
            username: z.string().optional(),
            roles: z.array(z.string()),
            scopes: z.array(z.string()),
            scopedDown: z.boolean(),
            driverProfileId: z.string().nullable(),
          }),
        },
      },
    },
  },
});

export function buildApp(deps: AppDeps) {
  const bound = deps;
  const app = new OpenAPIHono<PrincipalEnv>({
    defaultHook: (result, c) => {
      if (!result.success) return validation(result.error.issues).respond(c);
    },
  });
  app.onError(problemHandler);
  app.notFound((c) => notFound(`No route for ${c.req.method} ${c.req.path}`).respond(c));
  app.openapi(signInRoute, signInHandler(bound));
  app.use("/v1/*", resolvePrincipal(bound));
  mountSystemRoutes(app, bound);
  mountDeviceSessions(app, bound);
  mountApiKeys(app, bound);
  app.on(["GET", "POST"], "/v1/auth/*", async (c) => {
    const sub = c.req.path.slice("/v1/auth/".length);
    if (!BETTER_AUTH_ALLOWLIST.has(sub)) {
      return notFound(`No route for ${c.req.method} ${c.req.path}`).respond(c);
    }
    if (sub === "get-session") {
      const res = await bound.auth.handler(c.req.raw);
      const body = (await res
        .clone()
        .json()
        .catch(() => null)) as { session?: { id?: string } } | null;
      const sessionId = body?.session?.id;
      if (sessionId && (await sessionDeviceRevoked(bound.db, sessionId))) return c.json(null);
      return res;
    }
    return throttleForwardedSignIn(c, bound, sub, () => bound.auth.handler(c.req.raw));
  });
  app.openapi(meRoute, (c) => {
    const p = c.get("principal");
    if (p.kind !== "user" && p.kind !== "apikey") throw unauthorized();
    return c.json({
      id: p.userId,
      username: c.get("username"),
      roles: p.roles,
      scopes: p.scopes,
      scopedDown: p.scopedDown,
      driverProfileId: p.driverProfileId ?? null,
    });
  });
  mountActions(app, bound);
  mountEventRoutes(app, bound);
  app.doc31("/openapi.json", { openapi: "3.1.0", info: { title: "olliefms", version: deps.version } });
  return app;
}
