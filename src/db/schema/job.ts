import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { optionalTenantId } from "./tenant.js";

// Background work, run by src/jobs/runner.ts. A job is queued, running (claimed
// by a runner until locked_until), or failed (given up on, kept to be looked
// at). A job that succeeds is deleted. src/jobs/queue.ts is the code that
// writes it; docs/STATE_MACHINES.md has the states.
export const job = pgTable(
  "job",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    // Which handler runs it, such as facility.geocode.
    kind: text("kind").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    // At most one queued job per key: queueing again for the same key runs the
    // waiting job now instead of adding another.
    // Null: an instance-level job (a prune across every tenant), run as system
    // work. Otherwise the tenant whose work it is, which its handler runs as.
    tenantId: optionalTenantId(),
    dedupeKey: text("dedupe_key"),
    // `group|key` (a webhook's owner, and the webhook): how many of each run at
    // a time is capped in src/jobs/queue.ts. Null: no such cap.
    concurrencyKey: text("concurrency_key"),
    status: text("status", { enum: ["queued", "running", "failed"] })
      .notNull()
      .default("queued"),
    // Claims so far, this one included while running.
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull(),
    runAfter: timestamp("run_after", { withTimezone: true }).notNull().defaultNow(),
    // Running only: the claim lapses at locked_until, and another runner may
    // take the job again.
    lockedBy: text("locked_by"),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index("job_queued_idx").on(t.runAfter).where(sql`${t.status} = 'queued'`),
    index("job_running_idx").on(t.lockedUntil).where(sql`${t.status} = 'running'`),
    uniqueIndex("job_queued_dedupe")
      .on(sql`coalesce(${t.tenantId}, '00000000-0000-0000-0000-000000000000'::uuid)`, t.dedupeKey)
      .where(sql`${t.status} = 'queued'`),
    check("job_status", sql`${t.status} in ('queued', 'running', 'failed')`),
    check("job_lease", sql`(${t.status} = 'running') = (${t.lockedUntil} is not null)`),
    check("job_max_attempts", sql`${t.maxAttempts} > 0`),
  ],
);
