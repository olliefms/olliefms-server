import type { OpenAPIHono } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import {
  declareRoute,
  PASSKEY_MANAGEMENT_SUBPATHS,
  type PrincipalEnv,
  UNLISTED_AUTH_METHOD,
} from "../core/auth/public.js";
import { session as sessionTable } from "../db/schema/auth.js";
import { forbidden, notFound } from "../http/problems.js";
import { findActiveAccount } from "./account.js";
import { PASSKEY_ALREADY_REGISTERED, passkeyRegistered } from "./betterAuth.js";
import type { IdpDeps } from "./deps.js";
import { offersForeignSession, sessionUserInactive } from "./session.js";
import { throttleForwardedSignIn } from "./signIn.js";

// better-auth exposes many sub-routes under its own handler (sign-up among
// them), some of which would let a caller mint credentials or accounts the API
// layer never intended to grant.
// Only the sub-paths we actually rely on are forwarded to it; everything
// else falls through to a standard 404.
// Methods are the ones better-auth actually mounts. The wildcard handler
// accepts GET and POST; this list is what the router forwards.
const PUBLIC = { kind: "public" } as const;
const AUTHENTICATED = { kind: "authenticated" } as const;
export const FORWARDED_AUTH_ROUTES = [
  { method: "POST", sub: "sign-in/username", access: "open", auth: PUBLIC },
  { method: "POST", sub: "sign-in/email", access: "open", auth: PUBLIC },
  { method: "POST", sub: "sign-out", access: "open", auth: PUBLIC },
  { method: "GET", sub: "get-session", access: "open", auth: PUBLIC },
  { method: "GET", sub: "passkey/generate-register-options", access: "credential", auth: AUTHENTICATED },
  { method: "POST", sub: "passkey/verify-registration", access: "credential", auth: AUTHENTICATED },
  { method: "GET", sub: "passkey/generate-authenticate-options", access: "open", auth: PUBLIC },
  { method: "POST", sub: "passkey/verify-authentication", access: "open", auth: PUBLIC },
  // Names and dates. Same rule as the other credential-management routes.
  { method: "GET", sub: "passkey/list-user-passkeys", access: "credential", auth: AUTHENTICATED },
  { method: "POST", sub: "passkey/delete-passkey", access: "credential", auth: AUTHENTICATED },
  { method: "POST", sub: "passkey/update-passkey", access: "credential", auth: AUTHENTICATED },
  { method: "GET", sub: "ok", access: "open", auth: PUBLIC },
  { method: "GET", sub: "error", access: "open", auth: PUBLIC },
] as const;

for (const route of FORWARDED_AUTH_ROUTES) {
  declareRoute(route.method, `/v1/auth/${route.sub}`, route.access, route.auth);
}

// Routes that read the caller's better-auth session. An inactive account must
// not pass here even when the session row is still present.
const CALLER_SESSION_SUBPATHS = new Set<string>([
  "get-session",
  "passkey/generate-register-options",
  "passkey/verify-registration",
  ...PASSKEY_MANAGEMENT_SUBPATHS,
]);

const JSON_TYPE = /^application\/([a-z0-9.+-]*\+)?json/i;

// better-auth's verify-registration calls internalAdapter.createSession when
// this field is set. That would mint a full session from a passkey registration.
// Drop the field before the handler.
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
async function refuseInactivePasskeyAuthentication(deps: IdpDeps, res: Response): Promise<Response> {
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
  if (await findActiveAccount(deps.db, userId)) return res;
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

// A registration that raced past the plugin's check into the unique index is
// a 500 from the library: answered as the check answers it.
async function registeredCredentialId(request: Request): Promise<string | null> {
  const body = (await request
    .clone()
    .json()
    .catch(() => null)) as { response?: { id?: unknown } } | null;
  const id = body?.response?.id;
  return typeof id === "string" && id !== "" ? id : null;
}

async function refuseDuplicatePasskey(deps: IdpDeps, id: string | null, res: Response): Promise<Response> {
  if (res.status !== 500 || id === null || !(await passkeyRegistered(deps.db, id))) return res;
  return new Response(
    JSON.stringify({ code: PASSKEY_ALREADY_REGISTERED, message: "This passkey is already registered" }),
    { status: 400, headers: { "content-type": "application/json" } },
  );
}

// The better-auth routes on the allowlist, built-in mode only.
export function mountForwardedAuth(app: OpenAPIHono<PrincipalEnv>, bound: IdpDeps) {
  app.on(["GET", "POST"], "/v1/auth/*", async (c) => {
    // A refused credential (a JWS) never reaches better-auth, nor does a device's
    // or an access token's.
    const authError = c.get("authError");
    if (authError) throw authError;
    const kind = c.get("principal").kind;
    if (kind === "device") throw forbidden("A device credential cannot use account routes");
    // An access token is no session: the account routes are a session's own.
    if (kind === "token") throw forbidden("An access token cannot use account routes");
    const sub = c.req.path.slice("/v1/auth/".length);
    const method = c.req.method.toUpperCase();
    const listed = FORWARDED_AUTH_ROUTES.find((route) => route.sub === sub && route.method === method);
    if (!listed) {
      // HEAD is dispatched to this GET handler with method HEAD. It is not a
      // listed method, so it is not forwarded. The same for POST on a GET sub.
      if (FORWARDED_AUTH_ROUTES.some((route) => route.sub === sub)) throw forbidden(UNLISTED_AUTH_METHOD);
      return notFound(`No route for ${c.req.method} ${c.req.path}`).respond(c);
    }
    // An IdP session is not the legacy instance's: get-session shows nothing
    // and every other route that reads the caller's session refuses, before
    // the legacy instance can read, extend or delete its row.
    if (
      (CALLER_SESSION_SUBPATHS.has(sub) || sub === "sign-out") &&
      (await offersForeignSession(bound.db, c.req.raw.headers))
    ) {
      if (sub === "get-session") return c.json(null);
      throw forbidden("This session belongs to the authorization server");
    }
    if (CALLER_SESSION_SUBPATHS.has(sub)) {
      const session = await bound.auth.api.getSession({ headers: c.req.raw.headers });
      const sessionId = session?.session.id;
      if (sessionId && (await sessionUserInactive(bound.db, sessionId))) {
        if (sub === "get-session") return c.json(null);
        throw forbidden("Credential management requires an active user");
      }
    }
    const request = sub === "passkey/verify-registration" ? await stripCreateSession(c.req.raw) : c.req.raw;
    // Read before the library consumes the body: the credential id a racing
    // duplicate registration is answered by.
    const registering = sub === "passkey/verify-registration" ? await registeredCredentialId(request) : null;
    const res = await throttleForwardedSignIn(c, bound, sub, request, (req) => bound.auth.handler(req));
    if (sub === "passkey/verify-authentication") return refuseInactivePasskeyAuthentication(bound, res);
    if (sub === "passkey/verify-registration") return refuseDuplicatePasskey(bound, registering, res);
    return res;
  });
}
