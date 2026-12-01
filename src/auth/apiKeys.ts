import type { OpenAPIHono } from "@hono/zod-openapi";
import { createRoute, z } from "@hono/zod-openapi";
import { and, eq } from "drizzle-orm";
import type { AppDeps } from "../app.js";
import { ALL_SCOPES, covers, SCOPE, type Scope } from "../core/auth/scopes.js";
import { apikey as apikeyTable } from "../db/schema/index.js";
import { payloadTooLargeResponse, userCredentialForbiddenResponse } from "../http/problemResponses.js";
import { forbidden, notFound } from "../http/problems.js";
import { canonicalUserId } from "../ids.js";
import { classifyRoute, declareRoute } from "../policy/credentials.js";
import { assertCanChangeUserCredentials, assertCanReadUser, assertCanWriteUser } from "../policy/users.js";
import { findActiveAccount } from "./account.js";
import { holdsOwnerRole, lockHoldsOwnerRole } from "./ownerProtection.js";
import { type PrincipalEnv, requireUser } from "./principal.js";
import { entitledScopes } from "./roles.js";

// requireUser is mounted as ALL on these paths. Declared so boot accepts them.
declareRoute("ALL", "/v1/users/:id/api-keys", "open");
declareRoute("ALL", "/v1/users/:id/api-keys/*", "open");

// @better-auth/api-key defaults. A longer name or expiry throws APIError,
// which is not an HTTPException and would become a 500.
const API_KEY_NAME_MAX = 32;
const API_KEY_EXPIRES_IN_DAYS_MAX = 365;

// Strict: with an unknown field dropped, a misspelled "scopes" would mint the
// widest key the caller can.
const CreateBody = z
  .object({
    name: z.string().min(1).max(API_KEY_NAME_MAX),
    scopes: z.array(z.enum(ALL_SCOPES as [Scope, ...Scope[]])).optional(),
    expiresInDays: z.number().int().min(1).max(API_KEY_EXPIRES_IN_DAYS_MAX).optional(),
  })
  .strict();

const UserId = z.object({ id: z.string().uuid() });

const Created = z.object({ id: z.string(), key: z.string(), prefix: z.string(), name: z.string() });
const ApiKeyItem = z.object({
  id: z.string(),
  name: z.string().nullable(),
  prefix: z.string().nullable(),
  createdAt: z.date(),
  expiresAt: z.date().nullable(),
  lastUsedAt: z.date().nullable(),
});

const listApiKeysRoute = classifyRoute(
  "open",
  createRoute({
    method: "get",
    path: "/v1/users/{id}/api-keys",
    tags: ["auth"],
    operationId: "apiKeys.list",
    request: { params: UserId },
    responses: {
      200: {
        description: "API keys",
        content: { "application/json": { schema: z.object({ items: z.array(ApiKeyItem) }) } },
      },
    },
  }),
  { kind: "scoped", scopes: [SCOPE.usersRead], orOwnSession: true },
);

const deleteApiKeyRoute = classifyRoute(
  "credential",
  createRoute({
    method: "delete",
    path: "/v1/users/{id}/api-keys/{keyId}",
    tags: ["auth"],
    operationId: "apiKeys.delete",
    request: { params: UserId.extend({ keyId: z.string().uuid() }) },
    responses: {
      204: { description: "Revoked" },
      403: userCredentialForbiddenResponse,
      413: payloadTooLargeResponse("1 MiB"),
    },
  }),
  { kind: "scoped", scopes: [SCOPE.usersWrite], orOwnSession: true },
);

export const createApiKeyRoute = classifyRoute(
  "credential",
  createRoute({
    method: "post",
    path: "/v1/users/{id}/api-keys",
    tags: ["auth"],
    operationId: "apiKeys.create",
    request: {
      params: UserId,
      body: { content: { "application/json": { schema: CreateBody } } },
    },
    responses: {
      201: { description: "Created", content: { "application/json": { schema: Created } } },
      403: userCredentialForbiddenResponse,
      413: payloadTooLargeResponse("1 MiB"),
    },
  }),
  { kind: "scoped", scopes: [SCOPE.usersWrite], orOwnSession: true },
);

// When no scopes are requested, default to the owner's own scopes bounded by
// what the caller currently holds, so a scoped-down caller can't mint a key
// wider than their present session even for themselves.
function defaultScopes(ownerScopes: Scope[], callerScopes: Scope[]): Scope[] {
  return ownerScopes.filter((s) => covers(callerScopes, s));
}

export function mountApiKeys(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.use("/v1/users/:id/api-keys", requireUser());
  app.use("/v1/users/:id/api-keys/*", requireUser());

  app.openapi(createApiKeyRoute, async (c) => {
    const userId = canonicalUserId(c.req.valid("param").id);
    const p = c.get("principal");
    assertCanWriteUser(p, userId, c.get("scopePrefix"));
    const body = c.req.valid("json");
    const owner = await findActiveAccount(deps.db, userId);
    if (!owner) throw notFound("User not found");
    // Not locked: better-auth inserts the key outside any transaction of ours. A
    // role granted after this read gives the key nothing the caller lacks, as
    // its scopes are stored and bounded by the caller's below.
    assertCanChangeUserCredentials(p, { userId, owner: holdsOwnerRole(owner.roles) }, c.get("scopePrefix"));
    const ownerScopes = entitledScopes(owner.roles, owner.extraScopes ?? []);
    const requested = body.scopes ?? defaultScopes(ownerScopes, p.scopes);
    if (requested.some((s) => !covers(ownerScopes, s))) {
      throw forbidden("A key cannot exceed its owner's scopes");
    }
    if (requested.some((s) => !covers(p.scopes, s))) {
      throw forbidden("A key cannot exceed the caller's scopes");
    }
    const created = await deps.auth.api.createApiKey({
      body: {
        name: body.name,
        userId: owner.id,
        expiresIn: body.expiresInDays ? body.expiresInDays * 86_400 : undefined,
        metadata: { scopes: requested },
      },
    });
    // List returns the stored start. A missing start cannot match a list row.
    if (created.start === null) throw new Error("createApiKey returned no start");
    return c.json({ id: created.id, key: created.key, prefix: created.start, name: body.name }, 201);
  });

  app.openapi(listApiKeysRoute, async (c) => {
    const p = c.get("principal");
    const userId = canonicalUserId(c.req.valid("param").id);
    assertCanReadUser(p, userId, c.get("scopePrefix"));
    const rows = await deps.db.query.apikey.findMany({ where: eq(apikeyTable.referenceId, userId) });
    return c.json({
      items: rows.map((k) => ({
        id: k.id,
        name: k.name,
        prefix: k.start,
        createdAt: k.createdAt,
        expiresAt: k.expiresAt,
        lastUsedAt: k.lastRequest,
      })),
    });
  });

  app.openapi(deleteApiKeyRoute, async (c) => {
    const p = c.get("principal");
    const { keyId } = c.req.valid("param");
    const userId = canonicalUserId(c.req.valid("param").id);
    assertCanWriteUser(p, userId, c.get("scopePrefix"));
    const deleted = await deps.db.transaction(
      async (tx) => {
        const owner = await lockHoldsOwnerRole(tx, userId);
        assertCanChangeUserCredentials(p, { userId, owner }, c.get("scopePrefix"));
        return tx
          .delete(apikeyTable)
          .where(and(eq(apikeyTable.id, keyId), eq(apikeyTable.referenceId, userId)))
          .returning({ id: apikeyTable.id });
      },
      { isolationLevel: "read committed" },
    );
    if (!deleted.length) throw notFound("API key not found");
    return c.body(null, 204);
  });
}
