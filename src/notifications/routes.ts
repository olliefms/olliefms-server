import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { and, desc, eq, gt, isNull, lt, lte, max, type SQL, sql } from "drizzle-orm";
import type { Context } from "hono";
import {
  isSignedIn,
  type PrincipalEnv,
  requireScope,
  type SignedIn,
  signInRequired,
} from "../core/auth/principal.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { notification, notificationSetting } from "../db/schema/index.js";
import { type StreamSource, serveStream } from "../events/sse.js";
import { refuseIdempotencyKey } from "../http/idempotency.js";
import { decodeOrderedNumberCursor, orderedCursor, orderParam } from "../http/listFilters.js";
import { countOf, listParamsSchema, page, pageSchema } from "../http/pagination.js";
import { notFound, Problem } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import {
  type NotificationView,
  notificationReach,
  notificationVisibleTo,
  presentNotification,
} from "../policy/notifications.js";
import { refreshAudience } from "./audience.js";
import {
  type NotificationType,
  type NotificationTypeName,
  notificationType,
  notificationTypeNames,
} from "./catalog.js";
import type { NotificationRow } from "./create.js";

// The caller's own notifications: list, mark read, and their own stream.
// Plain routes, not actions: marking read writes no event.

const Notification = z
  .object({
    id: z.number().int().openapi({ description: "Also the stream's event id, and the list's order" }),
    type: z.string().openapi({
      description:
        "One of the notification types (GET /v1/me/notification-settings lists them); rows from before R25 may hold other text",
    }),
    entityKind: z.string().nullable(),
    entityId: z.string().nullable(),
    payload: z.record(z.string(), z.unknown()),
    title: z
      .string()
      .openapi({ description: "What it says, in the words its push message has (US English)" }),
    body: z.string().openapi({ description: "A line more; may be empty" }),
    path: z.string().openapi({ description: "The app route to open" }),
    urgency: z.enum(["high", "normal"]),
    createdAt: z.string().datetime(),
    readAt: z.string().datetime().nullable(),
    causeEventId: z
      .number()
      .int()
      .nullable()
      .openapi({ description: "The event that caused it, if one did" }),
  })
  .openapi("Notification");

const ListQuery = listParamsSchema.extend({
  order: orderParam,
  unread: z.enum(["true", "false"]).optional().openapi({ description: "true: only those not yet read" }),
});

const NotificationId = z.object({ id: z.string() });

const problemResponse = (description: string) => ({
  description,
  content: {
    "application/problem+json": {
      schema: z.object({
        type: z.string(),
        title: z.string(),
        status: z.number().int(),
        detail: z.string().optional(),
      }),
    },
  },
});

// Marking read is idempotent by itself, so nothing is recorded for a replay.
const NO_IDEMPOTENCY =
  "An Idempotency-Key is refused with 400: the response is never recorded for a replay, and none is needed.";

const read = { kind: "scoped", scopes: [SCOPE.notificationsRead] } as const;
const write = { kind: "scoped", scopes: [SCOPE.notificationsWrite] } as const;

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/notifications",
    tags: ["notifications"],
    operationId: "notifications.list",
    summary: "List the caller's own notifications, oldest or newest first",
    middleware: [requireScope(SCOPE.notificationsRead)],
    request: { query: ListQuery },
    responses: {
      200: {
        description: "The caller's notifications",
        content: {
          "application/json": {
            schema: pageSchema(Notification),
          },
        },
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  }),
  read,
);

const markReadRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/notifications/{id}/read",
    tags: ["notifications"],
    operationId: "notifications.markRead",
    summary: "Mark one of the caller's own notifications read",
    description:
      "Sets readAt once; marking a read notification again changes nothing, so a retry is safe as it " +
      `is. ${NO_IDEMPOTENCY} Another principal's notification, or none, is 404.`,
    middleware: [requireScope(SCOPE.notificationsWrite), refuseIdempotencyKey(NO_IDEMPOTENCY)],
    request: { params: NotificationId },
    responses: {
      200: {
        description: "The notification as it is now",
        content: { "application/json": { schema: Notification } },
      },
      400: problemResponse("An Idempotency-Key (validation)"),
      404: problemResponse("No such notification of the caller's (not-found)"),
    },
  }),
  write,
);

const MarkAllBody = z
  .object({
    upTo: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).openapi({
      description: "The id of the newest notification the person was shown. Any later one stays unread",
    }),
  })
  .strict();

const markAllReadRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/notifications/read",
    tags: ["notifications"],
    operationId: "notifications.markAllRead",
    summary: "Mark the caller's own notifications read, up to one",
    description:
      "Sets readAt on every unread notification of the caller's whose id is upTo or lower, whatever page it " +
      "is on. One that arrives meanwhile has a higher id and stays unread. A retry is safe as it is and " +
      `marks nothing more. ${NO_IDEMPOTENCY}`,
    middleware: [requireScope(SCOPE.notificationsWrite), refuseIdempotencyKey(NO_IDEMPOTENCY)],
    request: { body: { content: { "application/json": { schema: MarkAllBody } }, required: true } },
    responses: {
      200: {
        description: "How many were unread and are now read",
        content: { "application/json": { schema: z.object({ marked: z.number().int() }) } },
      },
      400: problemResponse("A bad upTo, or an Idempotency-Key (validation)"),
    },
  }),
  write,
);

const streamRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/notifications/stream",
    tags: ["notifications"],
    operationId: "notifications.stream",
    summary: "Server-sent stream of the caller's own notifications",
    description:
      "The same rules as the events stream: it ends at the credential's expiry and within one heartbeat of " +
      "the principal being disabled; reconnect with Last-Event-ID to replay what was missed. Each frame is " +
      "`event: notification` with the notification as its data.",
    middleware: [requireScope(SCOPE.notificationsRead)],
    responses: {
      200: {
        description: "Server-sent event stream of notifications",
        content: { "text/event-stream": { schema: z.string() } },
      },
    },
  }),
  read,
);

const Setting = z
  .object({
    type: z.string(),
    inApp: z.boolean().openapi({ description: "Off: it still arrives, already read, for push and webhooks" }),
    push: z.boolean(),
    webhook: z.boolean(),
    webhookOffered: z.boolean().openapi({ description: "false: this type is never sent by webhook" }),
  })
  .openapi("NotificationSetting");

const SettingsBody = z.object({
  items: z
    .array(
      z
        .object({
          type: z.string(),
          inApp: z.boolean().optional(),
          push: z.boolean().optional(),
          webhook: z.boolean().optional(),
        })
        .strict(),
    )
    .max(50),
});

const settingsRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/me/notification-settings",
    tags: ["notifications"],
    operationId: "notifications.settings",
    summary: "The notification types the caller receives, and which channels each uses",
    description: "Every type is on for every channel until turned off.",
    middleware: [requireScope(SCOPE.notificationsRead)],
    responses: {
      200: {
        description: "One entry per type the caller's scopes receive",
        content: { "application/json": { schema: z.object({ items: z.array(Setting) }) } },
      },
    },
  }),
  read,
);

const putSettingsRoute = classifyRoute(
  createRoute({
    method: "put",
    path: "/v1/me/notification-settings",
    tags: ["notifications"],
    operationId: "notifications.updateSettings",
    summary: "Turn notification types on or off per channel",
    description: "Changes only the types and channels named. A retry is safe as it is.",
    middleware: [requireScope(SCOPE.notificationsWrite)],
    request: { body: { content: { "application/json": { schema: SettingsBody } }, required: true } },
    responses: {
      200: {
        description: "Every setting as it is now",
        content: { "application/json": { schema: z.object({ items: z.array(Setting) }) } },
      },
      400: problemResponse("A type the caller does not receive (validation)"),
    },
  }),
  write,
);

const caller = (c: Context<PrincipalEnv>): SignedIn => {
  const p = c.get("principal");
  if (!isSignedIn(p)) throw signInRequired(c);
  return p;
};

