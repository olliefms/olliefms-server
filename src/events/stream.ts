import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { and, eq, gt, type SQL } from "drizzle-orm";
import { type SSEStreamingApi, streamSSE } from "hono/streaming";
import type { AppDeps } from "../app.js";
import { type PrincipalEnv, requireUser, streamPrincipalLive } from "../auth/principal.js";
import { events } from "../db/schema/index.js";
import { decodeEventCursor, listParamsSchema, page } from "../http/pagination.js";
import { Problem } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { DeliveredSet } from "./dedup.js";
import type { EventRow } from "./journal.js";
import { eventVisibleTo } from "./policy.js";

const HEARTBEAT_MS = 25_000;
// One page. A full page ends the stream so the client resumes from the last
// id this page sent. The live buffer held while that page loads is capped at
// the same size and dropped on close, so it cannot grow with the connection.
const REPLAY_LIMIT = 500;
const LIVE_BUFFER_LIMIT = REPLAY_LIMIT;

function poolAlreadyEnded(err: unknown): boolean {
  const seen: unknown[] = [err];
  for (let i = 0; i < seen.length && i < 4; i++) {
    const current = seen[i];
    if (!(current instanceof Error)) continue;
    if (current.message.includes("after calling end on the pool")) return true;
    if (current.cause !== undefined) seen.push(current.cause);
  }
  return false;
}

function rejectLastEventId(header: string): void {
  if (!/^\d{1,16}$/.test(header) || !Number.isSafeInteger(Number(header))) {
    throw new Problem(400, "validation", "Validation Failed", "last-event-id is out of range");
  }
}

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
    const f = c.req.valid("query");
    // HEAD runs this GET handler. Validate the cursor before the early return
    // so a bad Last-Event-ID is 400 on HEAD, the same as GET. The return is
    // what keeps streamSSE from leaving a subscriber and a heartbeat behind.
    const lastHeader = c.req.header("last-event-id");
    if (lastHeader !== undefined) rejectLastEventId(lastHeader);
    if (c.req.method === "HEAD") {
      return c.body(null, 200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
    }
    const principal = c.get("principal");
    let lastId = f.since ?? 0;
    if (lastHeader !== undefined) lastId = Number(lastHeader);

    const heartbeatMs = deps.sseHeartbeatMs ?? HEARTBEAT_MS;
    return streamSSE(c, async (stream) => {
      // Subscribe before the replay so an insert that commits while the query
      // is in flight is not lost between the two steps. The buffer is capped.
      // After a short page it is discarded and the stream ends: emitting one
      // of those live ids would move Last-Event-ID past rows the page skipped.
      let buffering = true;
      let stop = false;
      // Tracks every event id already delivered. The bus can deliver events
      // out of id order (each NOTIFY does its own DB round trip), so
      // membership, not a high-water mark, decides whether an event still
      // needs to go out.
      const delivered = new DeliveredSet();
      const buffered: EventRow[] = [];
      let bufferOverflow = false;
      const unsubscribe = deps.eventBus.subscribe((e) => {
        if (stop || !matches(f, e) || !eventVisibleTo(principal, e)) return;
        if (buffering) {
          if (buffered.length >= LIVE_BUFFER_LIMIT) {
            bufferOverflow = true;
            return;
          }
          buffered.push(e);
          return;
        }
        if (!delivered.add(e.id)) return;
        void writeFrame(stream, e);
      });

      // Registered before any await. A cancel that arrives during replay, or
      // before this callback starts, still has to drop the subscriber. Abort
      // does not replay listeners that subscribe after it has already run.
      let resolveWait: (() => void) | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const end = () => {
        if (stop) return;
        stop = true;
        if (heartbeat) clearInterval(heartbeat);
        unsubscribe();
        resolveWait?.();
      };
      stream.onAbort(end);
      if (stream.aborted) end();

      let replayed = false;
      try {
        let truncated = false;
        if (lastId > 0 && !stop) {
          const conds = [gt(events.id, lastId), ...entityConds(f)];
          const missed = await deps.db
            .select()
            .from(events)
            .where(and(...conds))
            .orderBy(events.id)
            .limit(REPLAY_LIMIT);
          for (const e of missed) {
            if (stop) break;
            if (eventVisibleTo(principal, e) && delivered.add(e.id)) await writeFrame(stream, e);
          }
          truncated = missed.length === REPLAY_LIMIT;
        }
        // Close-and-resume. Returning ends the SSE response normally (no error
        // frame). The client reconnects with Last-Event-ID set to the last id
        // it was sent and reads the rest, including anything buffered here.
        if (stop || truncated || bufferOverflow) {
          buffered.length = 0;
          replayed = true;
          end();
          return;
        }

        buffering = false;
        for (const e of buffered) {
          if (stop) break;
          if (delivered.add(e.id)) await writeFrame(stream, e);
        }
        buffered.length = 0;
        replayed = true;
      } finally {
        if (!replayed) end();
      }
      if (stop || stream.aborted) {
        end();
        return;
      }

      // Re-check the principal on this timer, not on each event. One indexed
      // lookup covers session revoke, device revoke, API-key delete, and a
      // disabled user. Failure closes the stream; the reconnect gets the 401.
      heartbeat = setInterval(() => {
        void (async () => {
          if (stop) return;
          let live = false;
          try {
            live = await streamPrincipalLive(deps.db, principal);
          } catch (err) {
            // Abort wins the race with an in-flight read when the pool is
            // already closing. That is not a failed check. The driver also
            // reports the closed pool as a query error; the stream just ends.
            if (stop) return;
            if (!poolAlreadyEnded(err)) console.error("events stream principal check failed", err);
          }
          if (stop) return;
          if (!live) {
            end();
            return;
          }
          try {
            await stream.write(": keepalive\n\n");
          } catch {
            // The client is gone. Closing here drops the timer.
            end();
          }
        })();
      }, heartbeatMs);
      heartbeat.unref?.();
      // end() may have run between the aborted check and this assignment.
      // clearInterval here as well: end() would no-op once stop is set.
      if (stop || stream.aborted) {
        clearInterval(heartbeat);
        end();
        return;
      }

      await new Promise<void>((resolve) => {
        resolveWait = resolve;
        stream.onAbort(resolve);
      });
      end();
    });
  });
}
