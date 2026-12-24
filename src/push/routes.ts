import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Context } from "hono";
import { type PrincipalEnv, requireScope, type SignedIn, signInRequired } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import { assertSignedInSince } from "../core/auth/signedOut.js";
import type { AppDeps } from "../core/http/deps.js";
import { pushSubscription } from "../db/schema/index.js";
import { problemResponse } from "../http/fields.js";
import { refuseIdempotencyKey } from "../http/idempotency.js";
import { notFound, Problem } from "../http/problems.js";
import { UUID_RE } from "../ids.js";
import { refreshAudience } from "../notifications/audience.js";
import { classifyRoute } from "../policy/credentials.js";
import { demoNow } from "../tenancy/service.js";
import { pushEndpointAllowed, vapidKeys } from "./keys.js";

// Web Push for the caller's own notifications (R25, decisions N8 and N9): the
// public key a browser subscribes with, and the caller's subscriptions.

export const MAX_SUBSCRIPTIONS = 10;

const read = { kind: "scoped", scopes: [SCOPE.notificationsRead] } as const;
const write = { kind: "scoped", scopes: [SCOPE.notificationsWrite] } as const;
const NO_KEY =
  "An Idempotency-Key is refused with 400: registering the same endpoint again is safe as it is.";

const Subscription = z
  .object({
    id: z.string(),
    endpoint: z.string(),
    userAgent: z.string().nullable(),
    createdAt: z.string().datetime(),
    lastSuccessAt: z.string().datetime().nullable(),
  })
  .openapi("PushSubscription");

const SubscribeBody = z
  .object({
    // The browser's PushSubscription.toJSON().
    endpoint: z.string().url().max(2000),
    expirationTime: z.number().nullable().optional(),
    keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
  })
  .openapi("PushSubscriptionInput");

const keyRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/push/key",
    tags: ["notifications"],
    operationId: "push.key",
    summary: "The server's VAPID public key, for PushManager.subscribe",
    middleware: [requireScope(SCOPE.notificationsRead)],
    responses: {
      200: {
        description: "The key, base64url",
        content: { "application/json": { schema: z.object({ publicKey: z.string() }) } },
      },
      404: problemResponse("Web Push is not set up on this server (push-off)"),
    },
  }),
  read,
);

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/push/subscriptions",
    tags: ["notifications"],
    operationId: "push.list",
    summary: "The caller's own push subscriptions",
    middleware: [requireScope(SCOPE.notificationsRead)],
    responses: {
      200: {
        description: "Oldest first",
        content: { "application/json": { schema: z.object({ items: z.array(Subscription) }) } },
      },
    },
  }),
  read,
);

const subscribeRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/push/subscriptions",
    tags: ["notifications"],
    operationId: "push.subscribe",
    summary: "Register a browser's push subscription for the caller",
    description:
      `The endpoint must be https on a known push service. At most ${MAX_SUBSCRIPTIONS} per caller: the ` +
      "oldest goes when another is added. The same endpoint again replaces its keys. Signing out everywhere " +
      "removes them all, and an access token from before it is refused here (401 invalid_token); a client that signs out of one browser removes that browser's itself. " +
      NO_KEY,
    middleware: [requireScope(SCOPE.notificationsWrite), refuseIdempotencyKey(NO_KEY)],
    request: { body: { content: { "application/json": { schema: SubscribeBody } }, required: true } },
    responses: {
      201: { description: "Registered", content: { "application/json": { schema: Subscription } } },
      400: problemResponse("Not a push service this server sends to (validation)"),
      404: problemResponse("Web Push is not set up on this server (push-off)"),
    },
  }),
  write,
);

const deleteRoute = classifyRoute(
  createRoute({
    method: "delete",
    path: "/v1/push/subscriptions/{id}",
    tags: ["notifications"],
    operationId: "push.unsubscribe",
    summary: "Remove one of the caller's push subscriptions",
    middleware: [requireScope(SCOPE.notificationsWrite), refuseIdempotencyKey(NO_KEY)],
    request: { params: z.object({ id: z.string() }) },
    responses: {
      204: { description: "Removed" },
      404: problemResponse("No such subscription of the caller's (not-found)"),
    },
  }),
  write,
);

