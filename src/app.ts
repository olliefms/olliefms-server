import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import { bodyLimit } from "hono/body-limit";
import { mountActions } from "./actions/registry.js";
import { mountApiKeys } from "./auth/apiKeys.js";
import type { Auth, SessionWriter } from "./auth/betterAuth.js";
import { mountDeviceSessions } from "./auth/deviceSessions.js";
import {
  type Principal,
  type PrincipalEnv,
  requireUser,
  resolvePrincipal,
  sessionDeviceBound,
  sessionDeviceId,
  sessionDeviceRevoked,
  sessionUserInactive,
} from "./auth/principal.js";
import type { Role } from "./auth/roles.js";
import { signInHandler, signInRoute, throttleForwardedSignIn } from "./auth/signIn.js";
import type { Config } from "./config.js";
import type { Db } from "./db/client.js";
import { passkey as passkeyTable, session as sessionTable, user as userTable } from "./db/schema/index.js";
import type { EventBus } from "./events/stream.js";
import { mountEventRoutes } from "./events/stream.js";
import { forbidden, notFound, Problem, problemHandler, unauthorized, validation } from "./http/problems.js";
import {
  canManageCredentials,
  credentialDecision,
  PASSKEY_MANAGEMENT_SUBPATHS,
} from "./policy/credentials.js";
import { isDeny } from "./policy/types.js";
import { mountSystemRoutes } from "./system/routes.js";

// better-auth exposes many sub-routes under its own handler (including
// api-key create/list/delete and sign-up), some of which would let a
// signed-in caller mint credentials the API layer never intended to grant.
// Only the sub-paths we actually rely on are forwarded to it; everything
// else falls through to a standard 404.
// Methods are the ones better-auth actually mounts. The wildcard handler
// accepts GET and POST; this list is what the router forwards.
export const FORWARDED_AUTH_ROUTES = [
  { method: "POST", sub: "sign-in/username" },
  { method: "POST", sub: "sign-in/email" },
  { method: "POST", sub: "sign-out" },
  { method: "GET", sub: "get-session" },
  { method: "GET", sub: "passkey/generate-register-options" },
  { method: "POST", sub: "passkey/verify-registration" },
  { method: "GET", sub: "passkey/generate-authenticate-options" },
  { method: "POST", sub: "passkey/verify-authentication" },
  { method: "GET", sub: "passkey/list-user-passkeys" },
  { method: "POST", sub: "passkey/delete-passkey" },
  { method: "POST", sub: "passkey/update-passkey" },
  { method: "GET", sub: "ok" },
  { method: "GET", sub: "error" },
] as const;

const BETTER_AUTH_ALLOWLIST = new Set<string>(FORWARDED_AUTH_ROUTES.map((route) => route.sub));

// Sign-in, unlock, and the other forwarded auth routes read the body with no
// session. One anonymous payload must not exhaust the process.
export const UNAUTHENTICATED_AUTH_BODY_MAX = 64 * 1024;
export const AUTHENTICATED_BODY_MAX = 1024 * 1024;

const JSON_TYPE = /^application\/([a-z0-9.+-]*\+)?json/i;
const PASSKEY_MANAGEMENT = new Set<string>(PASSKEY_MANAGEMENT_SUBPATHS);

function limitUnauthenticatedAuthBody() {
  return bodyLimit({
    maxSize: UNAUTHENTICATED_AUTH_BODY_MAX,
    onError: () => {
      throw new Problem(413, "payload-too-large", "Payload Too Large", "Request body exceeds 64 KiB");
    },
  });
}

