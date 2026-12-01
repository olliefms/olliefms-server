import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { and, eq } from "drizzle-orm";
import {
  assertCanChangeUserCredentials,
  assertCanReadUser,
  assertCanWriteUser,
  classifyRoute,
  type PrincipalEnv,
  requireCaller,
  SCOPE,
  withEntitlement,
} from "../core/auth/public.js";
import { passkey as passkeyTable } from "../db/schema/auth.js";
import { payloadTooLargeResponse, userCredentialForbiddenResponse } from "../http/problemResponses.js";
import { notFound, principalDisabled } from "../http/problems.js";
import { canonicalUserId } from "../ids.js";
import { entitlementOf } from "./authority.js";
import type { IdpDeps } from "./deps.js";
import { lockEntitlement } from "./ownerProtection.js";

// A built-in account's credentials, built-in mode only. Passkeys are the only
// kind: device credentials belong to trucks (/v1/devices), not to a user.

const CredentialItem = z.object({
  id: z.string(),
  kind: z.enum(["passkey"]),
  name: z.string(),
  createdAt: z.date().nullable(),
  lastUsedAt: z.date().nullable(),
});

export const listCredentialsRoute = classifyRoute(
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

export const deleteCredentialRoute = classifyRoute(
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

export function mountUserCredentials(app: OpenAPIHono<PrincipalEnv>, deps: IdpDeps) {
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
        // A user's own session removing its own passkey needs no scope, and its
        // session was resolved from the account's live state: no owner lock.
        // Anyone else is judged on its authority now, first
        // (src/idp/authority.ts): the owner lock, then the caller's own rows.
        let current = p;
        if (!(p.kind === "user" && p.userId === userId)) {
          const entitled = await entitlementOf(tx, p.principalId, deps.config.scopePrefix);
          if (entitled === null) throw principalDisabled();
          current = withEntitlement(p, entitled);
          assertCanWriteUser(current, userId, c.get("scopePrefix"));
        }
        // Then the target's user row, as every writer that locks it does.
        const { owner, entitled: held } = await lockEntitlement(tx, userId);
        assertCanChangeUserCredentials(current, { userId, owner, entitled: held }, c.get("scopePrefix"));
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
