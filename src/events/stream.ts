import type { OpenAPIHono } from "@hono/zod-openapi";
import { and, eq, gt, type SQL } from "drizzle-orm";
import { type SSEStreamingApi, streamSSE } from "hono/streaming";
import { z } from "zod";
import type { AppDeps } from "../app.js";
import { type PrincipalEnv, requireUser } from "../auth/principal.js";
import { events } from "../db/schema/index.js";
import { decodeCursor, listParamsSchema, page } from "../http/pagination.js";
import { validation } from "../http/problems.js";
import type { EventRow } from "./journal.js";
import { eventVisibleTo } from "./policy.js";

const HEARTBEAT_MS = 25_000;

const Filter = z.object({
  entityKind: z.string().optional(),
  entityId: z.string().optional(),
  since: z.coerce.number().int().optional(),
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

export function mountEventRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.get("/v1/events", requireUser(), async (c) => {
    const params = listParamsSchema.merge(Filter).safeParse(c.req.query());
    if (!params.success) throw validation(params.error.issues);
    const { limit, cursor, since: _since, ...f } = params.data;
    const conds = entityConds(f);
    if (cursor) conds.push(gt(events.id, decodeCursor<{ id: number }>(cursor).id));
    const rows = await deps.db
      .select()
      .from(events)
      .where(and(...conds))
      .orderBy(events.id)
      .limit(limit + 1);
    const visible = rows.filter((e) => eventVisibleTo(c.get("principal"), e));
    return c.json(page(visible, limit, (e) => ({ id: e.id })));
  });

  app.get("/v1/events/stream", requireUser(), async (c) => {
    const f = Filter.safeParse(c.req.query());
    if (!f.success) throw validation(f.error.issues);
    const principal = c.get("principal");
    const lastId = Number(c.req.header("last-event-id") ?? f.data.since ?? 0);

    return streamSSE(c, async (stream) => {
      if (lastId > 0) {
        const conds = [gt(events.id, lastId), ...entityConds(f.data)];
        const missed = await deps.db
          .select()
          .from(events)
          .where(and(...conds))
          .orderBy(events.id)
          .limit(500);
        for (const e of missed) {
          if (eventVisibleTo(principal, e)) await writeFrame(stream, e);
        }
      }

      const unsubscribe = deps.eventBus.subscribe((e) => {
        if (matches(f.data, e) && eventVisibleTo(principal, e)) void writeFrame(stream, e);
      });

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