function limitAuthenticatedBody() {
  return bodyLimit({
    maxSize: AUTHENTICATED_BODY_MAX,
    onError: () => {
      throw new Problem(413, "payload-too-large", "Payload Too Large", "Request body exceeds 1 MiB");
    },
  });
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

function authenticationFailed(): Response {
  return new Response(JSON.stringify({ message: "Authentication failed", code: "AUTHENTICATION_FAILED" }), {
    status: 401,
    headers: { "content-type": "application/json" },
  });
}

// verify-authentication always mints a session. A disabled user must not keep it,
// and the body must match a failed authentication, with no session cookie.
async function refuseInactivePasskeyAuthentication(deps: AppDeps, res: Response): Promise<Response> {
  if (!res.ok) return res;
  const body = (await res
    .clone()
    .json()
    .catch(() => null)) as {
    session?: { id?: unknown; token?: unknown; userId?: unknown };
    user?: { id?: unknown };
    token?: unknown;
  } | null;
  const userId =
    typeof body?.user?.id === "string"
      ? body.user.id
      : typeof body?.session?.userId === "string"
        ? body.session.userId
        : undefined;
  if (!userId) return res;
  const [row] = await deps.db
    .select({ status: userTable.status })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .limit(1);
  if (row?.status === "active") return res;
  const token =
    typeof body?.session?.token === "string"
      ? body.session.token
      : typeof body?.token === "string"
        ? body.token
        : undefined;
  const sessionId = typeof body?.session?.id === "string" ? body.session.id : undefined;
  if (token) await deps.db.delete(sessionTable).where(eq(sessionTable.token, token));
  if (sessionId) await deps.db.delete(sessionTable).where(eq(sessionTable.id, sessionId));
  return authenticationFailed();
}

async function stampMintedPasskey(deps: AppDeps, principal: Principal, res: Response): Promise<Response> {
  if (!res.ok || principal.kind !== "user") return res;
  const mintedBy = await sessionDeviceId(deps.db, principal.sessionId);
  if (!mintedBy) return res;
  const body = (await res
    .clone()
    .json()
    .catch(() => null)) as { id?: unknown; credentialID?: unknown } | null;
  if (typeof body?.id === "string") {
    await deps.db
      .update(passkeyTable)
      .set({ mintedByDeviceSessionId: mintedBy })
      .where(eq(passkeyTable.id, body.id));
  } else if (typeof body?.credentialID === "string") {
    await deps.db
      .update(passkeyTable)
      .set({ mintedByDeviceSessionId: mintedBy })
      .where(eq(passkeyTable.credentialID, body.credentialID));
  }
  return res;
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
  // The smaller auth cap is registered first, so an anonymous auth body never
  // reaches the wider limit that covers the authenticated routes.
  app.use("/v1/auth/*", limitUnauthenticatedAuthBody());
  app.use("/v1/*", limitAuthenticatedBody());
  app.openapi(signInRoute, signInHandler(bound));
  app.use("/v1/*", resolvePrincipal(bound));
  // One guard for every credential route, registered before those routes
  // mount. An unregistered path that still matches a credential shape is
  // refused here, including a new forwarded passkey route.
  app.use("/v1/*", async (c, next) => {
    const decision = credentialDecision(c.req.method, c.req.path);
    if (decision === "refuse") throw forbidden("Unregistered credential route");
    if (decision === "guard") {
      const p = c.get("principal");
      const deviceBound = p.kind === "user" && (await sessionDeviceBound(bound.db, p.sessionId));
      const verdict = canManageCredentials(p, deviceBound);
      if (isDeny(verdict)) {
        if (p.kind === "anonymous") {
          const session = await bound.auth.api.getSession({ headers: c.req.raw.headers });
          if (session && (await sessionUserInactive(bound.db, session.session.id))) {
            throw forbidden("Credential management requires an active user");
          }
          throw unauthorized(verdict.deny);
        }
        if (p.kind === "device") throw unauthorized(verdict.deny);
        throw forbidden(verdict.deny);
      }
    }
    return next();
  });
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
    if (PASSKEY_MANAGEMENT.has(sub)) {
      const session = await bound.auth.api.getSession({ headers: c.req.raw.headers });
      if (session && (await sessionUserInactive(bound.db, session.session.id))) {
        throw forbidden("Credential management requires an active user");
      }
    }
    const request = sub === "passkey/verify-registration" ? await stripCreateSession(c.req.raw) : c.req.raw;
    const res = await throttleForwardedSignIn(c, bound, sub, () => bound.auth.handler(request));
    if (sub === "passkey/verify-authentication") return refuseInactivePasskeyAuthentication(bound, res);
    if (sub === "passkey/verify-registration") return stampMintedPasskey(bound, c.get("principal"), res);
    return res;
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