// Ids are bigserials. Anything else names no notification.
const idOf = (given: string): number | null => {
  if (!/^\d{1,16}$/.test(given)) return null;
  const id = Number(given);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const noSuchNotification = () => notFound("Notification not found");

// Every field is shown to the recipient: the mask is the whole view.
const view = (row: NotificationRow) => presentNotification(row) as NotificationView;

function frame(row: NotificationRow) {
  return `id: ${row.id}\nevent: notification\ndata: ${JSON.stringify(view(row))}\n\n`;
}

// The stream's rows for one caller. Replay filters to the caller in SQL, and
// visible() checks every row again, live or replayed.
export function notificationSource(
  deps: Pick<AppDeps, "db" | "notificationBus">,
  principal: SignedIn,
): StreamSource<NotificationRow> {
  return {
    name: "notifications",
    bus: deps.notificationBus,
    page: (after, limit) =>
      deps.db
        .select()
        .from(notification)
        .where(and(gt(notification.id, after), notificationReach(principal)))
        .orderBy(notification.id)
        .limit(limit),
    head: async () => {
      const [row] = await deps.db
        .select({ top: max(notification.id) })
        .from(notification)
        .where(notificationReach(principal));
      return row?.top ?? 0;
    },
    visible: (row) => notificationVisibleTo(principal, row),
    frame,
  };
}

export function mountNotificationRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    await refreshAudience(deps.db, p);
    const { limit, cursor, offset, total, unread, order } = c.req.valid("query");
    const conds: SQL[] = [notificationReach(p)];
    const newest = order === "newest";
    if (unread === "true") conds.push(isNull(notification.readAt));
    const filters = and(...conds);
    const after = cursor
      ? (newest ? lt : gt)(notification.id, decodeOrderedNumberCursor(cursor, order))
      : undefined;
    const rows = await deps.db
      .select()
      .from(notification)
      .where(and(filters, after))
      .orderBy(newest ? desc(notification.id) : notification.id)
      .limit(limit + 1)
      .offset(offset ?? 0);
    const listed = { rows, total: await countOf(deps.db, { limit, total }, notification, filters) };
    const { items, ...more } = page(listed, limit, (row) => orderedCursor(row.id, order));
    return c.json({ items: items.map(view), ...more }, 200);
  });

  app.openapi(markReadRoute, async (c) => {
    const p = caller(c);
    await refreshAudience(deps.db, p);
    const id = idOf(c.req.valid("param").id);
    if (id === null) throw noSuchNotification();
    // Only an unread row is written; a read one is answered as it is.
    const [changed] = await deps.db
      .update(notification)
      .set({ readAt: sql`now()` })
      .where(and(eq(notification.id, id), notificationReach(p), isNull(notification.readAt)))
      .returning();
    const row =
      changed ??
      (
        await deps.db
          .select()
          .from(notification)
          .where(and(eq(notification.id, id), notificationReach(p)))
      )[0];
    if (!row) throw noSuchNotification();
    return c.json(view(row), 200);
  });

  app.openapi(markAllReadRoute, async (c) => {
    const p = caller(c);
    await refreshAudience(deps.db, p);
    const { upTo } = c.req.valid("json");
    const { rowCount } = await deps.db
      .update(notification)
      .set({ readAt: sql`now()` })
      .where(and(notificationReach(p), isNull(notification.readAt), lte(notification.id, upTo)));
    return c.json({ marked: rowCount ?? 0 }, 200);
  });

  app.openapi(streamRoute, async (c) => {
    const p = c.get("principal");
    if (isSignedIn(p) && c.req.method !== "HEAD") await refreshAudience(deps.db, p);
    return serveStream(c, deps, (principal) => notificationSource(deps, principal));
  });

  app.openapi(settingsRoute, async (c) => {
    const p = caller(c);
    await refreshAudience(deps.db, p);
    return c.json({ items: await settingsOf(deps.db, p) }, 200);
  });

  app.openapi(putSettingsRoute, async (c) => {
    const p = caller(c);
    await refreshAudience(deps.db, p);
    const { items } = c.req.valid("json");
    const offered = new Set(typesFor(p));
    for (const s of items) {
      if (!offered.has(s.type as NotificationTypeName))
        throw new Problem(
          400,
          "validation",
          "Bad Request",
          `items: ${s.type} is not a type this caller receives`,
        );
    }
    await deps.db.transaction(async (tx) => {
      for (const s of items) {
        const set = {
          ...(s.inApp !== undefined ? { inApp: s.inApp } : {}),
          ...(s.push !== undefined ? { push: s.push } : {}),
          ...(s.webhook !== undefined ? { webhook: s.webhook } : {}),
        };
        await tx
          .insert(notificationSetting)
          .values({ principalId: p.principalId, type: s.type, ...set })
          .onConflictDoUpdate({
            target: [notificationSetting.principalId, notificationSetting.type],
            set: Object.keys(set).length ? set : { type: s.type },
          });
      }
    });
    return c.json({ items: await settingsOf(deps.db, p) }, 200);
  });
}

// The types a caller can receive: those whose scope they hold.
const typesFor = (p: SignedIn): NotificationTypeName[] =>
  notificationTypeNames().filter((t) => notificationType(t)?.scopes.some((s) => hasScope(p.scopes, s)));

async function settingsOf(db: AppDeps["db"], p: SignedIn) {
  const rows = await db
    .select()
    .from(notificationSetting)
    .where(eq(notificationSetting.principalId, p.principalId));
  return typesFor(p).map((type) => {
    const r = rows.find((x) => x.type === type);
    const def = notificationType(type) as NotificationType;
    return {
      type,
      inApp: r?.inApp ?? true,
      push: r?.push ?? true,
      webhook: def.webhook ? (r?.webhook ?? true) : false,
      webhookOffered: def.webhook,
    };
  });
}