const caller = (c: Context<PrincipalEnv>): SignedIn => {
  const p = c.get("principal");
  if (p.kind === "anonymous") throw signInRequired(c);
  return p;
};

const pushOff = () =>
  new Problem(
    404,
    "push-off",
    "Web Push Off",
    "This server sends no Web Push here: VAPID_SUBJECT is unset, or this is a demo",
  );

const view = (r: typeof pushSubscription.$inferSelect) => ({
  id: r.id,
  endpoint: r.endpoint,
  userAgent: r.userAgent,
  createdAt: r.createdAt.toISOString(),
  lastSuccessAt: r.lastSuccessAt?.toISOString() ?? null,
});

export function mountPushRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const cfg = deps.config.notifications;

  app.openapi(keyRoute, async (c) => {
    await refreshAudience(deps.db, caller(c));
    // A demo sends none (src/demo/gate.ts), so apps should not ask people for them.
    if (!cfg.vapidSubject || (await demoNow(deps.db))) throw pushOff();
    return c.json({ publicKey: (await vapidKeys(deps.db)).publicKey }, 200);
  });

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    await refreshAudience(deps.db, p);
    const rows = await deps.db
      .select()
      .from(pushSubscription)
      .where(eq(pushSubscription.principalId, p.principalId))
      .orderBy(asc(pushSubscription.createdAt));
    return c.json({ items: rows.map(view) }, 200);
  });

  app.openapi(subscribeRoute, async (c) => {
    const p = caller(c);
    await refreshAudience(deps.db, p);
    if (!cfg.vapidSubject) throw pushOff();
    const body = c.req.valid("json");
    if (!pushEndpointAllowed(body.endpoint, cfg.pushAllowedHosts))
      throw new Problem(
        400,
        "validation",
        "Bad Request",
        "endpoint: not a push service this server sends to",
      );
    const userAgent = c.req.header("user-agent")?.slice(0, 300) ?? null;
    const row = await deps.db.transaction(async (tx) => {
      await assertSignedInSince(tx, p);
      // An endpoint belongs to one browser profile: registering it again (for
      // this caller or another who signed in there) moves it.
      const [saved] = await tx
        .insert(pushSubscription)
        .values({
          principalId: p.principalId,
          endpoint: body.endpoint,
          p256dh: body.keys.p256dh,
          auth: body.keys.auth,
          userAgent,
        })
        .onConflictDoUpdate({
          target: [pushSubscription.tenantId, pushSubscription.endpoint],
          set: {
            principalId: p.principalId,
            p256dh: body.keys.p256dh,
            auth: body.keys.auth,
            userAgent,
            createdAt: new Date(),
            lastSuccessAt: null,
          },
        })
        .returning();
      const mine = await tx
        .select({ id: pushSubscription.id })
        .from(pushSubscription)
        .where(eq(pushSubscription.principalId, p.principalId))
        .orderBy(asc(pushSubscription.createdAt));
      const extra = mine.slice(0, Math.max(0, mine.length - MAX_SUBSCRIPTIONS)).map((r) => r.id);
      if (extra.length) await tx.delete(pushSubscription).where(inArray(pushSubscription.id, extra));
      return saved;
    });
    if (!row) throw new Error("push subscribe: no row");
    return c.json(view(row), 201);
  });

  app.openapi(deleteRoute, async (c) => {
    const p = caller(c);
    const id = c.req.valid("param").id;
    if (!UUID_RE.test(id)) throw notFound("Subscription not found");
    const gone = await deps.db
      .delete(pushSubscription)
      .where(and(eq(pushSubscription.id, id.toLowerCase()), eq(pushSubscription.principalId, p.principalId)))
      .returning({ id: pushSubscription.id });
    if (!gone.length) throw notFound("Subscription not found");
    return c.body(null, 204);
  });
}
