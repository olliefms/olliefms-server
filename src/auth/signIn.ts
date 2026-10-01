import { getConnInfo } from "@hono/node-server/conninfo";
import { createRoute, type RouteHandler, z } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import type { AppDeps } from "../app.js";
import { session as sessionTable } from "../db/schema/index.js";
import { forbidden, tooManyRequests, unauthorized } from "../http/problems.js";
import type { PrincipalEnv } from "./principal.js";
import { narrowRoles, ROLES, type Role } from "./roles.js";

// One window length for both buckets keeps MemoryHotState's sweep cheap.
const WINDOW_SECONDS = 15 * 60;
const IP_LIMIT = 30;
const IDENTIFIER_LIMIT = 10;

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

export const signInRoute = createRoute({
  method: "post",
  path: "/v1/auth/sign-in",
  tags: ["auth"],
  operationId: "auth.signIn",
  request: { body: { content: { "application/json": { schema: Body } } } },
  responses: {
    200: { description: "Signed in", content: { "application/json": { schema: Reply } } },
    429: { description: "Too many sign-in attempts from this address or for this username" },
  },
});

// Each trusted proxy appends the address it saw to X-Forwarded-For, so the
// Nth entry from the right is the client as the outermost of N proxies saw it.
// Entries further left are whatever the client sent, and a shorter header
// didn't come through all N, so neither is trusted.
function clientIp(c: Context, trustedProxyHops: number) {
  const peer = getConnInfo(c).remote.address ?? "unknown";
  if (trustedProxyHops === 0) return peer;
  return c.req.header("x-forwarded-for")?.split(",").at(-trustedProxyHops)?.trim() || peer;
}

// Keys are client-chosen and kept for a whole window, so cap their length;
// no IP address, username or email address is longer.
const bucket = (kind: string, value: string) => `sign-in:${kind}:${value.slice(0, 254).toLowerCase()}`;

// Runs before better-auth sees the password, so even a correct one is refused.
// The address goes first so a blocked one can't keep opening identifier buckets.
async function throttleSignIn(c: Context, deps: AppDeps, identifier: string | undefined) {
  const ip = clientIp(c, deps.config.trustedProxyHops);
  const byIp = await deps.hotState.rateLimit(bucket("ip", ip), IP_LIMIT, WINDOW_SECONDS);
  if (!byIp.allowed) throw tooManyRequests("Too many sign-in attempts; try again later");
  if (identifier === undefined) return;
  const byId = await deps.hotState.rateLimit(bucket("id", identifier), IDENTIFIER_LIMIT, WINDOW_SECONDS);
  if (!byId.allowed) throw tooManyRequests("Too many sign-in attempts; try again later");
}

// better-auth sign-in routes that app.ts forwards, and the body field naming the account.
const FORWARDED_SIGN_IN = new Map([
  ["sign-in/username", "username"],
  ["sign-in/email", "email"],
]);
// better-call's test for a JSON body. Any other body it accepts on those
// routes is a urlencoded form, where a repeated field keeps its last value.
const JSON_TYPE = /^application\/([a-z0-9.+-]*\+)?json/i;

// Reads a clone so better-auth still gets the body, and parses it the way
// better-call will, so no body names one account to better-auth and a
// different one to this limiter.
async function forwardedIdentifier(req: Request, field: string) {
  const clone = req.clone();
  try {
    const body = JSON_TYPE.test(req.headers.get("content-type") ?? "")
      ? await clone.json()
      : Object.fromEntries(await clone.formData());
    const value = (body as Record<string, unknown> | null)?.[field];
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

export async function throttleForwardedSignIn(c: Context, deps: AppDeps, sub: string) {
  const field = FORWARDED_SIGN_IN.get(sub);
  if (field) await throttleSignIn(c, deps, await forwardedIdentifier(c.req.raw, field));
}

export function signInHandler(deps: AppDeps): RouteHandler<typeof signInRoute, PrincipalEnv> {
  return async (c) => {
    const { username, password, roles } = c.req.valid("json");
    await throttleSignIn(c, deps, username);
    const result = await deps.auth.api
      .signInUsername({ body: { username, password }, asResponse: false })
      .catch(() => null);
    if (!result?.token || !result.user) throw unauthorized("Invalid username or password");
    const have = (result.user as unknown as { roles: Role[] }).roles;
    const narrowed = narrowRoles(have, roles);
    if ("deny" in narrowed) throw forbidden("Requested roles are not held by this user");
    if (roles !== undefined) {
      await deps.db.update(sessionTable).set({ roles: narrowed }).where(eq(sessionTable.token, result.token));
    }
    return c.json({
      token: result.token,
      user: { id: result.user.id, username, roles: narrowed },
      scopedDown: roles !== undefined,
    });
  };
}
