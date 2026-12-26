import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { and, arrayContains, asc, eq, gt, sql } from "drizzle-orm";
import type { Context } from "hono";
import { UNSAFE_NAME } from "../../cli/args.js";
import type { AuditDraft } from "../../cli/audit.js";
import { effectiveStatus, type UserRecord } from "../../cli/output.js";
import {
  type AccountView,
  assertCanChangeAccount,
  assertNotSelf,
  builtinPrincipalOf,
  classifyRoute,
  isReservedEmail,
  isScope,
  NOTHING_REVOKED,
  type PrincipalEnv,
  presentAccount,
  requireScope,
  revokeUserCredentials,
  SCOPE,
  type Scope,
  toWire,
} from "../../core/auth/public.js";
import type { Tx } from "../../db/client.js";
import { account as accountTable, passkey as passkeyTable, user as userTable } from "../../db/schema/auth.js";
import { principal as principalTable } from "../../db/schema/index.js";
import { countOf, decodeIdCursor, listParamsSchema, page, pageSchema } from "../../http/pagination.js";
import { payloadTooLargeResponse } from "../../http/problemResponses.js";
import { notFound, Problem } from "../../http/problems.js";
import { UUID_RE } from "../../ids.js";
import { accountActive } from "../account.js";
import { EMAIL_KEY_MAX } from "../accountLimit.js";
import {
  type AccountGuard,
  addAccount,
  changeExtraScopes,
  changeRoles,
  disableAccount,
  enableAccount,
  hashPassword,
  issueAccountLink,
  setAccountPassword,
  signOutAccount,
} from "../accountOps.js";
import { findUser, lockUser, passwordLimits, revocation, USER_COLUMNS } from "../cli/accounts.js";
import { disconnectUser, identityOf } from "../companySignIn/store.js";
import type { IdpDeps } from "../deps.js";
import { liveSignIns } from "../idpSession.js";
import {
  LINK_PURPOSES,
  LINK_TTL_DEFAULT_SECONDS,
  LINK_TTL_MAX_SECONDS,
  LINK_TTL_MIN_SECONDS,
} from "../links.js";
import { holdsOwnerRole, lockOwners } from "../ownerProtection.js";
import { entitledScopes, ROLES } from "../roles.js";
import { USERNAME_RE } from "../users.js";
import {
  type AdminCaller,
  adminCaller,
  adminChange,
  problemResponse,
  refuseIdempotencyKey,
} from "./common.js";

// The built-in accounts over HTTP, built-in mode only: list, read, create,
// disable, enable, set roles and extra scopes, set a password, and issue a
// one-time link. Reads need users:read; every change needs users:write and
// passes the dominance rule (src/policy/accounts.ts) under the account's
// locks: the caller holds every scope the account holds before and after the
// change, so an owner's account needs system:admin, and nobody grants what
// they do not hold. The last active owner is never disabled or demoted. Each
// change is the CLI's own operation (src/idp/accountOps.ts), audited as the
// CLI's command with os_user "(api)" and the caller's principal; none writes
// an event. A caller may change its own account under the same rule, except
// disable it.

const STATUSES = ["active", "disabled"] as const;
const NAME_MAX = 200;

const Account = z
  .object({
    id: z.string(),
    principalId: z.string().nullable(),
    username: z.string().nullable(),
    displayName: z.string(),
    email: z.string().nullable().openapi({ description: "Null when the account has no address" }),
    emailVerified: z.boolean(),
    roles: z.array(z.string()),
    extraScopes: z.array(z.string()).openapi({ description: "Stored extra scopes in the catalog, prefixed" }),
    scopes: z.array(z.string()).openapi({
      description: "Everything the roles and extra scopes give, prefixed: what a token may carry",
    }),
    status: z.enum(STATUSES).openapi({ description: "active only when the user and its principal both are" }),
    userStatus: z.string(),
    principalStatus: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    lastSeenAt: z
      .string()
      .datetime()
      .nullable()
      .openapi({
        description:
          "When the account's credential was last accepted on an API request, to within five minutes. Null: not " +
          "since the server began recording it, so for a new account never",
      }),
    hasPassword: z.boolean().optional(),
    passkeys: z.number().int().optional(),
    sessions: z.number().int().optional().openapi({
      description: "Browsers signed in now: sessions that have not run out. idp.users.get only",
    }),
    signIns: z
      .number()
      .int()
      .optional()
      .openapi({
        description:
          "Live sign-ins: sessions, and each app sign-in that can still renew its access though the session it " +
          "was made in is over. 0: signed in nowhere, except that an access token already issued works until it " +
          "expires (15 minutes by default). idp.users.get only",
      }),
    companySignIn: z
      .object({
        linkedBy: z.enum(["email", "sign-in"]).openapi({
          description:
            "email: the company's sign-in server said the account's address is theirs; sign-in: they also " +
            "signed in here, once",
        }),
        linkedAt: z.string().datetime(),
        lastSignInAt: z.string().datetime(),
      })
      .nullable()
      .optional()
      .openapi({
        description:
          "The person the account is connected to at the company's own sign-in server; null for none. " +
          "idp.users.get only",
      }),
  })
  .openapi("IdpUser");

