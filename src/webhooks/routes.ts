import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { assertStillHolds, currentAuthority } from "../core/auth/authority.js";
import { type PrincipalEnv, requireScope, type SignedIn, signInRequired } from "../core/auth/principal.js";
import { hasScope, SCOPE, type Scope } from "../core/auth/scopes.js";
import { assertSignedInSince } from "../core/auth/signedOut.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { problemResponse } from "../http/fields.js";
import { refuseIdempotencyKey, replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, encodeCursor, listParamsSchema } from "../http/pagination.js";
import { notFound, Problem } from "../http/problems.js";
import { UUID_RE } from "../ids.js";
import { refreshAudience } from "../notifications/audience.js";
import { notificationType } from "../notifications/catalog.js";
import { classifyRoute } from "../policy/credentials.js";
import {
  administersWebhooks,
  ownsWebhook,
  presentDelivery,
  presentWebhook,
  presentWebhookForAdmin,
} from "../policy/webhooks.js";
import { resolveTarget, WebhookTargetError } from "./ssrf.js";
import {
  createWebhook,
  deleteWebhook,
  findWebhook,
  listDeliveries,
  listWebhooks,
  pingWebhook,
  retryDelivery,
  rotateSecret,
  updateWebhook,
  type WebhookRow,
} from "./store.js";

// Webhooks over HTTP (issue #4, R25): a caller registers receivers for their
// own notifications, sees each one's delivery log, tests and retries; an admin
// lists everyone's and can turn one off.

const Webhook = z
  .object({
    id: z.string(),
    url: z.string(),
    description: z.string().nullable(),
    types: z
      .array(z.string())
      .nullable()
      .openapi({ description: "null: every type the owner gets by webhook" }),
    enabled: z.boolean(),
    disabledReason: z.string().nullable(),
    disabledAt: z.string().datetime().nullable(),
    lastSuccessAt: z.string().datetime().nullable(),
    failedInRow: z.number().int().openapi({ description: "Deliveries given up on since the last success" }),
    previousSecretExpiresAt: z
      .string()
      .datetime()
      .nullable()
      .openapi({ description: "While set, the secret before the last rotation still signs too" }),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("Webhook");

const WithSecret = Webhook.extend({
  secret: z.string().openapi({ description: "whsec_…, shown only now: keep it to verify signatures" }),
}).openapi("WebhookWithSecret");

const Delivery = z
  .object({
    id: z.string(),
    deliveryId: z
      .string()
      .openapi({ description: "The webhook-id header sent: ntf_<notification id>, or ping_<id>" }),
    notificationId: z.number().int().nullable(),
    status: z.enum(["pending", "succeeded", "failed", "skipped"]),
    attempts: z.number().int(),
    lastStatusCode: z.number().int().nullable(),
    lastLatencyMs: z.number().int().nullable(),
    lastError: z.string().nullable(),
    responseSnippet: z.string().nullable().openapi({ description: "The first 1 KB of the last response" }),
    createdAt: z.string().datetime(),
    finishedAt: z.string().datetime().nullable(),
  })
  .openapi("WebhookDelivery");

const types = z
  .array(z.string())
  .min(1)
  .max(20)
  .nullable()
  .openapi({ description: "Notification types to send; null for every type the owner gets by webhook" });

const description = z
  .string()
  .max(200)
  .refine((v) => !/\p{Cc}/u.test(v), "must not contain control characters")
  .nullable();

const CreateBody = z
  .object({ url: z.string().max(2000), description: description.optional(), types: types.optional() })
  .strict()
  .openapi("WebhookInput");
const PatchBody = z
  .object({
    url: z.string().max(2000).optional(),
    description: description.optional(),
    types: types.optional(),
    enabled: z
      .boolean()
      .optional()
      .openapi({ description: "true turns it back on and sends again what it missed in the last 3 days" }),
  })
  .strict()
  .openapi("WebhookPatch");

const Id = z.object({ id: z.string() });
const DeliveryParams = z.object({ id: z.string(), deliveryId: z.string() });
const DeliveryQuery = listParamsSchema.extend({
  status: z.enum(["pending", "succeeded", "failed", "skipped"]).optional(),
});

const read = { kind: "scoped", scopes: [SCOPE.webhooksRead] } as const;
const write = { kind: "scoped", scopes: [SCOPE.webhooksWrite] } as const;
const admin = { kind: "scoped", scopes: [SCOPE.systemAdmin] } as const;
const SECRET = "Its answer is a secret, so an Idempotency-Key is refused with 400.";

const notFoundResponse = problemResponse("No such webhook of the caller's (not-found)");
const listOf = <T extends z.ZodTypeAny>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });

