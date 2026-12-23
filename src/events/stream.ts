import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { and, desc, eq, gt, lt, max, type SQL } from "drizzle-orm";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { events } from "../db/schema/index.js";
import { decodeOrderedNumberCursor, orderedCursor, orderParam } from "../http/listFilters.js";
import { listParamsSchema, page } from "../http/pagination.js";
import { classifyRoute } from "../policy/credentials.js";
import { presentEventPayload } from "./changes.js";
import type { EventRow } from "./journal.js";
import { eventVisibleTo } from "./policy.js";
import { type RowBus, serveStream } from "./sse.js";

const Filter = z.object({
  entityKind: z.string().optional(),
  entityId: z.string().optional(),
  since: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});

// onGap means the bus lost events it cannot redeliver. The subscriber ends,
// and the client resumes from the events table with Last-Event-ID.
export type EventBus = RowBus<EventRow>;

export function envelope(e: EventRow) {
  return {
    entityKind: e.entityKind,
    entityId: e.entityId,
    secondaryKind: e.secondaryKind,
    secondaryId: e.secondaryId,
    actorKind: e.actorKind,
    clientId: e.clientId,
    occurredAt: e.occurredAt.toISOString(),
  };
}

function matches(f: z.infer<typeof Filter>, e: EventRow) {
  return (!f.entityKind || e.entityKind === f.entityKind) && (!f.entityId || e.entityId === f.entityId);
}

function entityConds(f: { entityKind?: string | undefined; entityId?: string | undefined }): SQL[] {
  const conds: SQL[] = [];
  if (f.entityKind) conds.push(eq(events.entityKind, f.entityKind));
  if (f.entityId) conds.push(eq(events.entityId, f.entityId));
  return conds;
}

// A frame carries the envelope and the payload, the payload cut down to the
// fields this caller sees on the record itself, exactly as GET /v1/events
// shows it (review D11).
function frame(principal: SignedIn, e: EventRow) {
  const data = { ...envelope(e), payload: presentEventPayload(principal, e.entityKind, e.payload) };
  return `id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify(data)}\n\n`;
}

// One journal row as GET /v1/events answers it. A stream frame's data holds the
// envelope and the payload of the same row; its id and type are the frame's
// own id and event fields.
const Event = z
  .object({
    id: z.number().int().openapi({ description: "Also the stream's event id, and the list's order" }),
    occurredAt: z.string().datetime(),
    type: z.string().openapi({ description: "Such as trip.dispatched or load.updated" }),
    entityKind: z.string(),
    entityId: z.string(),
    secondaryKind: z.string().nullable(),
    secondaryId: z.string().nullable(),
    actorKind: z
      .string()
      .openapi({ description: "system, anonymous, device, user or service; apikey on old rows" }),
    actorId: z.string().nullable(),
    onBehalfOfUserId: z.string().nullable(),
    clientId: z
      .string()
      .nullable()
      .openapi({
        description:
          "The OAuth client whose access token acted: the program, where actorId is the person or service it " +
          "acted for. An https address for a program that signs in by one. Null for a device, the system, and " +
          "events from before this was recorded",
      }),
    severity: z.string(),
    payload: z.record(z.string(), z.unknown()).openapi({
      description:
        "What changed, cut down to the fields this caller sees on the record itself. A change carries changed, before and after.",
    }),
  })
  .openapi("Event");

const ListQuery = listParamsSchema.merge(Filter).extend({ order: orderParam });

const listEventsRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/events",
    tags: ["events"],
    operationId: "events.list",
    middleware: [requireScope(SCOPE.eventsRead)],
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Events",
        content: {
          "application/json": {
            schema: z.object({ items: z.array(Event), nextCursor: z.string().nullable() }),
          },
        },
      },
    },
  }),
  { kind: "scoped", scopes: [SCOPE.eventsRead] },
);

const streamEventsRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/events/stream",
    tags: ["events"],
    operationId: "events.stream",
    middleware: [requireScope(SCOPE.eventsRead)],
    request: { query: Filter },
    responses: {
      200: {
        description:
          "Server-sent events: id is the event's id, event its type, data the Event's other fields but actorId, onBehalfOfUserId and severity",
        content: { "text/event-stream": { schema: z.string() } },
      },
    },
  }),
  { kind: "scoped", scopes: [SCOPE.eventsRead] },
);

export function mountEventRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(listEventsRoute, async (c) => {
    const { limit, cursor, since, order, ...f } = c.req.valid("query");
    const conds = entityConds(f);
    if (since !== undefined) conds.push(gt(events.id, since));
    if (cursor) {
      const after = decodeOrderedNumberCursor(cursor, order);
      conds.push(order === "newest" ? lt(events.id, after) : gt(events.id, after));
    }
    const rows = await deps.db
      .select()
      .from(events)
      .where(and(...conds))
      .orderBy(order === "newest" ? desc(events.id) : events.id)
      .limit(limit + 1);
    // nextCursor must reflect the raw (limit+1) page boundary, not what
    // survives visibility filtering. Otherwise a page whose invisible rows
    // land inside the window would falsely report end-of-list.
    const { nextCursor } = page(rows, limit, (e) => orderedCursor(e.id, order));
    const principal = c.get("principal");
    // Old and new values are cut down to the fields this caller sees on the
    // record itself (src/events/changes.ts).
    const items = rows
      .slice(0, limit)
      .filter((e) => eventVisibleTo(principal, e))
      .map((e) => ({
        ...e,
        occurredAt: e.occurredAt.toISOString(),
        payload: presentEventPayload(principal, e.entityKind, e.payload) as Record<string, unknown>,
      }));
    return c.json({ items, nextCursor }, 200);
  });

  app.openapi(streamEventsRoute, async (c) => {
    const f = c.req.valid("query");
    return serveStream(
      c,
      deps,
      (principal) => ({
        name: "events",
        bus: deps.eventBus,
        page: (after, limit) =>
          deps.db
            .select()
            .from(events)
            .where(and(gt(events.id, after), ...entityConds(f)))
            .orderBy(events.id)
            .limit(limit),
        head: async () => {
          const [row] = await deps.db
            .select({ top: max(events.id) })
            .from(events)
            .where(and(...entityConds(f)));
          return row?.top ?? 0;
        },
        visible: (e) => matches(f, e) && eventVisibleTo(principal, e),
        frame: (e) => frame(principal, e),
      }),
      f.since,
    );
  });
}
