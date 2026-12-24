import type { PositionsConfig } from "../config.js";
import type { Db } from "../db/client.js";
import { enqueue } from "../jobs/queue.js";
import type { JobHandler } from "../jobs/runner.js";
import { pruneSeenStarts } from "../routing/store.js";
import { asSystem } from "../tenancy/context.js";
import { iftaKeepFromFilings, prunePositions } from "./store.js";

// The positions.prune job: deletes positions older than
// POSITION_RETENTION_DAYS, a batch at a time, and queues itself again: at once
// while there is more to delete, else a day later. Boot queues it (one per
// install, by its dedupe key), so a restart prunes at once. Retention 0 keeps
// everything and queues nothing. The road from where a truck set off goes too.

export const PRUNE_JOB = "positions.prune";
const BATCH = 10_000;
const DAY_MS = 24 * 3600_000;

export const queuePrune = (db: Db, runAfter = new Date()) =>
  // Instance-level: one job prunes every tenant's positions.
  asSystem(() => enqueue(db, { kind: PRUNE_JOB, dedupeKey: PRUNE_JOB, maxAttempts: 5, runAfter }));

export function pruneHandler(db: Db, config: PositionsConfig): JobHandler {
  return {
    kind: PRUNE_JOB,
    lane: "default",
    recurring: true,
    maxAttempts: 5,
    backoff: { baseMs: 60_000, capMs: 60 * 60_000 },
    async run() {
      if (config.retentionDays === 0) return;
      const cutoff = new Date(Date.now() - config.retentionDays * DAY_MS);
      const keepFrom = await iftaKeepFromFilings(db, new Date());
      const gone = await prunePositions(db, cutoff, BATCH, keepFrom);
      await pruneSeenStarts(db, cutoff);
      await queuePrune(db, gone >= BATCH ? new Date() : new Date(Date.now() + DAY_MS));
    },
  };
}
