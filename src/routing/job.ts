import { and, eq, gt, inArray } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { job } from "../db/schema/index.js";
import { enqueue } from "../jobs/queue.js";
import { type JobHandler, RetryableJobError } from "../jobs/runner.js";
import { asSystem } from "../tenancy/context.js";
import { forEachTenant } from "../tenancy/store.js";
import { anyStaleMiles, fillMiles } from "./fill.js";
import { believable } from "./legs.js";
import { DEMO_ROUTES_BY, type RouteProvider, RouterUnavailable, type TruckRouter } from "./router.js";
import { keepLeg, keepStandIn, legKey, legsToAsk, stillWanted, type Wanted } from "./store.js";

// Asks the routing service for the legs of open trips and loads. A write that
// leaves a leg unanswered queues miles.route for its tenant at once; the
// miles.tick job looks every minute for the rest: a facility geocoded or
// moved, a trip's load changed, answers grown old or from another service, records from before routing
// was turned on. miles.fill then fills in the miles nobody entered (fill.ts),
// queued by either; in this lane too, so a big backlog keeps no other work waiting.
// While the service is down or its allowance is used up, miles.standin has the
// built-in map answer for legs nothing is known of; the service is asked for them
// first once it is back.

export const ROUTE_JOB = "miles.route";
export const ROUTE_TICK_JOB = "miles.tick";
export const FILL_JOB = "miles.fill";
export const STAND_IN_JOB = "miles.standin";
// The same work for demos, which strangers can make a lot of: in a lane of its
// own, so that no real company's miles wait for it, a little at a time.
export const DEMO_ROUTE_JOB = "miles.demo-route";
export const DEMO_FILL_JOB = "miles.demo-fill";
const DEMO_RUN_MS = 3_000;
const DEMO_REST_MS = 60_000;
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

const waitingJob = async (db: Pick<Tx, "select">, statuses: Array<"queued" | "running">, kind = ROUTE_JOB) =>
  (
    await db
      .select({ id: job.id })
      .from(job)
      .where(and(eq(job.kind, kind), inArray(job.status, statuses)))
      .limit(1)
  ).length > 0;

// The built-in map's road for a leg, kept unless a service answered meanwhile.
// Where the map has none (no_road) the leg goes on waiting: the service may know
// better. missed: nothing was kept this time.
async function standInFor(db: Db, map: TruckRouter, leg: Wanted): Promise<"kept" | "no_road" | "missed"> {
  try {
    const route = await map.route(leg.from, leg.to, leg.hazmat);
    if (!route || !believable(route.miles, leg.from, leg.to)) return "no_road";
    return (await keepStandIn(db, leg, route)) ? "kept" : "missed";
  } catch (err) {
    if (err instanceof RouterUnavailable) return "missed";
    throw err;
  }
}

// For a write that left a leg unanswered. One already queued will see it, and
// keeps the wait a busy service asked for. One running may have looked already.
export async function askSoon(tx: Tx): Promise<void> {
  if (!(await waitingJob(tx, ["queued"]))) await queueRouting(tx);
}

