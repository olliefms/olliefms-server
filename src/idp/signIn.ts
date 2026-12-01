import { createRoute, type RouteHandler, z } from "@hono/zod-openapi";
import { and, eq, sql } from "drizzle-orm";
import type { Context } from "hono";
import {
  ALL_SCOPES,
  classifyRoute,
  type PrincipalEnv,
  requestClientNetwork,
  type Scope,
} from "../core/auth/public.js";
import { account, session as sessionTable, user as userTable } from "../db/schema/auth.js";
import { credentialsRejected, forbidden, Problem, tooManyRequests, validation } from "../http/problems.js";
import { findActiveAccount } from "./account.js";
import {
  afterCharge,
  chargeSignIn,
  EMAIL_KEY_MAX,
  resetSignIn,
  signInFailureKey,
  signInKeys,
  USERNAME_KEY_MAX,
  undoSignIn,
} from "./accountLimit.js";
import type { IdpDeps } from "./deps.js";
import { waitForPasswordWork } from "./passwordWork.js";
import { entitledScopes, narrowScopes } from "./roles.js";

// The username plugin tests this on the raw value and rejects before lookup.
// A value that fails it is a 401 or 422, and it must not name an account key.
const LOOKED_UP_USERNAME = new RegExp(`^[a-z0-9._-]{3,${USERNAME_KEY_MAX}}$`);

const ScopeName = z.enum(ALL_SCOPES as [Scope, ...Scope[]]);
// Strict, because leaving scopes out means an unnarrowed session. A body that
// asks for less under another name must be refused, not ignored.
const Body = z
  .object({
    username: z.string().min(3).max(64),
    password: z.string().min(1),
    scopes: z.array(ScopeName).optional(),
  })
  .strict();
