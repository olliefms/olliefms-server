import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { and, eq, gt, lt, max, type SQL } from "drizzle-orm";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { events } from "../db/schema/index.js";
import { decodeOrderedNumberCursor, orderedCursor, orderParam } from "../http/listFilters.js";
import { listParamsSchema, page } from "../http/pagination.js";
import { Problem } from "../http/problems.js";
import { UUID_RE } from "../ids.js";
import { classifyRoute } from "../policy/credentials.js";
import { presentEventPayload } from "./changes.js";
import type { EventRow } from "./journal.js";
import { type NamedEventRow, namesFor, readEvents } from "./names.js";
import { eventVisibleTo } from "./policy.js";
import { hasRelated, historyOf } from "./related.js";
import { type RowBus, serveStream } from "./sse.js";

const Filter = z.object({
  entityKind: z.string().optional(),
  entityId: z.string().optional(),
  since: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});

// onGap means the bus lost events it cannot redeliver. The subscriber ends,
// and the client resumes from the events table with Last-Event-ID.
export type EventBus = RowBus<NamedEventRow>;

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

function relatedCond(f: { entityKind?: string | undefined; entityId?: string | undefined }): SQL {
  if (!hasRelated(f.entityKind) || !f.entityId || !UUID_RE.test(f.entityId))
    throw new Problem(
      400,
      "validation",
      "Validation Failed",
      "related needs entityKind trip or load, and the entityId of one",
    );
  return historyOf(f.entityKind, f.entityId.toLowerCase());
}

// A frame carries the envelope and the payload, the payload cut down to the
// fields this caller sees on the record itself, exactly as GET /v1/events
// shows it (review D11).
function frame(principal: SignedIn, e: NamedEventRow) {
  const data = {
    ...envelope(e),
    ...namesFor(principal, e),
    payload: presentEventPayload(principal, e.entityKind, e.payload),
  };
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
    actorName: z
      .string()
      .nullable()
      .openapi({
        description:
          "Who acted, by the name that stands now: the person's or service's display name, or the unit number of " +
          "the truck a device is in. Null for the system, and for others' events when the caller is a driver or a truck's tablet",
      }),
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
    clientName: z
      .string()
      .nullable()
      .openapi({
        description:
          "The program's name now, safe to show as it is: a program an administrator registered has the name they " +
          "gave it; one that signs in by its address is followed by that address's host, such as Claude (claude.ai); " +
          "one that registered itself is followed by (unverified), since it chose the name. Null when clientId is " +
          "null, the program gave no name, is no longer registered or is not known to this server, or actorName is " +
          "withheld. A stream may show a name changed in the last minute as it was",
      }),
    severity: z.string(),
    payload: z.record(z.string(), z.unknown()).openapi({
      description:
        "What changed, cut down to the fields this caller sees on the record itself. A change carries changed, before and after.",
    }),
  })
  .openapi("Event");

const ListQuery = listParamsSchema.merge(Filter).extend({
  order: orderParam,
  related: z
    .enum(["true", "false"])
    .optional()
    .openapi({
      description:
        "true: a trip's or load's whole history. With entityKind trip or load and its entityId, also the events of what " +
        "is filed under it now: a trip's check calls, expenses, scale tickets and permits; a load's expenses and invoices; and the " +
        "documents of them all, of their stops and, for a load, of a trip that carries it alone. Each is shown only to a caller who sees that kind's events",
    }),
});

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
    const { limit, cursor, since, order, related, ...f } = c.req.valid("query");
    const conds = related === "true" ? [relatedCond(f)] : entityConds(f);
    if (since !== undefined) conds.push(gt(events.id, since));
    if (cursor) {
      const after = decodeOrderedNumberCursor(cursor, order);
      conds.push(order === "newest" ? lt(events.id, after) : gt(events.id, after));
    }
    const rows = await readEvents(deps, conds, limit + 1, order);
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
        ...namesFor(principal, e),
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
        page: (after, limit) => readEvents(deps, [gt(events.id, after), ...entityConds(f)], limit),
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
