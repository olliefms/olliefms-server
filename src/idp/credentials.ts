import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { and, eq } from "drizzle-orm";
import type { AppDeps } from "../app.js";
import type { PrincipalEnv } from "../core/auth/principal.js";
import { requireCaller } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import { passkey as passkeyTable } from "../db/schema/index.js";
import { payloadTooLargeResponse, userCredentialForbiddenResponse } from "../http/problemResponses.js";
import { notFound } from "../http/problems.js";
import { canonicalUserId } from "../ids.js";
import { classifyRoute } from "../policy/credentials.js";
import { assertCanChangeUserCredentials, assertCanReadUser, assertCanWriteUser } from "../policy/users.js";
import { lockHoldsOwnerRole } from "./ownerProtection.js";

// A built-in account's credentials, built-in mode only. Passkeys are the only
// kind: device credentials belong to trucks (/v1/devices), not to a user.

const CredentialItem = z.object({
  id: z.string(),
  kind: z.enum(["passkey"]),
  name: z.string(),
  createdAt: z.date().nullable(),
  lastUsedAt: z.date().nullable(),
});

const listCredentialsRoute = classifyRoute(
  "open",
  createRoute({
    method: "get",
    path: "/v1/users/{id}/credentials",
    tags: ["auth"],
    operationId: "users.listCredentials",
    middleware: [requireCaller()],
    request: { params: z.object({ id: z.string().uuid() }) },
    responses: {
      200: {
        description: "Credentials",
        content: { "application/json": { schema: z.object({ items: z.array(CredentialItem) }) } },
      },
    },
  }),
  { kind: "scoped", scopes: [SCOPE.usersRead], orOwnSession: true },
);

const deleteCredentialRoute = classifyRoute(
  "credential",
  createRoute({
    method: "delete",
    path: "/v1/users/{id}/credentials/{credId}",
    tags: ["auth"],
    operationId: "users.deleteCredential",
    middleware: [requireCaller()],
    request: { params: z.object({ id: z.string().uuid(), credId: z.string().uuid() }) },
    responses: {
      204: { description: "Removed" },
      403: userCredentialForbiddenResponse,
      413: payloadTooLargeResponse("1 MiB"),
    },
  }),
  { kind: "scoped", scopes: [SCOPE.usersWrite], orOwnSession: true },
);

export function mountUserCredentials(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(listCredentialsRoute, async (c) => {
    const p = c.get("principal");
    const userId = canonicalUserId(c.req.valid("param").id);
    assertCanReadUser(p, userId, c.get("scopePrefix"));
    const keys = await deps.db.query.passkey.findMany({ where: eq(passkeyTable.userId, userId) });
    return c.json({
      items: keys.map((k) => ({
        id: k.id,
        kind: "passkey" as const,
        name: k.name ?? "Passkey",
        createdAt: k.createdAt,
        lastUsedAt: null,
      })),
    });
  });

  app.openapi(deleteCredentialRoute, async (c) => {
    const p = c.get("principal");
    const { credId } = c.req.valid("param");
    const userId = canonicalUserId(c.req.valid("param").id);
    assertCanWriteUser(p, userId, c.get("scopePrefix"));
    const removed = await deps.db.transaction(
      async (tx) => {
        // The user row first, as every writer that locks it does.
        const owner = await lockHoldsOwnerRole(tx, userId);
        assertCanChangeUserCredentials(p, { userId, owner }, c.get("scopePrefix"));
        return tx
          .delete(passkeyTable)
          .where(and(eq(passkeyTable.id, credId), eq(passkeyTable.userId, userId)))
          .returning({ id: passkeyTable.id });
      },
      { isolationLevel: "read committed" },
    );
    if (removed.length === 0) throw notFound("Credential not found");
    return c.body(null, 204);
  });
}