const Revoked = z.object({
  sessions: z.number().int(),
  refreshTokens: z.number().int(),
  consents: z.number().int().optional(),
});
const WithRevoked = z.object({ user: Account, revoked: Revoked });

const UserId = z.object({ id: z.string() });

const ListQuery = listParamsSchema.extend({
  status: z.enum(STATUSES).optional(),
  role: z.enum(ROLES).optional(),
  username: z.string().max(64).optional().openapi({ description: "A username, matched exactly" }),
});

const name = z
  .string()
  .trim()
  .min(1)
  .max(NAME_MAX)
  .refine((v) => !UNSAFE_NAME.test(v), "must be printable, with no bidirectional controls");
const scopeList = z.array(z.string().max(200)).max(100);

const CreateBody = z
  .object({
    username: z
      .string()
      .regex(USERNAME_RE, "3 to 64 characters from a-z 0-9 . _ -")
      .refine((v) => !UUID_RE.test(v), "must not have the form of a user id"),
    roles: z.array(z.enum(ROLES)).min(1).max(ROLES.length),
    extraScopes: scopeList.optional().openapi({ description: "Catalog scope names, prefixed" }),
    allowPrivileged: z.boolean().optional().openapi({ description: "Needed to grant users:write" }),
    displayName: name.optional(),
    email: z.string().max(EMAIL_KEY_MAX).email().optional(),
    emailVerified: z.boolean().optional(),
    password: z.string().max(1024).optional(),
  })
  .strict()
  .refine((b) => !b.emailVerified || b.email !== undefined, {
    message: "emailVerified needs email",
    path: ["emailVerified"],
  });

const DisableBody = z.object({ reason: z.string().max(500).optional() }).strict();
const RolesBody = z.object({ roles: z.array(z.enum(ROLES)).min(1).max(ROLES.length) }).strict();
const ScopesBody = z.object({ scopes: scopeList, allowPrivileged: z.boolean().optional() }).strict();
const PasswordBody = z.object({ password: z.string().max(1024) }).strict();
const LinkBody = z
  .object({
    purpose: z.enum(LINK_PURPOSES),
    ttlSeconds: z
      .number()
      .int()
      .min(LINK_TTL_MIN_SECONDS)
      .max(LINK_TTL_MAX_SECONDS)
      .optional()
      .openapi({ description: `Default ${LINK_TTL_DEFAULT_SECONDS}` }),
    resetPasskeys: z
      .boolean()
      .optional()
      .openapi({ description: "passkey-enrol only: delete the user's passkeys and sign them out first" }),
  })
  .strict()
  .refine((b) => !b.resetPasskeys || b.purpose === "passkey-enrol", {
    message: "resetPasskeys needs purpose passkey-enrol",
    path: ["resetPasskeys"],
  });
const Link = z.object({
  url: z.string().openapi({ description: "Shown once. The token is in the fragment; give it to the user" }),
  purpose: z.enum(LINK_PURPOSES),
  expiresAt: z.string().datetime(),
  userId: z.string(),
});

const read = { kind: "scoped", scopes: [SCOPE.usersRead] } as const;
const write = { kind: "scoped", scopes: [SCOPE.usersWrite] } as const;
const json = <T extends z.ZodTypeAny>(schema: T, required = true) => ({
  content: { "application/json": { schema } },
  required,
});
const ok = <T extends z.ZodTypeAny>(description: string, schema: T) => ({
  description,
  content: { "application/json": { schema } },
});

