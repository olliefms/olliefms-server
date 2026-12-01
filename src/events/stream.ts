import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { and, eq, gt, type SQL } from "drizzle-orm";
import { type SSEStreamingApi, streamSSE } from "hono/streaming";
import {
  errorCodeOrName,
  type PrincipalEnv,
  requireScope,
  streamPrincipalLive,
} from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { events } from "../db/schema/index.js";
import { decodeEventCursor, listParamsSchema, page } from "../http/pagination.js";
import { invalidToken, Problem } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { DeliveredSet } from "./dedup.js";
import type { EventRow } from "./journal.js";
import { eventVisibleTo } from "./policy.js";

const HEARTBEAT_MS = 25_000;
// setTimeout runs a longer delay at once.
const MAX_TIMER_MS = 2 ** 31 - 1;
// One page. A full page ends the stream once a visible id from it has been
// sent, so the client resumes from that id. The live buffer held while pages
// load is capped at the same size. Overflow discards that buffer and ends the
// stream even when no visible id has been sent, so a later live id cannot
// move Last-Event-ID past the dropped rows.
const REPLAY_LIMIT = 500;
const LIVE_BUFFER_LIMIT = REPLAY_LIMIT;

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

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

// onGap means the bus lost events it cannot redeliver. The subscriber ends,
// and the client resumes from the events table with Last-Event-ID.
export type EventBus = { subscribe(fn: (e: EventRow) => void, onGap?: () => void): () => void };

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
    middleware: [requireScope(SCOPE.eventsRead)],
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
  { kind: "scoped", scopes: [SCOPE.eventsRead] },
);

