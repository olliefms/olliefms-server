import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { and, eq, gt, type SQL } from "drizzle-orm";
import { type SSEStreamingApi, streamSSE } from "hono/streaming";
import type { AppDeps } from "../app.js";
import { type PrincipalEnv, requireUser } from "../auth/principal.js";
import { events } from "../db/schema/index.js";
import { decodeEventCursor, listParamsSchema, page } from "../http/pagination.js";
import { Problem } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { DeliveredSet } from "./dedup.js";
import type { EventRow } from "./journal.js";
import { eventVisibleTo } from "./policy.js";

const HEARTBEAT_MS = 25_000;

const Filter = z.object({
  entityKind: z.string().optional(),
  entityId: z.string().optional(),
  since: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});

export type EventBus = { subscribe(fn: (e: EventRow) => void): () => void };

export function envelope(e: EventRow) {
  return {
    entityKind: e.entityKind,
    entityId: e.entityId,
    secondaryKind: e.secondaryKind,
    secondaryId: e.secondaryId,
    actorKind: e.actorKind,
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

function writeFrame(stream: SSEStreamingApi, e: EventRow) {
  return stream.write(`id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify(envelope(e))}\n\n`);
}

const ListQuery = listParamsSchema.merge(Filter);

const listEventsRoute = classifyRoute(
  "open",
  createRoute({
    method: "get",
    path: "/v1/events",
    tags: ["events"],
    operationId: "events.list",
    middleware: [requireUser()],
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Events",
        content: {
          "application/json": {
            schema: z.object({ items: z.array(z.unknown()), nextCursor: z.string().nullable() }),
          },
        },
      },
    },
  }),
);

const streamEventsRoute = classifyRoute(
  "open",
  createRoute({
    method: "get",
    path: "/v1/events/stream",
    tags: ["events"],
    operationId: "events.stream",
    middleware: [requireUser()],
    request: { query: Filter },
    responses: {
      200: {
        description: "Server-sent event stream of events",
        content: { "text/event-stream": { schema: z.string() } },
      },
    },
  }),
);

export function mountEventRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(listEventsRoute, async (c) => {
    const { limit, cursor, since, ...f } = c.req.valid("query");
    const conds = entityConds(f);
    if (since !== undefined) conds.push(gt(events.id, since));
    if (cursor) conds.push(gt(events.id, decodeEventCursor(cursor).id));
    const rows = await deps.db
      .select()
      .from(events)
      .where(and(...conds))
      .orderBy(events.id)
      .limit(limit + 1);
    // nextCursor must reflect the raw (limit+1) page boundary, not what
    // survives visibility filtering. Otherwise a page whose invisible rows
    // land inside the window would falsely report end-of-list.
    const { nextCursor } = page(rows, limit, (e) => ({ id: e.id }));
    const principal = c.get("principal");
    const items = rows.slice(0, limit).filter((e) => eventVisibleTo(principal, e));
    return c.json({ items, nextCursor });
  });

  app.openapi(streamEventsRoute, async (c) => {
    // Hono answers HEAD by running this GET handler and discarding the body
    // without cancelling it. streamSSE would keep its subscriber and heartbeat.
    if (c.req.method === "HEAD") {
      return c.body(null, 200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
    }
    const f = c.req.valid("query");
    const principal = c.get("principal");
    const lastHeader = c.req.header("last-event-id");
    let lastId = f.since ?? 0;
    if (lastHeader !== undefined) {
      if (!/^\d{1,16}$/.test(lastHeader)) {
        throw new Problem(400, "validation", "Validation Failed", "last-event-id is out of range");
      }
      lastId = Number(lastHeader);
      if (!Number.isSafeInteger(lastId)) {
        throw new Problem(400, "validation", "Validation Failed", "last-event-id is out of range");
      }
    }

    return streamSSE(c, async (stream) => {
      // Subscribe before running the replay so events written while the
      // replay query is in flight aren't lost between the two steps. They
      // are buffered until the replay finishes, then drained de-duplicated
      // against what the replay already delivered.
      let buffering = true;
      // Tracks every event id already delivered (by replay or by an earlier
      // live write), bounded so long-lived connections don't grow it
      // unboundedly. The bus can deliver events out of id order (each NOTIFY
      // does its own DB round trip), so membership, not a high-water mark,
      // is what decides whether an event still needs to go out.
      const delivered = new DeliveredSet();
      const buffered: EventRow[] = [];
      const unsubscribe = deps.eventBus.subscribe((e) => {
        if (!matches(f, e) || !eventVisibleTo(principal, e)) return;
        if (buffering) {
          buffered.push(e);
          return;
        }
        if (!delivered.add(e.id)) return;
        void writeFrame(stream, e);
      });

      let replayed = false;
      try {
        if (lastId > 0) {
          const conds = [gt(events.id, lastId), ...entityConds(f)];
          const missed = await deps.db
            .select()
            .from(events)
            .where(and(...conds))
            .orderBy(events.id)
            .limit(500);
          for (const e of missed) {
            if (eventVisibleTo(principal, e) && delivered.add(e.id)) await writeFrame(stream, e);
          }
          if (missed.length === 500) await stream.write(": replay-truncated\n\n");
        }

        buffering = false;
        for (const e of buffered) {
          if (delivered.add(e.id)) await writeFrame(stream, e);
        }
        buffered.length = 0;
        replayed = true;
      } finally {
        if (!replayed) unsubscribe();
      }

      const heartbeat = setInterval(() => {
        void stream.write(": keepalive\n\n");
      }, HEARTBEAT_MS);
      heartbeat.unref?.();

      const cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
      };
      stream.onAbort(cleanup);
      await new Promise<void>((resolve) => stream.onAbort(resolve));
      cleanup();
    });
  });
}
