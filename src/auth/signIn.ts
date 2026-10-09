import { createRoute, type RouteHandler, z } from "@hono/zod-openapi";
import { and, eq, sql } from "drizzle-orm";
import type { Context } from "hono";
import { type ZodIssue, ZodIssueCode } from "zod";
import type { AppDeps } from "../app.js";
import { account, deviceSessions, session as sessionTable, user as userTable } from "../db/schema/index.js";
import { forbidden, Problem, tooManyRequests, unauthorized, validation } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import {
  chargeFailure,
  EMAIL_KEY_MAX,
  resetFailures,
  signInFailureKey,
  USERNAME_KEY_MAX,
  undoCharge,
} from "./accountLimit.js";
import { waitForPasswordWork } from "./passwordWork.js";
import { type Principal, type PrincipalEnv, sessionDeviceId } from "./principal.js";
import { withMintedBy } from "./provenance.js";
import { narrowRoles, ROLES, type Role } from "./roles.js";

// The username plugin tests this on the raw value and rejects before lookup.
// A value that fails it is a 401 or 422, and it must not name an account key.
const LOOKED_UP_USERNAME = new RegExp(`^[a-z0-9._-]{3,${USERNAME_KEY_MAX}}$`);

const Body = z.object({
  username: z.string().min(3).max(64),
  password: z.string().min(1),
  roles: z.array(z.enum(ROLES)).optional(),
});
const Reply = z.object({
  token: z.string(),
  user: z.object({ id: z.string(), username: z.string(), roles: z.array(z.enum(ROLES)) }),
  scopedDown: z.boolean(),
});

export const signInRoute = classifyRoute(
  "open",
  createRoute({
    method: "post",
    path: "/v1/auth/sign-in",
    tags: ["auth"],
    operationId: "auth.signIn",
    request: { body: { content: { "application/json": { schema: Body } } } },
    responses: {
      200: { description: "Signed in", content: { "application/json": { schema: Reply } } },
      403: {
        description: "Password sign-in is disabled",
        content: {
          "application/problem+json": {
            schema: z.object({
              type: z.literal("https://olliefms.org/problems/local-sign-in-disabled"),
              title: z.string(),
              status: z.literal(403),
              detail: z.string(),
            }),
          },
        },
      },
      429: { description: "Too many failed sign-ins for this username" },
      413: {
        description: "Request body exceeds 64 KiB",
        content: {
          "application/problem+json": {
            schema: z.object({
              type: z.literal("https://olliefms.org/problems/payload-too-large"),
              title: z.string(),
              status: z.literal(413),
              detail: z.string(),
            }),
          },
        },
      },
    },
  }),
);

const busy = () => tooManyRequests("Too many failed sign-in attempts; try again later");

export function isPasswordSignIn(method: string, path: string): boolean {
  return (
    method.toUpperCase() === "POST" &&
    (path === "/v1/auth/sign-in" || path === "/v1/auth/sign-in/username" || path === "/v1/auth/sign-in/email")
  );
}

// device_sessions.user_id is the assigned user. A missing row, or a row with
// no user id, has no owner and stamps no one. The column is NOT NULL; the
// null check is the "no assigned user" case.
async function ownedDeviceForSignIn(
  deps: AppDeps,
  principal: Principal,
  signingInUserId: string,
): Promise<string | undefined> {
  if (principal.kind !== "user") return undefined;
  const deviceId = await sessionDeviceId(deps.db, principal.sessionId);
  if (!deviceId) return undefined;
  const [device] = await deps.db
    .select({ userId: deviceSessions.userId })
    .from(deviceSessions)
    .where(eq(deviceSessions.id, deviceId))
    .limit(1);
  const assigned = device?.userId ?? null;
  if (assigned === null || assigned !== signingInUserId) return undefined;
  return deviceId;
}

async function withOwnedDevice<T>(
  deps: AppDeps,
  principal: Principal,
  signingInUserId: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!signingInUserId) return fn();
  const deviceId = await ownedDeviceForSignIn(deps, principal, signingInUserId);
  if (!deviceId) return fn();
  return withMintedBy(deviceId, fn);
}

async function userIdForIdentifier(
  deps: AppDeps,
  field: "username" | "email",
  normalized: string,
): Promise<string | undefined> {
  const where =
    field === "username"
      ? eq(userTable.username, normalized)
      : sql`lower(${userTable.email}) = ${normalized}`;
  const [user] = await deps.db.select({ id: userTable.id }).from(userTable).where(where).limit(1);
  return user?.id;
}

