import type { Db } from "../db/client.js";
import { enqueue } from "../jobs/queue.js";
import type { JobHandler } from "../jobs/runner.js";
import { asSystem } from "../tenancy/context.js";
import { forEachTenant } from "../tenancy/store.js";
import { drain } from "./post.js";

// Posts what changed, every minute, a tenant at a time (AC4). Reports post
// what is waiting before they answer, so this only keeps the wait short. A
// tenant with a long queue (books just opened) goes on next minute.

const TICK_JOB = "accounting.tick";
const TICK_MS = 60_000;
const BATCHES = 25;

export const queueAccountingTick = (db: Db, runAfter = new Date()) =>
  asSystem(() => enqueue(db, { kind: TICK_JOB, dedupeKey: TICK_JOB, maxAttempts: 5, runAfter }));

export function accountingTickHandler(db: Db): JobHandler {
  return {
    kind: TICK_JOB,
    lane: "default",
    recurring: true,
    maxAttempts: 5,
    backoff: { baseMs: 10_000, capMs: 300_000 },
    async run() {
      const started = Date.now();
      try {
        await forEachTenant(db, async () => {
          try {
            await drain(db, BATCHES);
          } catch (err) {
            console.warn("accounting.tick: a tenant's pass failed", err instanceof Error ? err.message : err);
          }
        });
      } finally {
        await queueAccountingTick(db, new Date(Math.max(Date.now(), started + TICK_MS)));
      }
    },
  };
}
