import { and, eq, inArray } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { job } from "../db/schema/index.js";
import { enqueue } from "../jobs/queue.js";
import { type JobHandler, RetryableJobError } from "../jobs/runner.js";
import { asSystem } from "../tenancy/context.js";
import { forEachTenant } from "../tenancy/store.js";
import { believable } from "./legs.js";
import { keepLeg, legsToAsk } from "./store.js";
import { RouterUnavailable, type TruckRouter } from "./valhalla.js";

// Asks the routing service for the legs of open trips. A trip write that
// leaves a leg unanswered queues miles.route for its tenant at once; the
// miles.tick job looks every minute for the rest: a facility geocoded or
// moved, a load's stop changed, answers grown old, trips from before routing
// was turned on.

export const ROUTE_JOB = "miles.route";
export const ROUTE_TICK_JOB = "miles.tick";
const TICK_MS = 60_000;
// One run asks for this long at most, inside its lease of five minutes, and
// then queues the next.
const RUN_MS = 120_000;
// Failures in a row that say the service is down rather than one leg is bad.
const DOWN_AFTER = 3;
const ATTEMPTS = 8;

export const queueRouting = (tx: Tx | Db) =>
  enqueue(tx, { kind: ROUTE_JOB, dedupeKey: ROUTE_JOB, maxAttempts: ATTEMPTS });

export function routeHandler(
  db: Db,
  router: TruckRouter,
  opts: { runMs?: number; random?: () => number } = {},
): JobHandler {
  const random = opts.random ?? Math.random;
  return {
    kind: ROUTE_JOB,
    lane: "routing",
    maxAttempts: ATTEMPTS,
    backoff: { baseMs: 15_000, capMs: 15 * 60_000 },
    async run() {
      const until = Date.now() + (opts.runMs ?? RUN_MS);
      // In no order, so legs that always fail never keep the same others waiting.
      const legs = (await legsToAsk(db))
        .map((leg) => ({ leg, at: random() }))
        .sort((a, b) => a.at - b.at)
        .map((x) => x.leg);
      let failed: RouterUnavailable | undefined;
      let inARow = 0;
      for (const leg of legs) {
        if (Date.now() >= until) {
          await queueRouting(db);
          return;
        }
        try {
          const miles = await router.miles(leg.from, leg.to, leg.hazmat);
          await keepLeg(db, leg, miles !== null && believable(miles, leg.from, leg.to) ? miles : null);
          inARow = 0;
        } catch (err) {
          if (!(err instanceof RouterUnavailable)) throw err;
          failed = err;
          inARow += 1;
          if (inARow >= DOWN_AFTER || err.retryAfterMs !== undefined) break;
        }
      }
      if (failed) throw new RetryableJobError(`routing service: ${failed.message}`, failed.retryAfterMs);
    },
  };
}

export const queueRouteTick = (db: Db, runAfter = new Date()) =>
  asSystem(() => enqueue(db, { kind: ROUTE_TICK_JOB, dedupeKey: ROUTE_TICK_JOB, maxAttempts: 5, runAfter }));

// Queues a tenant's routing when it has legs to ask for and none is queued or
// running, so a wait after a failure is kept.
export async function routeIfNeeded(db: Db): Promise<boolean> {
  const [busy] = await db
    .select({ id: job.id })
    .from(job)
    .where(and(eq(job.kind, ROUTE_JOB), inArray(job.status, ["queued", "running"])))
    .limit(1);
  if (busy || !(await legsToAsk(db)).length) return false;
  await queueRouting(db);
  return true;
}

export function routeTickHandler(db: Db, wake?: () => void): JobHandler {
  return {
    kind: ROUTE_TICK_JOB,
    lane: "default",
    maxAttempts: 5,
    backoff: { baseMs: 10_000, capMs: 300_000 },
    async run() {
      const started = Date.now();
      let queued = false;
      try {
        await forEachTenant(db, async () => {
          try {
            if (await routeIfNeeded(db)) queued = true;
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