export function localSignInDisabled(): Problem {
  return new Problem(403, "local-sign-in-disabled", "Local Sign-In Disabled", "Password sign-in is disabled");
}

const FORWARDED_SIGN_IN = new Map<string, "username" | "email">([
  ["sign-in/username", "username"],
  ["sign-in/email", "email"],
]);
// better-call's test for a JSON body. Any other body it accepts on those
// routes is a urlencoded form, where a repeated field keeps its last value.
const JSON_TYPE = /^application\/([a-z0-9.+-]*\+)?json/i;

async function forwardedBody(req: Request): Promise<Record<string, unknown> | undefined> {
  const clone = req.clone();
  const json = JSON_TYPE.test(req.headers.get("content-type") ?? "");
  try {
    const body = json ? await clone.json() : Object.fromEntries(await clone.formData());
    if (!body || typeof body !== "object") return undefined;
    return body as Record<string, unknown>;
  } catch {
    // JSON matches the OpenAPI bad-request problem. Form parse failures stay forwarded.
    if (json) throw new Problem(400, "bad-request", "Bad Request", "Malformed JSON in request body");
    return undefined;
  }
}

// Undefined means better-auth will reject the body before it checks a password.
// Those requests must not resolve to an account key.
function countedUsername(body: Record<string, unknown> | undefined): string | undefined {
  const username = body?.username;
  const password = body?.password;
  if (typeof username !== "string" || typeof password !== "string") return undefined;
  return LOOKED_UP_USERNAME.test(username) ? username : undefined;
}

function countedEmail(body: Record<string, unknown> | undefined): string | undefined {
  const email = body?.email;
  const password = body?.password;
  if (typeof email !== "string" || typeof password !== "string") return undefined;
  if (!z.string().email().safeParse(email).success) return undefined;
  const normalized = email.toLowerCase();
  if (normalized.length > EMAIL_KEY_MAX) return undefined;
  return normalized;
}

// min(1) rejects "". The direct route's body schema produces this same issue.
function emptyPasswordProblem(): Problem {
  const issue: ZodIssue = {
    code: ZodIssueCode.too_small,
    minimum: 1,
    type: "string",
    inclusive: true,
    exact: false,
    message: "String must contain at least 1 character(s)",
    path: ["password"],
  };
  return validation([issue]);
}

// A valid address whose lowercased form is longer than 254 characters is a
// validation error and is not charged.
function overlongEmailProblem(email: string): Problem | undefined {
  if (!z.string().email().safeParse(email).success) return undefined;
  const normalized = email.toLowerCase();
  if (normalized.length <= EMAIL_KEY_MAX) return undefined;
  const issue: ZodIssue = {
    code: ZodIssueCode.too_big,
    maximum: EMAIL_KEY_MAX,
    type: "string",
    inclusive: true,
    exact: false,
    message: `String must contain at most ${EMAIL_KEY_MAX} character(s)`,
    path: ["email"],
  };
  return validation([issue]);
}

// The username plugin returns 401 without hashing when the account has no
// password. Unknown names hash once and a wrong password verifies once.
async function hashWhenUsernameHasNoPassword(
  deps: AppDeps,
  username: string,
  password: string,
): Promise<void> {
  const [user] = await deps.db
    .select({ id: userTable.id })
    .from(userTable)
    .where(eq(userTable.username, username))
    .limit(1);
  if (!user) return;
  const [cred] = await deps.db
    .select({ password: account.password })
    .from(account)
    .where(and(eq(account.userId, user.id), eq(account.providerId, "credential")))
    .limit(1);
  if (cred?.password) return;
  const ctx = await deps.auth.$context;
  await ctx.password.hash(password);
}

