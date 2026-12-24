import { sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { enqueue } from "../../jobs/queue.js";
import type { JobHandler } from "../../jobs/runner.js";
import { asSystem } from "../../tenancy/context.js";

// The auth.company-apps-prune job: once a day, deletes the lists of apps kept
// with sign-ins that have run out, and the unfinished company sign-ins, which
// hold a name and maybe a list. A sign-in lasts 90 days at most, so no list
// outlives it by more than a day, whether or not its person ever comes back.
// Plain SQL and not part of src/idp, so that it also clears what is left after
// a server moves to an outside identity provider.

export const APPS_PRUNE_JOB = "auth.company-apps-prune";
const DAY_MS = 24 * 3600_000;

export const queueAppsPrune = (db: Db, runAfter = new Date()) =>
  // Instance-level: one job for every tenant.
  asSystem(() => enqueue(db, { kind: APPS_PRUNE_JOB, dedupeKey: APPS_PRUNE_JOB, maxAttempts: 5, runAfter }));

export function appsPruneHandler(db: Db): JobHandler {
  return {
    kind: APPS_PRUNE_JOB,
    lane: "default",
    recurring: true,
    maxAttempts: 5,
    backoff: { baseMs: 60_000, capMs: 60 * 60_000 },
    async run() {
      await db.execute(sql`
        delete from company_session_apps a using session s where s.id = a.session_id and s.expires_at <= now()`);
      await db.execute(sql`delete from company_sign_in_attempt where expires_at <= now()`);
      await queueAppsPrune(db, new Date(Date.now() + DAY_MS));
    },
  };
}