const def = <R extends Parameters<typeof createRoute>[0]>(
  cfg: R,
  auth: typeof read | typeof write | typeof admin,
) => classifyRoute(createRoute(cfg), auth);

const json = (schema: z.ZodTypeAny, description: string) => ({
  description,
  content: { "application/json": { schema } },
});

const listRoute = def(
  {
    method: "get",
    path: "/v1/webhooks",
    tags: ["webhooks"],
    operationId: "webhooks.list",
    summary: "The caller's own webhooks",
    middleware: [requireScope(SCOPE.webhooksRead)] as const,
    request: { query: listParamsSchema },
    responses: { 200: json(listOf(Webhook), "Oldest first") },
  },
  read,
);
const createRouteDef = def(
  {
    method: "post",
    path: "/v1/webhooks",
    tags: ["webhooks"],
    operationId: "webhooks.create",
    summary: "Register a webhook",
    middleware: [requireScope(SCOPE.webhooksWrite), refuseIdempotencyKey(SECRET)] as const,
    description:
      "The webhook receives the caller's own notifications, never more than the caller and the registering token " +
      "may see, signed per Standard Webhooks. The URL must be https and resolve only to public addresses. " +
      `At most 10 per caller. ${SECRET}`,
    request: { body: { content: { "application/json": { schema: CreateBody } }, required: true } },
    responses: {
      201: json(WithSecret, "Registered; the secret is shown only now"),
      400: problemResponse("A URL that is not allowed, or a type the caller does not get (validation)"),
      404: problemResponse("Webhooks are turned off on this server (webhooks-off)"),
      409: problemResponse("Already 10 webhooks (too-many-webhooks)"),
    },
  },
  write,
);
const getRoute = def(
  {
    method: "get",
    path: "/v1/webhooks/{id}",
    tags: ["webhooks"],
    operationId: "webhooks.get",
    summary: "One of the caller's webhooks",
    middleware: [requireScope(SCOPE.webhooksRead)] as const,
    request: { params: Id },
    responses: { 200: json(Webhook, "The webhook"), 404: notFoundResponse },
  },
  read,
);
const patchRoute = def(
  {
    method: "patch",
    path: "/v1/webhooks/{id}",
    tags: ["webhooks"],
    operationId: "webhooks.update",
    summary: "Change a webhook",
    middleware: [requireScope(SCOPE.webhooksWrite)] as const,
    description: "Changes only the fields named. Accepts Idempotency-Key.",
    request: { params: Id, body: { content: { "application/json": { schema: PatchBody } }, required: true } },
    responses: {
      200: json(Webhook, "The webhook as it is now"),
      400: problemResponse("validation"),
      404: notFoundResponse,
    },
  },
  write,
);
const deleteRouteDef = def(
  {
    method: "delete",
    path: "/v1/webhooks/{id}",
    tags: ["webhooks"],
    operationId: "webhooks.delete",
    summary: "Remove a webhook",
    middleware: [requireScope(SCOPE.webhooksWrite)] as const,
    description: "Nothing more is sent. Its delivery log stays until pruned. Accepts Idempotency-Key.",
    request: { params: Id },
    responses: { 204: { description: "Removed" }, 404: notFoundResponse },
  },
  write,
);
const rotateRoute = def(
  {
    method: "post",
    path: "/v1/webhooks/{id}/rotate-secret",
    tags: ["webhooks"],
    operationId: "webhooks.rotateSecret",
    summary: "Give a webhook a new secret",
    middleware: [requireScope(SCOPE.webhooksWrite), refuseIdempotencyKey(SECRET)] as const,
    description: `The old secret still signs (a second signature) for 24 hours. ${SECRET}`,
    request: { params: Id },
    responses: { 200: json(WithSecret, "The new secret, shown only now"), 404: notFoundResponse },
  },
  write,
);
const pingRoute = def(
  {
    method: "post",
    path: "/v1/webhooks/{id}/ping",
    tags: ["webhooks"],
    operationId: "webhooks.ping",
    summary: "Send a test delivery",
    middleware: [requireScope(SCOPE.webhooksWrite)] as const,
    description:
      "A webhook.ping delivery, signed like any other. While one is pending, that one is sent again now " +
      "instead of another. Accepts Idempotency-Key.",
    request: { params: Id },
    responses: {
      202: json(Delivery, "Queued"),
      404: problemResponse("No such webhook (not-found), or webhooks are off (webhooks-off)"),
    },
  },
  write,
);
const deliveriesRoute = def(
  {
    method: "get",
    path: "/v1/webhooks/{id}/deliveries",
    tags: ["webhooks"],
    operationId: "webhooks.deliveries",
    summary: "A webhook's delivery log, newest first",
    middleware: [requireScope(SCOPE.webhooksRead)] as const,
    request: { params: Id, query: DeliveryQuery },
    responses: { 200: json(listOf(Delivery), "Newest first"), 404: notFoundResponse },
  },
  read,
);
const retryRoute = def(
  {
    method: "post",
    path: "/v1/webhooks/{id}/deliveries/{deliveryId}/retry",
    tags: ["webhooks"],
    operationId: "webhooks.retryDelivery",
    summary: "Send one delivery again now",
    middleware: [requireScope(SCOPE.webhooksWrite)] as const,
    description: "Whatever became of it. Accepts Idempotency-Key.",
    request: { params: DeliveryParams },
    responses: {
      202: json(Delivery, "Queued"),
      404: problemResponse("No such webhook or delivery (not-found)"),
    },
  },
  write,
);
const adminListRoute = def(
  {
    method: "get",
    path: "/v1/admin/webhooks",
    tags: ["webhooks"],
    operationId: "webhooks.adminList",
    summary: "Every webhook",
    middleware: [requireScope(SCOPE.systemAdmin)] as const,
    request: { query: listParamsSchema },
    responses: { 200: json(listOf(Webhook.extend({ principalId: z.string() })), "Oldest first") },
  },
  admin,
);
const adminDisableRoute = def(
  {
    method: "put",
    path: "/v1/admin/webhooks/{id}/disabled",
    tags: ["webhooks"],
    operationId: "webhooks.adminDisable",
    summary: "Turn anyone's webhook off",
    middleware: [requireScope(SCOPE.systemAdmin)] as const,
    description: "Its owner can turn it back on. Accepts Idempotency-Key.",
    request: { params: Id },
    responses: { 200: json(Webhook.extend({ principalId: z.string() }), "Off"), 404: notFoundResponse },
  },
  admin,
);