export async function throttleForwardedSignIn(
  c: Context<PrincipalEnv>,
  deps: AppDeps,
  sub: string,
  forward: () => Promise<Response>,
) {
  const field = FORWARDED_SIGN_IN.get(sub);
  if (!field) return forward();
  if (!deps.config.authLocalSignIn) throw localSignInDisabled();
  const body = await forwardedBody(c.req.raw);
  if (body?.password === "") throw emptyPasswordProblem();
  if (field === "email" && typeof body?.email === "string" && typeof body.password === "string") {
    const overlong = overlongEmailProblem(body.email);
    if (overlong) throw overlong;
  }
  const normalized = field === "username" ? countedUsername(body) : countedEmail(body);
  if (normalized === undefined) return forward();
  const key = signInFailureKey(field, normalized);
  const charge = await chargeFailure(deps.db, key);
  if (!charge.ok) throw busy();
  await waitForPasswordWork();
  if (field === "username" && typeof body?.password === "string") {
    await hashWhenUsernameHasNoPassword(deps, normalized, body.password);
  }
  // No device bearer: nothing to stamp, and no extra user read on the common path.
  const principal = c.get("principal");
  const signingInUserId =
    principal.kind === "user" ? await userIdForIdentifier(deps, field, normalized) : undefined;
  const res = await withOwnedDevice(deps, principal, signingInUserId, () => forward());
  if (!res.ok) {
    if (res.status !== 401) await undoCharge(deps.db, key, charge);
    return res;
  }
  // The password already verified, so this 401 costs the same work as a wrong
  // password. Leave the charge in place and do not return the session.
  if (await identifierInactive(deps, field, normalized)) {
    await deleteForwardedSession(deps, res);
    return invalidForwardedCredentials(field);
  }
  await resetFailures(deps.db, key);
  return res;
}

async function identifierInactive(
  deps: AppDeps,
  field: "username" | "email",
  normalized: string,
): Promise<boolean> {
  const where =
    field === "username"
      ? eq(userTable.username, normalized)
      : sql`lower(${userTable.email}) = ${normalized}`;
  const [user] = await deps.db.select({ status: userTable.status }).from(userTable).where(where).limit(1);
  return user !== undefined && user.status !== "active";
}

async function deleteForwardedSession(deps: AppDeps, res: Response): Promise<void> {
  const body = (await res
    .clone()
    .json()
    .catch(() => null)) as { token?: unknown } | null;
  if (typeof body?.token !== "string" || body.token.length === 0) return;
  await deps.db.delete(sessionTable).where(eq(sessionTable.token, body.token));
}

// Same JSON better-auth returns for a wrong password, so the status is not
// visible in the body. No session cookie and no bearer token.
function invalidForwardedCredentials(field: "username" | "email"): Response {
  const code = field === "username" ? "INVALID_USERNAME_OR_PASSWORD" : "INVALID_EMAIL_OR_PASSWORD";
  const message = field === "username" ? "Invalid username or password" : "Invalid email or password";
  return new Response(JSON.stringify({ message, code }), {
    status: 401,
    headers: { "content-type": "application/json" },
  });
}

export function signInHandler(deps: AppDeps): RouteHandler<typeof signInRoute, PrincipalEnv> {
  return async (c) => {
    if (!deps.config.authLocalSignIn) throw localSignInDisabled();
    const { username, password, roles } = c.req.valid("json");
    if (!LOOKED_UP_USERNAME.test(username)) throw unauthorized("Invalid username or password");
    const [user] = await deps.db.select().from(userTable).where(eq(userTable.username, username)).limit(1);
    const key = signInFailureKey("username", username);
    const charge = await chargeFailure(deps.db, key);
    if (!charge.ok) throw busy();
    let passwordHash: string | null = null;
    if (user) {
      const [cred] = await deps.db
        .select({ password: account.password })
        .from(account)
        .where(and(eq(account.userId, user.id), eq(account.providerId, "credential")))
        .limit(1);
      passwordHash = cred?.password ?? null;
    }
    const ctx = await deps.auth.$context;
    await waitForPasswordWork();
    if (!user || !passwordHash) {
      await ctx.password.hash(password);
      throw unauthorized("Invalid username or password");
    }
    if (!(await ctx.password.verify({ hash: passwordHash, password }))) {
      throw unauthorized("Invalid username or password");
    }
    // Same verify, same 401, and the charge stays. A disabled account must not
    // look faster than a wrong password or clear the limiter row.
    if (user.status !== "active") throw unauthorized("Invalid username or password");
    const narrowed = narrowRoles(user.roles as Role[], roles);
    if ("deny" in narrowed) {
      await undoCharge(deps.db, key, charge);
      throw forbidden("Requested roles are not held by this user");
    }
    const session = await withOwnedDevice(deps, c.get("principal"), user.id, () =>
      ctx.internalAdapter.createSession(user.id),
    );
    if (!session?.token) {
      await undoCharge(deps.db, key, charge);
      throw new Problem(500, "internal", "Internal Server Error", "Failed to create session");
    }
    if (roles !== undefined) {
      await deps.db
        .update(sessionTable)
        .set({ roles: narrowed })
        .where(eq(sessionTable.token, session.token));
    }
    await resetFailures(deps.db, key);
    return c.json({
      token: session.token,
      user: { id: user.id, username, roles: narrowed },
      scopedDown: roles !== undefined,
    });
  };
}
