import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { sql } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import type { Db } from "../db/client.js";
import { setSetting } from "../db/schema/settings.js";
import { COUNTED_USAGE, type CountedUsage } from "../db/schema/usage.js";
import { asSystem, currentTenantId } from "../tenancy/context.js";

// Counts what each company uses of what costs money (docs/design/usage.md), in
// memory, and adds it to tenant_usage every minute and as the server stops. A
// server that is killed loses a minute of it at most: these are for seeing who
// is expensive to serve, never for a bill.

export const FLUSH_MS = 60_000;

// By company, day and kind, not written yet.
let waiting = new Map<string, { tenantId: string; day: string; kind: CountedUsage; amount: number }>();

export const utcDay = (at = new Date()): string => at.toISOString().slice(0, 10);

// Work of no company (the server's own) isn't counted.
export function noteUsage(kind: CountedUsage, amount = 1, tenantId = currentTenantId()): void {
  if (!tenantId || !(amount > 0)) return;
  const day = utcDay();
  const key = `${tenantId} ${day} ${kind}`;
  const row = waiting.get(key);
  if (row) row.amount += amount;
  else waiting.set(key, { tenantId, day, kind, amount });
}

// What the hosted routing service last said is left of its allowance. It counts
// everybody who uses the key, so it can be less than what this server asked.
export type RoutingAllowance = { limit: number; remaining: number; resetsAt: string; at: string };
export const ALLOWANCE_KEY = "usage.routing_allowance";
let allowance: RoutingAllowance | undefined;
export function noteAllowance(given: RoutingAllowance): void {
  allowance = given;
}

export async function flushUsage(db: Db): Promise<void> {
  const rows = [...waiting.values()].map((r) => ({ ...r, amount: Math.round(r.amount) }));
  const taken = waiting;
  waiting = new Map();
  const said = allowance;
  allowance = undefined;
  try {
    await asSystem(async () => {
      // A company deleted meanwhile is left out. Always in one order, so that two
      // servers writing at once don't wait for each other in a circle.
      if (rows.length)
        await db.execute(sql`
          insert into tenant_usage (tenant_id, day, kind, amount)
          select u."tenantId", u.day, u.kind, u.amount
          from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
            as u("tenantId" uuid, day date, kind text, amount bigint)
          join tenant on tenant.id = u."tenantId" and tenant.deleted_at is null
          order by 1, 2, 3
          on conflict (tenant_id, day, kind) do update set amount = tenant_usage.amount + excluded.amount`);
    });
  } catch (err) {
    // Counted again with the next minute's.
    for (const [key, r] of taken) {
      const row = waiting.get(key);
      if (row) row.amount += r.amount;
      else waiting.set(key, r);
    }
    allowance ??= said;
    throw err;
  }
  if (said) await setSetting(db, ALLOWANCE_KEY, said);
}

// A company's rows are about to go: what it used stays in the sums, without its
// name. In its own tenant.
export async function keepUsageOfGone(tx: Pick<Db, "execute">): Promise<void> {
  await tx.execute(sql`
    insert into usage_total (day, kind, amount)
    select day, kind, amount from tenant_usage
    where tenant_id = ollie_current_tenant() and kind = any(${sql.param([...COUNTED_USAGE])}::text[])
    order by 1, 2
    on conflict (day, kind) do update set amount = usage_total.amount + excluded.amount`);
}

export type Meter = { flush: () => Promise<void>; stop: () => Promise<void> };

export function startMeter(db: Db, everyMs = FLUSH_MS): Meter {
  const write = () =>
    flushUsage(db).catch((err) =>
      console.warn("usage could not be written, trying again:", err instanceof Error ? err.message : err),
    );
  let writing = Promise.resolve();
  const flush = () => {
    writing = writing.then(write);
    return writing;
  };
  const timer = setInterval(flush, everyMs);
  timer.unref();
  return {
    flush,
    stop: () => {
      clearInterval(timer);
      return flush();
    },
  };
}

// Bytes of a connection already counted, and answers to a company on it that
// haven't ended.
const counted = new WeakMap<Socket, { bytes: number; open: number }>();

// Counts every request of a company: that it was made, how long until its
// answer began (waiting for the database included), and every byte of its
// answer handed to the connection, live streams and downloads to their end.
export const meterRequests: MiddlewareHandler = async (c, next) => {
  const tenantId = currentTenantId();
  // Not there in tests, which call the app without a server.
  const env = c.env as { incoming?: IncomingMessage; outgoing?: ServerResponse } | undefined;
  const socket = env?.incoming?.socket;
  if (env?.outgoing && socket) {
    // Answers on one connection end one after another, even where the requests
    // came all at once: each has what was written since the one before ended.
    const mark = counted.get(socket) ?? { bytes: 0, open: 0 };
    counted.set(socket, mark);
    // What went out before belongs to no company: a 404 for an unknown host.
    if (mark.open === 0) mark.bytes = socket.bytesWritten;
    mark.open += 1;
    env.outgoing.once("close", () => {
      noteUsage("sent_bytes", socket.bytesWritten - mark.bytes, tenantId);
      mark.bytes = socket.bytesWritten;
      mark.open -= 1;
    });
  }
  const started = performance.now();
  try {
    await next();
  } finally {
    noteUsage("requests", 1, tenantId);
    noteUsage("server_ms", performance.now() - started, tenantId);
  }
};
