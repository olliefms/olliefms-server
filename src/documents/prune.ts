import { sql } from "drizzle-orm";
import type { DocumentsConfig } from "../config.js";
import type { Db } from "../db/client.js";
import { documentAccess } from "../db/schema/index.js";
import { enqueue } from "../jobs/queue.js";
import type { JobHandler } from "../jobs/runner.js";
import { asSystem } from "../tenancy/context.js";
import { isKeptSql } from "../tenancy/state.js";

// The documents.access-prune job: deletes access log rows older than
// DOCUMENT_ACCESS_LOG_RETENTION_DAYS, a batch at a time, and queues itself
// again: at once while there is more, else a day later. Boot queues it (one
// per install, by its dedupe key). Retention 0 keeps the log and queues
// nothing.

export const ACCESS_PRUNE_JOB = "documents.access-prune";
const BATCH = 10_000;
const DAY_MS = 24 * 3600_000;

export const queueAccessPrune = (db: Db, runAfter = new Date()) =>
  // Instance-level: one job prunes every tenant's access log.
  asSystem(() =>
    enqueue(db, { kind: ACCESS_PRUNE_JOB, dedupeKey: ACCESS_PRUNE_JOB, maxAttempts: 5, runAfter }),
  );

export async function pruneAccessLog(db: Db, cutoff: Date, batch: number): Promise<number> {
  const result = await db.execute(sql`
    delete from ${documentAccess} where id in (
      select id from ${documentAccess} where accessed_at < ${cutoff.toISOString()}
        and not ${isKeptSql(sql`tenant_id`)}
      order by accessed_at limit ${batch}
    )`);
  return result.rowCount ?? 0;
}

export function accessPruneHandler(db: Db, config: DocumentsConfig): JobHandler {
  return {
    kind: ACCESS_PRUNE_JOB,
    lane: "default",
    recurring: true,
    maxAttempts: 5,
    backoff: { baseMs: 60_000, capMs: 60 * 60_000 },
    async run() {
      if (config.accessLogRetentionDays === 0) return;
      const cutoff = new Date(Date.now() - config.accessLogRetentionDays * DAY_MS);
      const gone = await pruneAccessLog(db, cutoff, BATCH);
      await queueAccessPrune(db, gone >= BATCH ? new Date() : new Date(Date.now() + DAY_MS));
    },
  };
}