const caller = (c: Context<PrincipalEnv>): SignedIn => {
  const p = c.get("principal");
  if (p.kind === "anonymous") throw signInRequired(c);
  return p;
};
const idOf = (s: string) => (UUID_RE.test(s) ? s.toLowerCase() : null);
const noSuchWebhook = () => notFound("Webhook not found");
const badInput = (detail: string) => new Problem(400, "validation", "Bad Request", detail);
const webhooksOff = () =>
  new Problem(404, "webhooks-off", "Webhooks Off", "Webhooks are turned off on this server (WEBHOOKS)");

function checkTypes(p: SignedIn, given: string[] | null | undefined) {
  if (!given) return;
  for (const t of given) {
    const def = notificationType(t);
    if (!def) throw badInput(`types: ${t} is not a notification type`);
    if (!def.webhook) throw badInput(`types: ${t} is not sent by webhook`);
    if (!def.scopes.some((s) => hasScope(p.scopes, s)))
      throw badInput(`types: ${t} is not a type this caller gets`);
  }
}

export function mountWebhookRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const cfg = deps.config.notifications;
  const allow = { allowHttp: cfg.webhookAllowHttp, allowedCidrs: cfg.webhookAllowedCidrs };

  const checkUrl = async (url: string) => {
    try {
      await resolveTarget(url, allow);
    } catch (err) {
      if (err instanceof WebhookTargetError) throw badInput(`url: ${err.message}`);
      throw err;
    }
  };

  // The caller's authority now, first in the write's transaction (AGENTS.md).
  const authority = (c: Context<PrincipalEnv>, p: SignedIn, scope: Scope) => ({
    config: { isolationLevel: "read committed" } as const,
    current: async (tx: Tx) => {
      const current = await currentAuthority(tx, deps.builtin, p);
      // A webhook outlives the token that made it, as a push subscription does.
      if (scope === SCOPE.webhooksWrite) await assertSignedInSince(tx, p);
      assertStillHolds(current, scope, c.get("scopePrefix"));
      return current;
    },
  });

  const run = async <T>(
    c: Context<PrincipalEnv>,
    scope: Scope,
    method: string,
    path: string,
    status: number,
    body: (tx: Tx, current: SignedIn) => Promise<T | undefined>,
  ): Promise<T> => {
    const p = caller(c);
    const a = authority(c, p, scope);
    const out = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      method,
      path,
      async (tx, current) => {
        const result = await body(tx, current);
        if (result === undefined) throw noSuchWebhook();
        return { status, body: result as Record<string, unknown> };
      },
      a.config,
      a.current,
    );
    return out.body as T;
  };

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    await refreshAudience(deps.db, p);
    const { limit, cursor } = c.req.valid("query");
    const rows = await listWebhooks(deps.db, {
      principalId: p.principalId,
      limit,
      ...(cursor ? { after: decodeIdCursor(cursor).id } : {}),
    });
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return c.json(
      {
        items: items.map(presentWebhook),
        nextCursor: rows.length > limit && last ? encodeCursor({ id: last.id }) : null,
      },
      200,
    );
  });

  app.openapi(createRouteDef, async (c) => {
    const p = caller(c);
    await refreshAudience(deps.db, p);
    if (!cfg.webhooks) throw webhooksOff();
    const input = c.req.valid("json") as z.infer<typeof CreateBody>;
    checkTypes(p, input.types);
    await checkUrl(input.url);
    const a = authority(c, p, SCOPE.webhooksWrite);
    const row = await deps.db.transaction(async (tx) => {
      const current = await a.current(tx);
      return createWebhook(tx, current, {
        url: input.url,
        description: input.description?.trim() || null,
        types: input.types ?? null,
      });
    }, a.config);
    return c.json({ ...presentWebhook(row), secret: row.secret }, 201);
  });

  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findWebhook(deps.db, id) : undefined;
    if (!row || !ownsWebhook(p, row)) throw noSuchWebhook();
    return c.json(presentWebhook(row), 200);
  });

  app.openapi(patchRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const patch = c.req.valid("json") as z.infer<typeof PatchBody>;
    checkTypes(p, patch.types);
    if (patch.url !== undefined) await checkUrl(patch.url);
    const body = await run(
      c,
      SCOPE.webhooksWrite,
      "PATCH",
      `/v1/webhooks/${id}`,
      200,
      async (tx, current) => {
        if (!id) return undefined;
        const row = await updateWebhook(
          tx,
          id,
          {
            ...patch,
            ...(patch.description !== undefined ? { description: patch.description?.trim() || null } : {}),
          },
          (r) => ownsWebhook(current, r),
        );
        return row ? presentWebhook(row) : undefined;
      },
    );
    deps.jobs?.wake();
    return c.json(body, 200);
  });

  app.openapi(deleteRouteDef, async (c) => {
    const id = idOf(c.req.valid("param").id);
    await run(c, SCOPE.webhooksWrite, "DELETE", `/v1/webhooks/${id}`, 204, async (tx, current) =>
      id && (await deleteWebhook(tx, id, (r) => ownsWebhook(current, r))) ? {} : undefined,
    );
    return c.body(null, 204);
  });

  app.openapi(rotateRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const a = authority(c, p, SCOPE.webhooksWrite);
    const row = await deps.db.transaction(async (tx) => {
      const current = await a.current(tx);
      return id ? rotateSecret(tx, id, (r) => ownsWebhook(current, r)) : undefined;
    }, a.config);
    if (!row) throw noSuchWebhook();
    return c.json({ ...presentWebhook(row), secret: row.secret }, 200);
  });

  app.openapi(pingRoute, async (c) => {
    if (!cfg.webhooks) throw webhooksOff();
    const id = idOf(c.req.valid("param").id);
    const body = await run(
      c,
      SCOPE.webhooksWrite,
      "POST",
      `/v1/webhooks/${id}/ping`,
      202,
      async (tx, current) => {
        const d = id ? await pingWebhook(tx, id, (r) => ownsWebhook(current, r)) : undefined;
        return d ? presentDelivery(d) : undefined;
      },
    );
    deps.jobs?.wake();
    return c.json(body, 202);
  });

  app.openapi(deliveriesRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const { limit, cursor, status } = c.req.valid("query");
    const hook = id ? await findWebhook(deps.db, id) : undefined;
    if (!hook || !ownsWebhook(p, hook)) throw noSuchWebhook();
    const rows = await listDeliveries(deps.db, hook.id, {
      limit,
      ...(cursor ? { before: decodeIdCursor(cursor).id } : {}),
      ...(status ? { status } : {}),
    });
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return c.json(
      {
        items: items.map(presentDelivery),
        nextCursor: rows.length > limit && last ? encodeCursor({ id: last.id }) : null,
      },
      200,
    );
  });

  app.openapi(retryRoute, async (c) => {
    const params = c.req.valid("param");
    const id = idOf(params.id);
    const deliveryId = idOf(params.deliveryId);
    const body = await run(
      c,
      SCOPE.webhooksWrite,
      "POST",
      `/v1/webhooks/${id}/deliveries/${deliveryId}/retry`,
      202,
      async (tx, current) => {
        if (!id || !deliveryId) return undefined;
        const d = await retryDelivery(tx, id, deliveryId, (r) => ownsWebhook(current, r));
        return d ? presentDelivery(d) : undefined;
      },
    );
    deps.jobs?.wake();
    return c.json(body, 202);
  });

  app.openapi(adminListRoute, async (c) => {
    const p = caller(c);
    if (!administersWebhooks(p)) throw noSuchWebhook();
    const { limit, cursor } = c.req.valid("query");
    const rows = await listWebhooks(deps.db, {
      limit,
      ...(cursor ? { after: decodeIdCursor(cursor).id } : {}),
    });
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return c.json(
      {
        items: items.map(presentWebhookForAdmin),
        nextCursor: rows.length > limit && last ? encodeCursor({ id: last.id }) : null,
      },
      200,
    );
  });

  app.openapi(adminDisableRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const body = await run(
      c,
      SCOPE.systemAdmin,
      "PUT",
      `/v1/admin/webhooks/${id}/disabled`,
      200,
      async (tx, current) => {
        if (!id || !administersWebhooks(current)) return undefined;
        const row = await updateWebhook(
          tx,
          id,
          { enabled: false, disabledReason: "turned off by an administrator" },
          () => true,
        );
        return row ? presentWebhookForAdmin(row as WebhookRow) : undefined;
      },
    );
    return c.json(body, 200);
  });
}