const streamEventsRoute = classifyRoute(
  "open",
  createRoute({
    method: "get",
    path: "/v1/events/stream",
    tags: ["events"],
    operationId: "events.stream",
    middleware: [requireScope(SCOPE.eventsRead)],
    request: { query: Filter },
    responses: {
      200: {
        description: "Server-sent event stream of events",
        content: { "text/event-stream": { schema: z.string() } },
      },
    },
  }),
  { kind: "scoped", scopes: [SCOPE.eventsRead] },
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
    // A stream gets no leeway on exp. A token accepted only by the leeway is
    // refused here, so the client is told to get a new one.
    const principal = c.get("principal");
    // An access token or a device bearer: each authorises the stream until it expires.
    const expiry = principal.kind === "token" || principal.kind === "device" ? principal.expiresAt : null;
    if (expiry !== null && Date.now() >= expiry.getTime()) {
      throw invalidToken("token expired");
    }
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
    let lastId = f.since ?? 0;
    if (lastHeader !== undefined) lastId = Number(lastHeader);

    const heartbeatMs = deps.sseHeartbeatMs ?? HEARTBEAT_MS;
    return streamSSE(c, async (stream) => {
      // Subscribe before the replay so an insert that commits while a query
      // is in flight is not lost. The buffer is capped. If it overflows, the
      // buffer is discarded and the stream ends when this scan stops, whether
      // or not a visible replay id has been sent. No live frame is written
      // after that. Emitting one would move Last-Event-ID past rows the
      // buffer dropped. The client resumes from the last id it was sent. A
      // short page that did not overflow drains the buffer and the stream
      // stays open. A full page that sent a visible id also ends the stream,
      // and that buffer is discarded rather than drained. A full page that
      // sent no visible id does not end the stream by itself, even when the
      // buffer overflowed while that page was read. The client would reconnect
      // with the same cursor. Those pages keep being read from the table,
      // yielding between them, until a visible id goes out or the page comes
      // back short or empty. If the buffer overflowed, that close then runs
      // and the buffered live rows are not written. Hidden rows are not sent
      // as id-only frames.
      // An access token authorises the stream until its exp, and a device
      // bearer until its expiry, with no leeway. The client reconnects with a
      // new one and Last-Event-ID.
      const expiresAt = expiry === null ? null : expiry.getTime();
      const expired = () => expiresAt !== null && Date.now() >= expiresAt;
      let buffering = true;
      let stop = false;
      // Tracks every event id already delivered. Live rows arrive in id order,
      // but the buffer and the replay overlap, so membership, not a high-water
      // mark, decides whether an event still needs to go out.
      const delivered = new DeliveredSet();
      const buffered: EventRow[] = [];
      let bufferOverflow = false;
      const unsubscribe = deps.eventBus.subscribe(
        (e) => {
          // An event after exp is not sent, so Last-Event-ID stays before it.
          if (stop || expired() || !matches(f, e) || !eventVisibleTo(principal, e)) return;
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
        },
        () => end(),
      );

      // Registered before any await. A cancel that arrives during replay, or
      // before this callback starts, still has to drop the subscriber. Abort
      // does not replay listeners that subscribe after it has already run.
      let resolveWait: (() => void) | undefined;
      let heartbeat: ReturnType<typeof setTimeout> | undefined;
      const end = () => {
        if (stop) return;
        stop = true;
        if (heartbeat) clearTimeout(heartbeat);
        unsubscribe();
        resolveWait?.();
      };
      // One indexed lookup, which also re-resolves the principal's scopes. A
      // lost scope, or a failure including a thrown read, is not live.
      // A closed pool during abort is the same end, without a log line.
      // Hono's write swallows writer errors, so a dead client is not visible
      // here. onAbort runs end() and drops this timer.
      const principalStillLive = async (): Promise<boolean> => {
        if (stop || expired()) return false;
        try {
          return await streamPrincipalLive(deps, principal);
        } catch (err) {
          // The code only: a query error carries its parameters, a token's subject among them.
          if (!stop && !poolAlreadyEnded(err)) {
            console.error(`events stream principal check failed: ${errorCodeOrName(err)}`);
          }
          return false;
        }
      };
      // One timer at a time: the next heartbeat, or the token's exp when that
      // comes first. A timer that fires before exp (they can fire a little
      // early) only schedules the next one.
      const schedule = () => {
        if (stop) return;
        const untilExpiry = expiresAt === null ? Number.POSITIVE_INFINITY : expiresAt - Date.now();
        if (untilExpiry <= heartbeatMs) {
          heartbeat = setTimeout(
            () => {
              if (expired()) end();
              else schedule();
            },
            Math.min(Math.max(untilExpiry, 0), MAX_TIMER_MS),
          );
        } else {
          heartbeat = setTimeout(tick, Math.min(heartbeatMs, MAX_TIMER_MS));
        }
        heartbeat.unref?.();
      };
      // The next timer is armed first, so a slow check or write never delays
      // the one after it, nor the end at exp.
      const tick = () => {
        if (stop) return;
        schedule();
        void (async () => {
          const live = await principalStillLive();
          if (stop) return;
          if (!live) {
            end();
            return;
          }
          await stream.write(": keepalive\n\n");
        })();
      };
      stream.onAbort(end);
      if (stream.aborted) end();
      // Armed before replay, not after it. The replay loop stops when this
      // fires, so a revoke during the page is observed within one heartbeat.
      schedule();
      if (stop || stream.aborted || expired()) {
        if (heartbeat) clearTimeout(heartbeat);
        end();
        return;
      }

      let replayed = false;
      try {
        let sentVisible = false;
        let closeAndResume = false;
        if (lastId > 0 && !stop) {
          let cursor = lastId;
          let firstPage = true;
          while (!stop) {
            if (!firstPage) {
              await yieldEventLoop();
              if (stop || stream.aborted) break;
              const live = await principalStillLive();
              if (stop || !live) {
                if (!stop) end();
                break;
              }
            }
            firstPage = false;
            const missed = await deps.db
              .select()
              .from(events)
              .where(and(gt(events.id, cursor), ...entityConds(f)))
              .orderBy(events.id)
              .limit(REPLAY_LIMIT);
            if (stop) break;
            if (missed.length === 0) break;
            for (const e of missed) {
              if (stop) break;
              cursor = e.id;
              if (eventVisibleTo(principal, e) && delivered.add(e.id)) {
                await writeFrame(stream, e);
                sentVisible = true;
              }
            }
            if (stop) break;
            const full = missed.length === REPLAY_LIMIT;
            // Close-and-resume only once the client has a new id. A full page
            // of hidden rows would otherwise reconnect at the same cursor.
            if (full && sentVisible) {
              closeAndResume = true;
              break;
            }
            if (!full) break;
          }
        }
        // Returning ends the SSE response normally (no error frame). The
        // client reconnects with Last-Event-ID set to the last id it was sent.
        // The loop above stops on an empty page, a short page, or a full page
        // that sent a visible id. bufferOverflow closes on those exits too,
        // including a hidden backlog that filled the buffer before a visible
        // id was sent. The buffer is dropped, not drained.
        if (stop || closeAndResume || bufferOverflow) {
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

      await new Promise<void>((resolve) => {
        resolveWait = resolve;
        stream.onAbort(resolve);
      });
      end();
    });
  });
}
