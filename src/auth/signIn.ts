import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { getConnInfo } from "@hono/node-server/conninfo";
import { createRoute, type RouteHandler, z } from "@hono/zod-openapi";
import { and, eq, sql } from "drizzle-orm";
import type { Context } from "hono";
import type { AppDeps } from "../app.js";
import { account, session as sessionTable, user as userTable } from "../db/schema/index.js";
import { forbidden, Problem, tooManyRequests, unauthorized } from "../http/problems.js";
import { guardOf } from "./inFlight.js";
import type { PrincipalEnv } from "./principal.js";
import { narrowRoles, ROLES, type Role } from "./roles.js";

// Failure budgets for sign-in and unlock. LIMITER.md is the rule for keying,
// refunds, in-flight work, and the store cap.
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

function ipv6Groups(ip: string): number[] | null {
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const parseSide = (part: string): number[] | null => {
    if (part === "") return [];
    const bits = part.split(":");
    const out: number[] = [];
    for (let i = 0; i < bits.length; i++) {
      const bit = bits[i] ?? "";
      if (bit.includes(".")) {
        if (i !== bits.length - 1 || isIP(bit) !== 4) return null;
        const [a, b, c, d] = bit.split(".").map(Number);
        if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
        out.push((a << 8) | b, (c << 8) | d);
      } else if (!/^[0-9a-f]{1,4}$/.test(bit)) return null;
      else out.push(Number.parseInt(bit, 16));
    }
    return out;
  };
  const head = parseSide(halves[0] ?? "");
  const tail = parseSide(halves[1] ?? "");
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...Array<number>(missing).fill(0), ...tail];
}

// IPv4 stays the whole address. IPv6 collapses to the /64 a single network
// hands out. ::ffff:a.b.c.d is that IPv4 address written as IPv6.
export function addressKey(raw: string): string {
  let ip = raw.trim().toLowerCase();
  const zone = ip.indexOf("%");
  if (zone !== -1) ip = ip.slice(0, zone);
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  if (isIP(ip) === 4) return ip;
  if (isIP(ip) !== 6) return "invalid";
  const groups = ipv6Groups(ip);
  if (!groups) return "invalid";
  const mapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff;
  if (mapped) {
    const hi = groups[6] ?? 0;
    const lo = groups[7] ?? 0;
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return `${groups
    .slice(0, 4)
    .map((n) => n.toString(16))
    .join(":")}::/64`;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

// Keys are client-chosen and kept for a whole window, so cap their length.
const cap = (value: string) => value.slice(0, 254).toLowerCase();

// The username plugin tests /^[a-z0-9._-]+$/ and length 3 to 64 on the raw
// value, and rejects before lookup. Folding first would count that rejection
// against the account the folded spelling names. A rejection is not an account key.
const LOOKED_UP_USERNAME = /^[a-z0-9._-]{3,64}$/;

function usernameLimitKey(username: string | undefined): string | undefined {
  return username !== undefined && LOOKED_UP_USERNAME.test(username) ? username : undefined;
}

function emailLimitKey(email: string | undefined): string | undefined {
  if (email === undefined) return undefined;
  const normalized = email.trim().toLowerCase();
  if (
    normalized.length === 0 ||
    normalized.length > 254 ||
    /\s/.test(normalized) ||
    !normalized.includes("@")
  ) {
    return undefined;
  }
  return normalized;
}

async function accountKey(deps: AppDeps, kind: "username" | "email", value: string): Promise<string> {
  if (kind === "username") {
    const [row] = await deps.db
      .select({ id: userTable.id })
      .from(userTable)
      .where(eq(userTable.username, value))
      .limit(1);
    return row ? `acct:${row.id}` : `miss:${sha256(`username:${value}`)}`;
  }
  const [row] = await deps.db
    .select({ id: userTable.id })
    .from(userTable)
    .where(sql`lower(${userTable.email}) = ${value}`)
    .limit(1);
  return row ? `acct:${row.id}` : `miss:${sha256(`email:${value}`)}`;
}

const busy = (scope: "sign-in" | "unlock") =>
  tooManyRequests(`Too many failed ${scope} attempts; try again later`);

// Counts the attempt before the credential is checked, so a full bucket
// refuses even a right one and a burst can't all get in under a limit. The
// caller runs the returned refund once the credential proves right, so only
// failures count. A refused attempt gives back only the slots it just took.
// The address goes first so a blocked one can't keep opening identifier buckets.
export async function throttleFailures(
  c: Context,
  deps: AppDeps,
  scope: "sign-in" | "unlock",
  identifier: string | undefined,
  part: "all" | "address" | "identifier" = "all",
) {
  const ip = addressKey(clientIp(c, deps.config.trustedProxyHops));
  const buckets: [string, number][] = [];
  if (part !== "identifier") buckets.push([`${scope}:ip:${ip}`, IP_LIMIT]);
  if (part !== "address" && identifier !== undefined) {
    const id = cap(identifier);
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
      throw busy(scope);
    }
    counted.push(key);
  }
  return refund;
}

// better-auth sign-in routes that app.ts forwards, and the body field naming the account.
const FORWARDED_SIGN_IN = new Map<string, "username" | "email">([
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
  const spelled = field === "username" ? usernameLimitKey(raw) : emailLimitKey(raw);
  if (spelled === undefined) {
    await throttleFailures(c, deps, "sign-in", undefined, "address");
    return forward();
  }
  const release = await guardOf(deps).acquireHash();
  if (!release) throw busy("sign-in");
  try {
    const key = await accountKey(deps, field, spelled);
    const refund = await throttleFailures(c, deps, "sign-in", key);
    const res = await forward();
    if (res.ok) await refund();
    return res;
  } finally {
    release();
  }
}

export function signInHandler(deps: AppDeps): RouteHandler<typeof signInRoute, PrincipalEnv> {
  return async (c) => {
    const { username, password, roles } = c.req.valid("json");
    const spelled = usernameLimitKey(username);
    if (spelled === undefined) {
      await throttleFailures(c, deps, "sign-in", undefined, "address");
      throw unauthorized("Invalid username or password");
    }
    const release = await guardOf(deps).acquireHash();
    if (!release) throw busy("sign-in");
    try {
      const key = await accountKey(deps, "username", spelled);
      const refund = await throttleFailures(c, deps, "sign-in", key);
      const [user] = await deps.db.select().from(userTable).where(eq(userTable.username, spelled)).limit(1);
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
      if (!user || !passwordHash) {
        await ctx.password.hash(password);
        throw unauthorized("Invalid username or password");
      }
      if (!(await ctx.password.verify({ hash: passwordHash, password }))) {
        throw unauthorized("Invalid username or password");
      }
      const narrowed = narrowRoles(user.roles as Role[], roles);
      if ("deny" in narrowed) {
        await refund();
        throw forbidden("Requested roles are not held by this user");
      }
      const session = await ctx.internalAdapter.createSession(user.id);
      if (!session?.token) {
        throw new Problem(500, "internal", "Internal Server Error", "Failed to create session");
      }
      if (roles !== undefined) {
        await deps.db
          .update(sessionTable)
          .set({ roles: narrowed })
          .where(eq(sessionTable.token, session.token));
      }
      await refund();
      return c.json({
        token: session.token,
        user: { id: user.id, username, roles: narrowed },
        scopedDown: roles !== undefined,
      });
    } finally {
      release();
    }
  };
}