const Reply = z.object({
  token: z.string(),
  user: z.object({ id: z.string(), username: z.string(), scopes: z.array(ScopeName) }),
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
  { kind: "public" },
);

const busy = () => tooManyRequests("Too many failed sign-in attempts; try again later");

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

// The bodies better-auth 1.7.29 accepts on the forwarded routes: the username
// plugin's sign-in/username schema and the core sign-in/email schema, field for
// field. A body that fails one of these fails the library's own validation
// before any password work, so it is forwarded uncharged; one that passes is
// forwarded rebuilt from these fields alone, so the library never sees, or acts
// on, a field that was not checked here.
const ForwardedUsername = z.object({
  username: z.string(),
  password: z.string(),
  rememberMe: z.boolean().optional(),
  callbackURL: z.string().optional(),
});
const ForwardedEmail = z.object({
  email: z.string(),
  password: z.string(),
  callbackURL: z.string().optional(),
  rememberMe: z.boolean().optional(),
});

type Accepted = { normalized: string; body: Record<string, unknown> };

// The identifier to count and the body to forward, or undefined when the
// library would refuse the body before it checks a password: a shape it does
// not accept, a username its validator refuses, an address it does not take,
// or a password longer than its maximum. Those requests are forwarded as they
// are, uncharged, and must not resolve to an account key. A callbackURL that
// is not a trusted origin is answered as the library answers it, uncharged.
async function acceptedBody(
  deps: IdpDeps,
  field: "username" | "email",
  raw: Record<string, unknown> | undefined,
): Promise<Accepted | "untrusted-callback" | undefined> {
  const parsed = (field === "username" ? ForwardedUsername : ForwardedEmail).safeParse(raw ?? {});
  if (!parsed.success) return undefined;
  const body = parsed.data as z.infer<typeof ForwardedUsername> | z.infer<typeof ForwardedEmail>;
  const ctx = await deps.auth.$context;
  if (body.password.length > ctx.password.config.maxPasswordLength) return undefined;
  // Refused here, not forwarded: the library's own check of it is off in a test
  // environment (and wherever disableOriginCheck is set), and then it would
  // check the password of a body this function did not charge.
  if (body.callbackURL && !ctx.isTrustedOrigin(body.callbackURL, { allowRelativePaths: true })) {
    return "untrusted-callback";
  }
  let normalized: string;
  if ("username" in body) {
    if (!LOOKED_UP_USERNAME.test(body.username)) return undefined;
    normalized = body.username;
  } else {
    if (!z.string().email().safeParse(body.email).success) return undefined;
    normalized = body.email.toLowerCase();
    if (normalized.length > EMAIL_KEY_MAX) return undefined;
  }
  return { normalized, body: { ...body } };
}

// The request the library gets for an accepted body: the same URL and headers,
// the checked fields only, as JSON.
function rebuilt(req: Request, body: Record<string, unknown>): Request {
  const headers = new Headers(req.headers);
  headers.delete("content-length");
  headers.set("content-type", "application/json");
  return new Request(req.url, { method: req.method, headers, body: JSON.stringify(body) });
}

// The issue a schema reports for one field, so these problems match what a
// body schema on the direct route reports for the same value.
function fieldIssues(field: string, schema: z.ZodType, value: unknown) {
  const result = z.object({ [field]: schema }).safeParse({ [field]: value });
  return result.success ? [] : result.error.issues;
}

// min(1) rejects "". The direct route's body schema produces this same issue.
function emptyPasswordProblem(): Problem {
  return validation(fieldIssues("password", Body.shape.password, ""));
}

// A valid address whose lowercased form is longer than 254 characters is a
// validation error and is not charged.
function overlongEmailProblem(email: string): Problem | undefined {
  if (!z.string().email().safeParse(email).success) return undefined;
  const normalized = email.toLowerCase();
  if (normalized.length <= EMAIL_KEY_MAX) return undefined;
  return validation(fieldIssues("email", z.string().max(EMAIL_KEY_MAX), normalized));
}

// The username plugin returns 401 without hashing when the account has no
// password. Unknown names hash once and a wrong password verifies once.
async function hashWhenUsernameHasNoPassword(
  deps: IdpDeps,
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
  deps: IdpDeps,
  sub: string,
  request: Request,
  forward: (req: Request) => Promise<Response>,
) {
  const field = FORWARDED_SIGN_IN.get(sub);
  if (!field) return forward(request);
  if (!deps.config.authLocalSignIn) throw localSignInDisabled();
  const body = await forwardedBody(request);
  if (body?.password === "") throw emptyPasswordProblem();
  if (field === "email" && typeof body?.email === "string" && typeof body.password === "string") {
    const overlong = overlongEmailProblem(body.email);
    if (overlong) throw overlong;
  }
  const accepted = await acceptedBody(deps, field, body);
  if (accepted === undefined) return forward(request);
  if (accepted === "untrusted-callback") return untrustedCallback();
  const { normalized } = accepted;
  const password = accepted.body.password as string;
  const keys = signInKeys(signInFailureKey(field, normalized), requestClientNetwork(c, deps.proxies));
  const charge = await chargeSignIn(deps.db, keys);
  if (!charge.ok) throw busy();
  // Whatever throws from here on is neither a success nor a wrong password.
  const res = await afterCharge(deps.db, charge, async () => {
    await waitForPasswordWork();
    if (field === "username") await hashWhenUsernameHasNoPassword(deps, normalized, password);
    return forward(rebuilt(request, accepted.body));
  });
  if (!res.ok) {
    // Only a wrong password (the library's 401) keeps the charge. Anything else
    // it refused after the charge (an origin check, an error) puts it back.
    if (res.status !== 401) await undoSignIn(deps.db, charge);
    return res;
  }
  return afterCharge(deps.db, charge, async () => {
    // The password already verified, so this 401 costs the same work as a
    // wrong password. Leave the charge in place and do not return the session.
    const signedIn = await identifiedUser(deps, field, normalized);
    if (!signedIn.active) {
      await deleteForwardedSession(deps, res);
      return invalidForwardedCredentials(field);
    }
    await resetSignIn(deps.db, charge, signedIn.id);
    return res;
  });
}

// The user an identifier that just signed in names, and whether its account
// is active. No user here (an account the library found and this did not) is
// not active.
async function identifiedUser(
  deps: IdpDeps,
  field: "username" | "email",
  normalized: string,
): Promise<{ id: string; active: true } | { active: false }> {
  const where =
    field === "username"
      ? eq(userTable.username, normalized)
      : sql`lower(${userTable.email}) = ${normalized}`;
  const [user] = await deps.db.select({ id: userTable.id }).from(userTable).where(where).limit(1);
  if (!user || !(await findActiveAccount(deps.db, user.id))) return { active: false };
  return { id: user.id, active: true };
}

async function deleteForwardedSession(deps: IdpDeps, res: Response): Promise<void> {
  const body = (await res
    .clone()
    .json()
    .catch(() => null)) as { token?: unknown } | null;
  if (typeof body?.token !== "string" || body.token.length === 0) return;
  await deps.db.delete(sessionTable).where(eq(sessionTable.token, body.token));
}

// better-auth's answer to a callbackURL outside its trusted origins.
function untrustedCallback(): Response {
  return new Response(JSON.stringify({ message: "Invalid callbackURL", code: "INVALID_CALLBACK_URL" }), {
    status: 403,
    headers: { "content-type": "application/json" },
  });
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

export function signInHandler(deps: IdpDeps): RouteHandler<typeof signInRoute, PrincipalEnv> {
  return async (c) => {
    if (!deps.config.authLocalSignIn) throw localSignInDisabled();
    const { username, password, scopes } = c.req.valid("json");
    if (!LOOKED_UP_USERNAME.test(username)) throw credentialsRejected("Invalid username or password");
    const [user] = await deps.db.select().from(userTable).where(eq(userTable.username, username)).limit(1);
    const keys = signInKeys(signInFailureKey("username", username), requestClientNetwork(c, deps.proxies));
    const charge = await chargeSignIn(deps.db, keys);
    if (!charge.ok) throw busy();
    // A wrong password (the 401) keeps the charge; anything else that throws
    // puts it back, the pace included.
    const wrongPassword = (error: unknown) => error instanceof Problem && error.status === 401;
    const { session, granted, userId } = await afterCharge(
      deps.db,
      charge,
      async () => {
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
          throw credentialsRejected("Invalid username or password");
        }
        if (!(await ctx.password.verify({ hash: passwordHash, password }))) {
          throw credentialsRejected("Invalid username or password");
        }
        // Same verify, same 401, and the charge stays. A disabled account must not
        // look faster than a wrong password or clear the limiter row.
        if (!(await findActiveAccount(deps.db, user.id)))
          throw credentialsRejected("Invalid username or password");
        const granted = narrowScopes(entitledScopes(user.roles, user.extraScopes ?? []), scopes);
        if ("deny" in granted) throw forbidden("Requested scopes are not held by this user");
        // Narrowed scopes go on the INSERT. A follow-up UPDATE could fail after the
        // row committed and leave an unnarrowed session behind.
        const session = await ctx.internalAdapter.createSession(
          user.id,
          false,
          scopes !== undefined ? { scopes: granted } : undefined,
        );
        if (!session?.token) {
          throw new Problem(500, "internal", "Internal Server Error", "Failed to create session");
        }
        await resetSignIn(deps.db, charge, user.id);
        return { session, granted, userId: user.id };
      },
      wrongPassword,
    );
    return c.json({
      token: session.token,
      user: { id: userId, username, scopes: granted },
      scopedDown: scopes !== undefined,
    });
  };
}