const RULE =
  "Needs users:write, and the caller's scopes must cover every scope the account holds before and after " +
  "the change (403 insufficient_scope naming the first missing): an owner's account needs system:admin, and " +
  "granting or removing the owner role needs it too. A caller may change its own account under the same rule.";
const KEYED = " Accepts Idempotency-Key.";

const refusals = {
  403: problemResponse("insufficient_scope naming the scope, or a device credential (forbidden)"),
  404: problemResponse("No such user (not-found)"),
  413: payloadTooLargeResponse("1 MiB"),
};

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/idp/users",
    tags: ["idp"],
    operationId: "idp.users.list",
    summary: "List the built-in identity provider's users, ordered by id",
    middleware: [requireScope(SCOPE.usersRead)],
    request: { query: ListQuery },
    responses: {
      200: ok("Users", pageSchema(Account)),
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  }),
  read,
);

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/idp/users/{id}",
    tags: ["idp"],
    operationId: "idp.users.get",
    summary: "Read one user, with how many credentials they hold",
    middleware: [requireScope(SCOPE.usersRead)],
    request: { params: UserId },
    responses: { 200: ok("The user", Account), 404: problemResponse("No such user (not-found)") },
  }),
  read,
);

const createUserRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/idp/users",
    tags: ["idp"],
    operationId: "idp.users.create",
    summary: "Create a user",
    description:
      `${RULE} The roles and extra scopes are judged as the account's after side. A password is refused ` +
      "while AUTH_LOCAL_SIGNIN is false (409 local-sign-in-disabled); without one, issue a link. Where the " +
      "company has its own sign-in server with matchEmail on (idp.companySignIn.get), no link is needed: " +
      "whoever that server says has verified the account's email address gets in at once, unless the account " +
      "is an administrator's. So check the address." +
      KEYED,
    middleware: [requireScope(SCOPE.usersWrite)],
    request: { body: json(CreateBody) },
    responses: {
      201: ok("Created", Account),
      ...refusals,
      409: problemResponse("username-taken, email-taken, local-sign-in-disabled, or idempotency-in-progress"),
      422: problemResponse(
        "reserved-email, unknown-scope, owner-only-scope, unavailable-scope, privileged-scope, " +
          "password-length, or idempotency-mismatch",
      ),
    },
  }),
  write,
);

const statusRoute = (verb: "disable" | "enable", summary: string, description: string) =>
  classifyRoute(
    createRoute({
      method: "post",
      path: `/v1/idp/users/{id}/${verb}`,
      tags: ["idp"],
      operationId: `idp.users.${verb}`,
      summary,
      description: `${description} ${RULE}${KEYED}`,
      middleware: [requireScope(SCOPE.usersWrite)],
      request: {
        params: UserId,
        ...(verb === "disable" ? { body: json(DisableBody, false) } : {}),
      },
      responses: {
        200: ok("The user as it is now, and what was signed out", WithRevoked),
        ...refusals,
        409: problemResponse("cannot_disable_self, last_owner, or idempotency-in-progress"),
        422: problemResponse("idempotency-mismatch"),
      },
    }),
    write,
  );

const disableRoute = statusRoute(
  "disable",
  "Disable a user",
  "Writes both the user's status and its principal's, and signs the user out everywhere: sessions, " +
    "refresh tokens, one-time links and every consent to a client. Their access tokens are refused from " +
    "their next request (403 principal_disabled) and their streams end within a heartbeat. The last active " +
    "owner cannot be disabled, nor can the caller's own account (409). /v1/principals/{id}/disable writes the " +
    "principal's status only. The reason is audited.",
);
const enableRoute = statusRoute(
  "enable",
  "Enable a user",
  "Sets the user and its principal active, signing a disabled user out everywhere first. " +
    "/v1/principals/{id}/enable does not re-enable a disabled user.",
);

const signOutRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/idp/users/{id}/sign-out",
    tags: ["idp"],
    operationId: "idp.users.signOut",
    summary: "Sign a user out everywhere",
    description:
      "For a lost phone. Ends every session and refresh token of the user, and deletes their push " +
      "subscriptions and the one-time links issued to them. The account stays active, and its password, passkeys and consents stay, so the user " +
      "can sign in again: if somebody else may be able to, first set a new password and remove the lost " +
      "device's passkey, then sign out. An access token already " +
      "issued works until it expires (15 minutes by default); to cut the user off at once, disable the " +
      `account. Truck devices are not affected. ${RULE}${KEYED}`,
    middleware: [requireScope(SCOPE.usersWrite)],
    request: { params: UserId },
    responses: {
      200: ok("The user, and what was signed out", WithRevoked),
      ...refusals,
      409: problemResponse("idempotency-in-progress"),
      422: problemResponse("idempotency-mismatch"),
    },
  }),
  write,
);

const disconnectRoute = classifyRoute(
  createRoute({
    method: "delete",
    path: "/v1/idp/users/{id}/company-sign-in",
    tags: ["idp"],
    operationId: "idp.users.disconnectCompanySignIn",
    summary: "Disconnect a user from the company's own sign-in server",
    description:
      "For an account connected to the wrong person. Signs the user out everywhere. Whoever next comes from " +
      "the company's sign-in server is matched afresh: while matchEmail is on, somebody with the account's " +
      "address there is connected again. Somebody with no password or passkey here (hasPassword, passkeys) who " +
      "can't be matched, as an administrator never is, is locked out until they get a link to set one " +
      "(idp.users.issueLink). Refused for an administrator while none has a password or passkey here. " +
      `Nothing happens to an account that is not connected. ${RULE}${KEYED}`,
    middleware: [requireScope(SCOPE.usersWrite)],
    request: { params: UserId },
    responses: {
      200: ok("The user, and what was signed out", WithRevoked),
      ...refusals,
      409: problemResponse("administrator-needs-own-sign-in or idempotency-in-progress"),
      422: problemResponse("idempotency-mismatch"),
    },
  }),
  write,
);

const rolesRoute = classifyRoute(
  createRoute({
    method: "put",
    path: "/v1/idp/users/{id}/roles",
    tags: ["idp"],
    operationId: "idp.users.setRoles",
    summary: "Replace a user's roles",
    description: `The last active owner cannot lose the owner role (409 last_owner). ${RULE}${KEYED}`,
    middleware: [requireScope(SCOPE.usersWrite)],
    request: { params: UserId, body: json(RolesBody) },
    responses: {
      200: ok("The user", Account),
      ...refusals,
      409: problemResponse("last_owner or idempotency-in-progress"),
      422: problemResponse("idempotency-mismatch"),
    },
  }),
  write,
);

const scopesRoute = classifyRoute(
  createRoute({
    method: "put",
    path: "/v1/idp/users/{id}/scopes",
    tags: ["idp"],
    operationId: "idp.users.setScopes",
    summary: "Replace a user's extra scopes",
    description:
      "Catalog names, prefixed. Stored values outside the catalog are dropped. system:admin comes only with " +
      `the owner role, and users:write needs allowPrivileged. ${RULE}${KEYED}`,
    middleware: [requireScope(SCOPE.usersWrite)],
    request: { params: UserId, body: json(ScopesBody) },
    responses: {
      200: ok("The user", Account),
      ...refusals,
      409: problemResponse("idempotency-in-progress"),
      422: problemResponse(
        "unknown-scope, owner-only-scope, unavailable-scope, privileged-scope, or idempotency-mismatch",
      ),
    },
  }),
  write,
);

const passwordRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/idp/users/{id}/password",
    tags: ["idp"],
    operationId: "idp.users.setPassword",
    summary: "Set a user's password and sign them out everywhere",
    description:
      "Consents stay. Refused while AUTH_LOCAL_SIGNIN is false (409). The request body is never stored, " +
      `logged or audited. To let the user choose the password instead, issue a link. ${RULE}${KEYED}`,
    middleware: [requireScope(SCOPE.usersWrite)],
    request: { params: UserId, body: json(PasswordBody) },
    responses: {
      200: ok("The user, and what was signed out", WithRevoked),
      ...refusals,
      409: problemResponse("local-sign-in-disabled or idempotency-in-progress"),
      422: problemResponse("password-length or idempotency-mismatch"),
    },
  }),
  write,
);

const linkRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/idp/users/{id}/links",
    tags: ["idp"],
    operationId: "idp.users.issueLink",
    summary: "Issue a one-time password-reset or passkey-enrolment link",
    description:
      "There is no mailer: the link is returned once, for the caller to hand to the user. It replaces an " +
      "earlier link of its purpose, works once, expires after ttlSeconds, and ends with the user's next " +
      "sign-out everywhere. The token is in the URL's fragment and only its hash is stored. A password-reset " +
      "link is refused while AUTH_LOCAL_SIGNIN is false, and any link for an account that is not active " +
      `(409). The response is a secret: Idempotency-Key is refused (400). ${RULE}`,
    middleware: [requireScope(SCOPE.usersWrite), refuseIdempotencyKey()],
    request: { params: UserId, body: json(LinkBody) },
    responses: {
      201: ok("The link", Link),
      400: problemResponse("A bad body, or an Idempotency-Key (validation)"),
      ...refusals,
      409: problemResponse("account-inactive or local-sign-in-disabled"),
    },
  }),
  write,
);

// ---- presenting -------------------------------------------------------------

function viewOf(user: UserRecord, prefix: string): AccountView {
  const extra = (user.extraScopes ?? []).filter(isScope);
  const reserved = isReservedEmail(user.email);
  return {
    id: user.id,
    principalId: user.principalId,
    username: user.username,
    displayName: user.name,
    email: reserved ? null : user.email,
    emailVerified: !reserved && user.emailVerified,
    roles: user.roles,
    extraScopes: extra.map((s) => toWire(s, prefix)),
    scopes: entitledScopes(user.roles, user.extraScopes ?? []).map((s) => toWire(s, prefix)),
    status: effectiveStatus(user) === "active" ? "active" : "disabled",
    userStatus: user.status,
    principalStatus: user.principalStatus,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
    lastSeenAt: user.lastSeenAt?.toISOString() ?? null,
  };
}

// ---- inputs -----------------------------------------------------------------

// Wire scope names: prefixed catalog names only.
function wireScopes(values: readonly string[], prefix: string): Scope[] {
  const scopes = values.map((value) => {
    const name = value.startsWith(prefix) ? value.slice(prefix.length) : null;
    if (name === null || !isScope(name)) {
      throw new Problem(422, "unknown-scope", "Unprocessable Content", "A scope is not in the catalog", {
        errors: [{ path: "scopes", message: "unknown scope; see docs/scopes.md" }],
      });
    }
    return name;
  });
  return [...new Set(scopes)];
}

async function checkPassword(deps: IdpDeps, password: string) {
  const limits = await passwordLimits(deps.db, deps.config);
  if (password.length < limits.minPasswordLength || password.length > limits.maxPasswordLength) {
    throw new Problem(
      422,
      "password-length",
      "Unprocessable Content",
      `The password must be ${limits.minPasswordLength} to ${limits.maxPasswordLength} characters`,
    );
  }
}

// A new password's hash, made before the change's transaction so no lock is
// held while it runs, and only for a password the transaction's own checks
// will accept (they stay there, so a refusal is audited as before). The route's
// scope guard has already admitted the caller.
async function hashAhead(deps: IdpDeps, password: string | undefined): Promise<{ hash: string } | undefined> {
  if (password === undefined || !deps.config.authLocalSignIn) return undefined;
  const limits = await passwordLimits(deps.db, deps.config);
  if (password.length < limits.minPasswordLength || password.length > limits.maxPasswordLength)
    return undefined;
  return hashPassword(deps.db, deps.config, password);
}

const localSignInOff = () =>
  new Problem(
    409,
    "local-sign-in-disabled",
    "Conflict",
    "AUTH_LOCAL_SIGNIN is false: a password cannot be used to sign in",
  );

// ---- the routes -------------------------------------------------------------

