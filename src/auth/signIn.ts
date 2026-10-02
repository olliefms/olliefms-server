import { getConnInfo } from "@hono/node-server/conninfo";
import { createRoute, type RouteHandler, z } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import type { AppDeps } from "../app.js";
import { session as sessionTable } from "../db/schema/index.js";
import { forbidden, tooManyRequests, unauthorized } from "../http/problems.js";
import type { PrincipalEnv } from "./principal.js";
import { narrowRoles, ROLES, type Role } from "./roles.js";

// Failures per window, counted per address, per address and identifier, and
// per identifier from every address. The last is a backstop that one address
// can't reach, so junk from elsewhere can't easily lock the owner out. One
// window length for every bucket keeps MemoryHotState's sweep cheap.
const WINDOW_SECONDS = 15 * 60;
const IP_LIMIT = 30;
const IP_IDENTIFIER_LIMIT = 10;
const IDENTIFIER_LIMIT = 100;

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
    429: { description: "Too many failed sign-ins from this address or for this username" },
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
const cap = (value: string) => value.slice(0, 254).toLowerCase();

// The username plugin tests /^[a-z0-9._-]+$/ and length 3 to 64 on the raw
// value, and rejects before lookup. Folding first would count that rejection
// against the account the folded spelling names. A rejection is not an account key.
const LOOKED_UP_USERNAME = /^[a-z0-9._-]{3,64}$/;

function usernameLimitKey(username: string | undefined): string | undefined {
  return username !== undefined && LOOKED_UP_USERNAME.test(username) ? username : undefined;
}

// Counts the attempt in every bucket before the credential is checked, so a
// full bucket refuses even a right one and a burst can't all get in under a
// limit. The caller runs the returned refund once the credential proves right,
// so only failures count; a refused attempt counts nowhere. The address goes
// first so a blocked one can't keep opening identifier buckets.
export async function throttleFailures(
  c: Context,
  deps: AppDeps,
  scope: "sign-in" | "unlock",
  identifier: string | undefined,
) {
  const ip = cap(clientIp(c, deps.config.trustedProxyHops));
  const buckets: [string, number][] = [[`${scope}:ip:${ip}`, IP_LIMIT]];
  if (identifier !== undefined) {
    const id = cap(identifier);
    // An address has no spaces, so this key can't be split two ways.
    buckets.push(
      [`${scope}:ip-id:${ip} ${id}`, IP_IDENTIFIER_LIMIT],
      [`${scope}:id:${id}`, IDENTIFIER_LIMIT],
    );
  }
  const counted: string[] = [];
  const refund = async () => {
    for (const key of counted) await deps.hotState.refund(key);
  };
  for (const [key, limit] of buckets) {
    if (!(await deps.hotState.rateLimit(key, limit, WINDOW_SECONDS)).allowed) {
      await refund();
      throw tooManyRequests(`Too many failed ${scope} attempts; try again later`);
    }
    counted.push(key);
  }
  return refund;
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

export async function throttleForwardedSignIn(
  c: Context,
  deps: AppDeps,
  sub: string,
  forward: () => Promise<Response>,
) {
  const field = FORWARDED_SIGN_IN.get(sub);
  if (!field) return forward();
  const raw = await forwardedIdentifier(c.req.raw, field);
  const identifier = field === "username" ? usernameLimitKey(raw) : raw;
  const refund = await throttleFailures(c, deps, "sign-in", identifier);
  const res = await forward();
  if (res.ok) await refund();
  return res;
}

export function signInHandler(deps: AppDeps): RouteHandler<typeof signInRoute, PrincipalEnv> {
  return async (c) => {
    const { username, password, roles } = c.req.valid("json");
    const usernameKey = usernameLimitKey(username);
    const refund = await throttleFailures(c, deps, "sign-in", usernameKey);
    if (usernameKey === undefined) throw unauthorized("Invalid username or password");
    const result = await deps.auth.api
      .signInUsername({ body: { username, password }, asResponse: false })
      .catch(() => null);
    if (!result?.token || !result.user) throw unauthorized("Invalid username or password");
    await refund();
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