export function routeHandler(
  db: Db,
  router: TruckRouter,
  // standIn: the built-in map, for a leg the service fails. again: queues the
  // next run when there was no time for every leg.
  opts: {
    runMs?: number;
    random?: () => number;
    now?: () => number;
    standIn?: TruckRouter | undefined;
    again?: () => Promise<void>;
  } = {},
): JobHandler {
  const again = opts.again ?? (() => queueRouting(db));
  const random = opts.random ?? Math.random;
  const now = opts.now ?? Date.now;
  // Legs that failed, held back on this instance one by one, so a leg the
  // service always fails holds up no other.
  const held = new Map<string, { until: number; times: number }>();
  return {
    kind: ROUTE_JOB,
    lane: "routing",
    outside: { inDemo: () => queueInDemo(db, DEMO_ROUTE_JOB) },
    maxAttempts: ATTEMPTS,
    backoff: { baseMs: 15_000, capMs: 15 * 60_000 },
    async run(_payload, { tenantId }) {
      const until = now() + (opts.runMs ?? RUN_MS);
      const keyOf = (leg: Wanted) => `${tenantId}:${legKey(leg)}`;
      for (const [key, h] of held) if (h.until < now() - HOLD_CAP_MS) held.delete(key);
      // Legs nothing is known of first, then those the map stood in for, then trips'; in no order otherwise, so instances meet less.
      const legs = (await legsToAsk(db, router.provider))
        .filter((leg) => (held.get(keyOf(leg))?.until ?? 0) <= now())
        .map((leg) => ({ leg, at: random() }))
        .sort(
          (a, b) =>
            Number(b.leg.unknown) - Number(a.leg.unknown) ||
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
          await again();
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
          if (opts.standIn && leg.unknown && (await standInFor(db, opts.standIn, leg)) === "kept")
            answered = true;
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

// Whether the current tenant's routing waits its turn again after the service
// failed, and legs nothing is known of wait with it.
async function heldUp(db: Db): Promise<boolean> {
  const [row] = await db
    .select({ id: job.id })
    .from(job)
    .where(and(eq(job.kind, ROUTE_JOB), eq(job.status, "queued"), gt(job.attempts, 0)))
    .limit(1);
  return row !== undefined;
}

const queueStandIn = (db: Db) => enqueue(db, { kind: STAND_IN_JOB, dedupeKey: STAND_IN_JOB, maxAttempts: 5 });

export function standInHandler(
  db: Db,
  provider: RouteProvider,
  map: TruckRouter,
  opts: { runMs?: number } = {},
): JobHandler {
  // Legs the map has no road for, not to be looked for again every minute.
  const none = new Set<string>();
  return {
    kind: STAND_IN_JOB,
    lane: "routing",
    outside: "never",
    maxAttempts: 5,
    backoff: { baseMs: 10_000, capMs: 300_000 },
    async run() {
      if (!(await heldUp(db))) return;
      const until = Date.now() + (opts.runMs ?? FILL_MS);
      const legs = (await legsToAsk(db, provider)).filter((l) => l.unknown && !none.has(legKey(l)));
      let answered = false;
      for (const leg of legs.sort((a, b) => Number(b.forTrip) - Number(a.forTrip))) {
        if (Date.now() >= until) {
          await queueStandIn(db);
          break;
        }
        const found = await standInFor(db, map, leg);
        if (found === "kept") answered = true;
        else if (found === "no_road" && none.size < 10_000) none.add(legKey(leg));
      }
      if (answered) await queueFill(db);
    },
  };
}

const queueFill = (db: Db) => enqueue(db, { kind: FILL_JOB, dedupeKey: FILL_JOB, maxAttempts: 5 });

export function fillHandler(db: Db, provider: RouteProvider): JobHandler {
  return {
    kind: FILL_JOB,
    lane: "routing",
    outside: { inDemo: () => queueInDemo(db, DEMO_FILL_JOB) },
    maxAttempts: 5,
    backoff: { baseMs: 10_000, capMs: 300_000 },
    async run() {
      if (!(await fillMiles(db, provider, Date.now() + FILL_MS))) await queueFill(db);
    },
  };
}

// One that waits keeps its time: it is the rest between two runs.
async function queueInDemo(db: Db, kind: string, runAfter = new Date()): Promise<void> {
  if (!(await waitingJob(db, ["queued"], kind)))
    await enqueue(db, { kind, dedupeKey: kind, maxAttempts: ATTEMPTS, runAfter });
}

// A demo company's legs, asked of the built-in map (docs/design/demo-company.md,
// DM14), and the miles filled in from them.
export function demoRouteHandlers(db: Db, map: TruckRouter, opts: { runMs?: number } = {}): JobHandler[] {
  const runMs = opts.runMs ?? DEMO_RUN_MS;
  const later = (kind: string) => queueInDemo(db, kind, new Date(Date.now() + DEMO_REST_MS));
  const { run } = routeHandler(db, map, { runMs, again: () => later(DEMO_ROUTE_JOB) });
  const common = {
    lane: "demo",
    outside: "never",
    maxAttempts: ATTEMPTS,
    backoff: { baseMs: 15_000, capMs: 15 * 60_000 },
  } as const;
  return [
    { ...common, kind: DEMO_ROUTE_JOB, run },
    {
      ...common,
      kind: DEMO_FILL_JOB,
      async run() {
        if (!(await fillMiles(db, DEMO_ROUTES_BY, Date.now() + runMs))) await later(DEMO_FILL_JOB);
      },
    },
  ];
}

// standIn: the built-in map answers while the service can't.
export function routeTickHandler(
  db: Db,
  provider: RouteProvider,
  opts: { wake?: (() => void) | undefined; standIn?: boolean } = {},
): JobHandler {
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
        await forEachTenant(db, async (t) => {
          try {
            const by = t.demo ? DEMO_ROUTES_BY : provider;
            if (await routeIfNeeded(db, by)) queued = true;
            // One already queued keeps its place in the lane.
            if (opts.standIn && (await heldUp(db)) && !(await waitingJob(db, ["queued"], STAND_IN_JOB))) {
              await queueStandIn(db);
              queued = true;
            }
            if (await anyStaleMiles(db, by)) {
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
      if (queued) opts.wake?.();
    },
  };
}