export function mountIdpUsers(app: OpenAPIHono<PrincipalEnv>, deps: IdpDeps) {
  const { config } = deps;
  const prefix = config.scopePrefix;

  // The user a path names: a user id, any case; anything else matches none.
  const idOf = (given: string) => (UUID_RE.test(given) ? given.toLowerCase() : null);
  const draftFor = (id: string | null, detail: Record<string, unknown> = {}): AuditDraft => ({
    target: id,
    detail,
  });
  const noSuchUser = () => notFound("User not found");

  // The dominance rule, judged on the locked account (src/policy/accounts.ts).
  const guardFor =
    (p: AdminCaller, options: { notSelf?: boolean } = {}): AccountGuard =>
    ({ user, after }) => {
      if (options.notSelf && user) assertNotSelf(p, user.principalId);
      const before = user ? entitledScopes(user.roles, user.extraScopes ?? []) : null;
      const ownerBefore = user ? holdsOwnerRole(user.roles) : false;
      assertCanChangeAccount(
        p,
        {
          before,
          after: entitledScopes(after.roles, after.extraScopes),
          ownerChange: ownerBefore !== holdsOwnerRole(after.roles),
        },
        prefix,
      );
    };

  // The routes' typed responses are the schemas above; the bodies are built
  // by the presenter, so the type is not carried through.
  const respond = (c: Context<PrincipalEnv>, result: { status: number; body: unknown }) =>
    c.json(result.body as never, result.status as 200) as never;

  app.openapi(listRoute, async (c) => {
    const p = adminCaller(c, "user accounts");
    const { limit, cursor, offset, total, status, role, username } = c.req.valid("query");
    const filters = and(
      status === "active" ? accountActive : undefined,
      // "is not true", so a missing principal counts as not active.
      status === "disabled" ? sql`(${accountActive}) is not true` : undefined,
      role ? arrayContains(userTable.roles, [role]) : undefined,
      username !== undefined ? eq(userTable.username, username) : undefined,
    );
    const rows = await deps.db
      .select({
        ...USER_COLUMNS,
        principalId: principalTable.id,
        principalStatus: principalTable.status,
        lastSeenAt: principalTable.lastSeenAt,
      })
      .from(userTable)
      .leftJoin(principalTable, builtinPrincipalOf(userTable.id))
      .where(and(filters, cursor ? gt(userTable.id, decodeIdCursor(cursor).id) : undefined))
      .orderBy(asc(userTable.id))
      .limit(limit + 1)
      .offset(offset ?? 0);
    const from = sql`${userTable} left join ${principalTable} on ${builtinPrincipalOf(userTable.id)}`;
    const listed = { rows, total: await countOf(deps.db, { limit, total }, from, filters) };
    const { items, ...more } = page(listed, limit, (row) => ({ id: row.id }));
    return respond(c, {
      status: 200,
      body: { items: items.map((row) => presentAccount(p, viewOf(row, prefix))), ...more },
    });
  });

  app.openapi(getRoute, async (c) => {
    const p = adminCaller(c, "user accounts");
    const id = idOf(c.req.valid("param").id);
    const user = id === null ? undefined : await findUser(deps.db, id);
    if (!user || user.id !== id) throw noSuchUser();
    const [password] = await deps.db
      .select({ id: accountTable.id })
      .from(accountTable)
      .where(
        and(
          eq(accountTable.userId, user.id),
          eq(accountTable.providerId, "credential"),
          sql`${accountTable.password} is not null`,
        ),
      )
      .limit(1);
    const connected = await identityOf(deps.db, user.id);
    const view: AccountView = {
      ...viewOf(user, prefix),
      hasPassword: password !== undefined,
      passkeys: await deps.db.$count(passkeyTable, eq(passkeyTable.userId, user.id)),
      ...(await liveSignIns(deps.db, user.id)),
      companySignIn: connected && {
        linkedBy: connected.linkedBy,
        linkedAt: connected.linkedAt.toISOString(),
        lastSignInAt: connected.lastSignInAt.toISOString(),
      },
    };
    return respond(c, { status: 200, body: presentAccount(p, view) });
  });

  app.openapi(createUserRoute, async (c) => {
    const p = adminCaller(c, "user accounts");
    const body = c.req.valid("json");
    const extraScopes = wireScopes(body.extraScopes ?? [], prefix);
    const draft = draftFor(body.username, {
      username: body.username,
      roles: body.roles,
      extraScopes,
      emailVerified: body.emailVerified ?? false,
      allowPrivileged: body.allowPrivileged ?? false,
    });
    const hashed = await hashAhead(deps, body.password);
    const result = await adminChange(
      deps,
      c,
      p,
      { command: "user add", draft, path: "/v1/idp/users", idempotent: true, scope: SCOPE.usersWrite },
      async (tx, current) => {
        if (body.password !== undefined) {
          if (!config.authLocalSignIn) throw localSignInOff();
          await checkPassword(deps, body.password);
        }
        const created = await addAccount(
          tx,
          config,
          {
            username: body.username,
            roles: [...new Set(body.roles)],
            extraScopes,
            allowPrivileged: body.allowPrivileged ?? false,
            emailVerified: body.emailVerified ?? false,
            ...(body.password !== undefined ? { password: hashed ?? body.password } : {}),
            ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
            ...(body.email !== undefined ? { email: body.email.toLowerCase() } : {}),
          },
          draft,
          guardFor(current),
        );
        return { status: 201, body: presentAccount(current, viewOf(created, prefix)) };
      },
    );
    return respond(c, result);
  });

  // A change to an existing user: its audit draft, its idempotency path, and
  // a missing or malformed id as a refusal (audited without a target).
  const onUser = async (
    c: Context<PrincipalEnv>,
    p: AdminCaller,
    given: string,
    spec: { command: Parameters<typeof adminChange>[3]["command"]; suffix: string; idempotent?: boolean },
    detail: Record<string, unknown>,
    change: (
      tx: Tx,
      id: string,
      draft: AuditDraft,
      current: AdminCaller,
    ) => Promise<{ status: number; body: unknown }>,
  ) => {
    const id = idOf(given);
    const draft = draftFor(id, detail);
    const path = id === null ? c.req.path : `/v1/idp/users/${id}${spec.suffix}`;
    return adminChange(
      deps,
      c,
      p,
      {
        command: spec.command,
        draft,
        path,
        idempotent: spec.idempotent ?? true,
        scope: SCOPE.usersWrite,
      },
      async (tx, current) => {
        if (id === null) throw noSuchUser();
        return change(tx, id, draft, current);
      },
    );
  };

  app.openapi(disableRoute, async (c) => {
    const p = adminCaller(c, "user accounts");
    // The body is optional: an empty request disables without a reason.
    const body = (c.req.valid as unknown as (target: "json") => z.infer<typeof DisableBody> | undefined)(
      "json",
    );
    const result = await onUser(
      c,
      p,
      c.req.valid("param").id,
      { command: "user disable", suffix: "/disable" },
      { reason: body?.reason },
      async (tx, id, draft, current) => {
        const done = await disableAccount(tx, id, draft, guardFor(current, { notSelf: true }));
        return {
          status: 200,
          body: { user: presentAccount(current, viewOf(done.user, prefix)), ...done.removed },
        };
      },
    );
    return respond(c, result);
  });

  app.openapi(enableRoute, async (c) => {
    const p = adminCaller(c, "user accounts");
    const result = await onUser(
      c,
      p,
      c.req.valid("param").id,
      { command: "user enable", suffix: "/enable" },
      {},
      async (tx, id, draft, current) => {
        const done = await enableAccount(tx, id, draft, guardFor(current));
        return {
          status: 200,
          body: { user: presentAccount(current, viewOf(done.user, prefix)), ...done.removed },
        };
      },
    );
    return respond(c, result);
  });

  app.openapi(signOutRoute, async (c) => {
    const p = adminCaller(c, "user accounts");
    const result = await onUser(
      c,
      p,
      c.req.valid("param").id,
      { command: "user sessions revoke", suffix: "/sign-out" },
      {},
      async (tx, id, draft, current) => {
        const done = await signOutAccount(tx, id, draft, guardFor(current));
        return {
          status: 200,
          body: { user: presentAccount(current, viewOf(done.user, prefix)), ...done.removed },
        };
      },
    );
    return respond(c, result);
  });

  app.openapi(disconnectRoute, async (c) => {
    const p = adminCaller(c, "user accounts");
    const result = await onUser(
      c,
      p,
      c.req.valid("param").id,
      { command: "user company sign-in disconnect", suffix: "/company-sign-in" },
      {},
      async (tx, id, draft, current) => {
        // Whether an administrator keeps a way in is judged here.
        await lockOwners(tx);
        const user = await lockUser(tx, id, draft);
        guardFor(current)({ user, after: { roles: user.roles, extraScopes: user.extraScopes ?? [] } });
        const was = await disconnectUser(tx, user.id, config.authLocalSignIn);
        // An account that was not connected is left alone, sign-ins and all.
        const removed = was
          ? revocation(await revokeUserCredentials(tx, user.id))
          : revocation(NOTHING_REVOKED);
        Object.assign(draft.detail, { issuer: was?.issuer, ...removed });
        return {
          status: 200,
          body: {
            user: presentAccount(current, viewOf(user, prefix)),
            ...removed,
          },
        };
      },
    );
    return respond(c, result);
  });

  app.openapi(rolesRoute, async (c) => {
    const p = adminCaller(c, "user accounts");
    const roles = [...new Set(c.req.valid("json").roles)];
    const result = await onUser(
      c,
      p,
      c.req.valid("param").id,
      { command: "user role set", suffix: "/roles" },
      { roles },
      async (tx, id, draft, current) => {
        // The owner lock first: this can take the owner role away or give it.
        const user = await changeRoles(tx, id, draft, () => roles, true, guardFor(current));
        return { status: 200, body: presentAccount(current, viewOf(user, prefix)) };
      },
    );
    return respond(c, result);
  });

  app.openapi(scopesRoute, async (c) => {
    const p = adminCaller(c, "user accounts");
    const body = c.req.valid("json");
    const scopes = wireScopes(body.scopes, prefix);
    const allowPrivileged = body.allowPrivileged ?? false;
    const result = await onUser(
      c,
      p,
      c.req.valid("param").id,
      { command: "user scope set", suffix: "/scopes" },
      { scopes, allowPrivileged },
      async (tx, id, draft, current) => {
        const user = await changeExtraScopes(
          tx,
          id,
          draft,
          () => scopes,
          { scopes, allowPrivileged },
          guardFor(current),
        );
        return { status: 200, body: presentAccount(current, viewOf(user, prefix)) };
      },
    );
    return respond(c, result);
  });

  app.openapi(passwordRoute, async (c) => {
    const p = adminCaller(c, "user accounts");
    const { password } = c.req.valid("json");
    const hashed = await hashAhead(deps, password);
    const result = await onUser(
      c,
      p,
      c.req.valid("param").id,
      { command: "user password set", suffix: "/password" },
      {},
      async (tx, id, draft, current) => {
        // Judged in the transaction, so the refusal is audited like any other.
        if (!config.authLocalSignIn) throw localSignInOff();
        await checkPassword(deps, password);
        const done = await setAccountPassword(tx, config, id, hashed ?? password, draft, guardFor(current));
        return {
          status: 200,
          body: { user: presentAccount(current, viewOf(done.user, prefix)), ...done.removed },
        };
      },
    );
    return respond(c, result);
  });

  app.openapi(linkRoute, async (c) => {
    const p = adminCaller(c, "user accounts");
    const body = c.req.valid("json");
    const purpose = body.purpose;
    const command = purpose === "password-reset" ? "user password reset-link" : "user passkey enrol-link";
    const result = await onUser(
      c,
      p,
      c.req.valid("param").id,
      { command, suffix: "/links", idempotent: false },
      { resetPasskeys: body.resetPasskeys ?? false },
      async (tx, id, draft, current) => {
        const user = await lockUser(tx, id, draft);
        guardFor(current)({ user, after: { roles: user.roles, extraScopes: user.extraScopes ?? [] } });
        if (body.resetPasskeys) {
          const deleted = await tx
            .delete(passkeyTable)
            .where(eq(passkeyTable.userId, user.id))
            .returning({ id: passkeyTable.id });
          // Signed out first: that ends any earlier link, and the new one is issued after.
          const removed = revocation(await revokeUserCredentials(tx, user.id));
          Object.assign(draft.detail, { passkeysDeleted: deleted.length, ...removed });
        }
        const link = await issueAccountLink(
          tx,
          config,
          user,
          { purpose, ttlSeconds: body.ttlSeconds ?? LINK_TTL_DEFAULT_SECONDS, createdBy: p.principalId },
          draft,
        );
        return {
          status: 201,
          body: { url: link.url, purpose, expiresAt: link.expiresAt.toISOString(), userId: user.id },
        };
      },
    );
    return c.json(result.body as never, 201, { "cache-control": "no-store" }) as never;
  });
}
