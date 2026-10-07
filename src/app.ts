import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import { bodyLimit } from "hono/body-limit";
import { mountActions } from "./actions/registry.js";
import { mountApiKeys } from "./auth/apiKeys.js";
import type { Auth, SessionWriter } from "./auth/betterAuth.js";
import { mountDeviceSessions } from "./auth/deviceSessions.js";
import {
  type PrincipalEnv,
  requireUser,
  resolvePrincipal,
  sessionDeviceRevoked,
  sessionUserInactive,
} from "./auth/principal.js";
import type { Role } from "./auth/roles.js";
import { signInHandler, signInRoute, throttleForwardedSignIn } from "./auth/signIn.js";
import type { Config } from "./config.js";
import type { Db } from "./db/client.js";
import { session as sessionTable } from "./db/schema/index.js";
import type { EventBus } from "./events/stream.js";
import { mountEventRoutes } from "./events/stream.js";
import { forbidden, notFound, Problem, problemHandler, unauthorized, validation } from "./http/problems.js";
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

// Registration from a narrowed or device-unlocked session lets verify-registration
// (createSession) and a later passkey sign-in mint an unscoped session that
// device revoke does not own. Only a full user session, not tied to a device,
// may register.
const PASSKEY_REGISTRATION = new Set(["passkey/generate-register-options", "passkey/verify-registration"]);

// Sign-in, unlock, and the other forwarded auth routes read the body with no
// session. One anonymous payload must not exhaust the process.
export const UNAUTHENTICATED_AUTH_BODY_MAX = 64 * 1024;

const JSON_TYPE = /^application\/([a-z0-9.+-]*\+)?json/i;

function limitUnauthenticatedAuthBody() {
  return bodyLimit({
    maxSize: UNAUTHENTICATED_AUTH_BODY_MAX,
    onError: () => {
      throw new Problem(413, "payload-too-large", "Payload Too Large", "Request body exceeds 64 KiB");
    },
  });
}

async function deviceBoundSession(db: Db, sessionId: string): Promise<boolean> {
  const [row] = await db
    .select({ deviceSessionId: sessionTable.deviceSessionId })
    .from(sessionTable)
    .where(eq(sessionTable.id, sessionId));
  return row?.deviceSessionId != null;
}

// better-auth's verify-registration calls internalAdapter.createSession when
// this field is set. That session has no roles and no device, so it is a full
// session that survives device revoke. Drop the field before the handler.
export async function stripCreateSession(req: Request): Promise<Request> {
  if (!JSON_TYPE.test(req.headers.get("content-type") ?? "")) return req;
  const text = await req.clone().text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return req;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !("createSession" in parsed)) {
    return req;
  }
  const rest = { ...(parsed as Record<string, unknown>) };
  delete rest.createSession;
  const headers = new Headers(req.headers);
  headers.delete("content-length");
  return new Request(req.url, { method: req.method, headers, body: JSON.stringify(rest) });
}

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
  app.use("/v1/auth/*", limitUnauthenticatedAuthBody());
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
      if (sessionId && (await sessionUserInactive(bound.db, sessionId))) return c.json(null);
      return res;
    }
    if (PASSKEY_REGISTRATION.has(sub)) {
      const p = c.get("principal");
      if (p.kind !== "user" || p.scopedDown || (await deviceBoundSession(bound.db, p.sessionId))) {
        throw forbidden("Passkey registration requires a full user session");
      }
    }
    const request = sub === "passkey/verify-registration" ? await stripCreateSession(c.req.raw) : c.req.raw;
    return throttleForwardedSignIn(c, bound, sub, () => bound.auth.handler(request));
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
