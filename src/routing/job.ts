import { and, eq, inArray } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { job } from "../db/schema/index.js";
import { enqueue } from "../jobs/queue.js";
import { type JobHandler, RetryableJobError } from "../jobs/runner.js";
import { asSystem } from "../tenancy/context.js";
import { forEachTenant } from "../tenancy/store.js";
import { anyStaleMiles, fillMiles } from "./fill.js";
import { believable } from "./legs.js";
import { type RouteProvider, RouterUnavailable, type TruckRouter } from "./router.js";
import { keepLeg, legKey, legsToAsk, stillWanted, type Wanted } from "./store.js";

// Asks the routing service for the legs of open trips and loads. A write that
// leaves a leg unanswered queues miles.route for its tenant at once; the
// miles.tick job looks every minute for the rest: a facility geocoded or
// moved, a trip's load changed, answers grown old or from another service, records from before routing
// was turned on. miles.fill then fills in the miles nobody entered (fill.ts),
// queued by either; in this lane too, so a big backlog keeps no other work waiting.

export const ROUTE_JOB = "miles.route";
export const ROUTE_TICK_JOB = "miles.tick";
export const FILL_JOB = "miles.fill";
const TICK_MS = 60_000;
// One run asks for this long at most, inside its lease of five minutes, and
// then queues the next.
const RUN_MS = 120_000;
// How long filling in miles may take at a time, before the next job goes on.
const FILL_MS = 60_000;
// Failures in a row that say the service is down rather than one leg is bad.
const DOWN_AFTER = 3;
const ATTEMPTS = 8;
// How long a leg that failed is left alone: a minute, doubling up to this.
const HOLD_MS = 60_000;
const HOLD_CAP_MS = 15 * 60_000;

const queueRouting = (tx: Tx | Db) =>
  enqueue(tx, { kind: ROUTE_JOB, dedupeKey: ROUTE_JOB, maxAttempts: ATTEMPTS });

const waitingJob = async (db: Pick<Tx, "select">, statuses: Array<"queued" | "running">) =>
  (
    await db
      .select({ id: job.id })
      .from(job)
      .where(and(eq(job.kind, ROUTE_JOB), inArray(job.status, statuses)))
      .limit(1)
  ).length > 0;

// For a write that left a leg unanswered. One already queued will see it, and
// keeps the wait a busy service asked for. One running may have looked already.
export async function askSoon(tx: Tx): Promise<void> {
  if (!(await waitingJob(tx, ["queued"]))) await queueRouting(tx);
}

export function routeHandler(
  db: Db,
  router: TruckRouter,
  opts: { runMs?: number; random?: () => number; now?: () => number } = {},
): JobHandler {
  const random = opts.random ?? Math.random;
  const now = opts.now ?? Date.now;
  // Legs that failed, held back on this instance one by one, so a leg the
  // service always fails holds up no other.
  const held = new Map<string, { until: number; times: number }>();
  return {
    kind: ROUTE_JOB,
    lane: "routing",
    maxAttempts: ATTEMPTS,
    backoff: { baseMs: 15_000, capMs: 15 * 60_000 },
    async run(_payload, { tenantId }) {
      const until = now() + (opts.runMs ?? RUN_MS);
      const keyOf = (leg: Wanted) => `${tenantId}:${legKey(leg)}`;
      for (const [key, h] of held) if (h.until < now() - HOLD_CAP_MS) held.delete(key);
      // Legs nothing is known of first, then trips'; in no order otherwise, so instances meet less.
      const legs = (await legsToAsk(db, router.provider))
        .filter((leg) => (held.get(keyOf(leg))?.until ?? 0) <= now())
        .map((leg) => ({ leg, at: random() }))
        .sort(
          (a, b) =>
            Number(b.leg.fresh) - Number(a.leg.fresh) ||
            Number(b.leg.forTrip) - Number(a.leg.forTrip) ||
            a.at - b.at,
        )
        .map((x) => x.leg);
      let inARow = 0;
      let answered = false;
      const fill = () => (answered ? queueFill(db) : undefined);
      for (const leg of legs) {
        if (now() >= until) {
          await fill();
          await queueRouting(db);
          return;
        }
        if (!(await stillWanted(db, leg, router.provider))) continue;
        try {
          const route = await router.route(leg.from, leg.to, leg.hazmat);
          await keepLeg(
            db,
            leg,
            route && believable(route.miles, leg.from, leg.to) ? route : null,
            router.provider,
          );
          held.delete(keyOf(leg));
          answered = true;
          inARow = 0;
        } catch (err) {
          if (!(err instanceof RouterUnavailable)) throw err;
          const times = (held.get(keyOf(leg))?.times ?? 0) + 1;
          held.set(keyOf(leg), {
            times,
            until: now() + Math.min(HOLD_CAP_MS, HOLD_MS * 2 ** (times - 1)),
          });
          inARow += 1;
          if (inARow >= DOWN_AFTER || err.retryAfterMs !== undefined) {
            await fill();
            throw new RetryableJobError(`routing service: ${err.message}`, err.retryAfterMs);
          }
          console.warn(`miles.route: the routing service failed a leg: ${err.message}`);
        }
      }
      await fill();
    },
  };
}

export const queueRouteTick = (db: Db, runAfter = new Date()) =>
  asSystem(() => enqueue(db, { kind: ROUTE_TICK_JOB, dedupeKey: ROUTE_TICK_JOB, maxAttempts: 5, runAfter }));

// Queues a tenant's routing when it has legs to ask for and none is queued or
// running, so a wait after a failure is kept.
export async function routeIfNeeded(db: Db, provider: RouteProvider): Promise<boolean> {
  if ((await waitingJob(db, ["queued", "running"])) || !(await legsToAsk(db, provider)).length) return false;
  await queueRouting(db);
  return true;
}

const queueFill = (db: Db) => enqueue(db, { kind: FILL_JOB, dedupeKey: FILL_JOB, maxAttempts: 5 });

export function fillHandler(db: Db): JobHandler {
  return {
    kind: FILL_JOB,
    lane: "routing",
    maxAttempts: 5,
    backoff: { baseMs: 10_000, capMs: 300_000 },
    async run() {
      if (!(await fillMiles(db, Date.now() + FILL_MS))) await queueFill(db);
    },
  };
}

export function routeTickHandler(db: Db, provider: RouteProvider, wake?: () => void): JobHandler {
  return {
    kind: ROUTE_TICK_JOB,
    lane: "default",
    recurring: true,
    maxAttempts: 5,
    backoff: { baseMs: 10_000, capMs: 300_000 },
    async run() {
      const started = Date.now();
      let queued = false;
      try {
        await forEachTenant(db, async () => {
          try {
            if (await routeIfNeeded(db, provider)) queued = true;
            if (await anyStaleMiles(db)) {
              await queueFill(db);
              queued = true;
            }
          } catch (err) {
            console.warn("miles.tick: a tenant's pass failed", err instanceof Error ? err.message : err);
          }
        });
      } finally {
        await queueRouteTick(db, new Date(Math.max(Date.now(), started + TICK_MS)));
      }
      if (queued) wake?.();
    },
  };
}
