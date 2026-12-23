import { and, eq, isNull, ne, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { job, tenant } from "../db/schema/index.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { uuidv7 } from "../ids.js";
import { asSystem } from "../tenancy/context.js";
import { isActiveSql } from "../tenancy/state.js";

// The connection's tenant, null for system work: what a job queued now gets.
const CONNECTION_TENANT = sql`(nullif(current_setting('app.tenant_id', true), ''))::uuid`;

// Every write to the job table. Queueing runs in the caller's transaction, so
// a job exists exactly when the write that wanted it commits. The runner
// (src/jobs/runner.ts) claims, finishes, retries and gives up through the rest.

export type JobRow = typeof job.$inferSelect;

export type NewJob = {
  kind: string;
  payload?: Record<string, unknown>;
  // At most one queued job per key. Queueing again for a key that has one
  // waiting moves it to now, resets its attempts and takes the new payload.
  dedupeKey?: string;
  // Whose places the job runs in: of the tenant's jobs, at most
  // MAX_RUNNING_PER_KEY of one group and key, and MAX_RUNNING_PER_GROUP of one
  // group, run at a time on all instances together. The rest wait.
  concurrency?: { group: string; key: string };
  maxAttempts: number;
  runAfter?: Date;
};

// So one slow receiver never holds up its owner's others, nor one owner's
// receivers everyone else's.
export const MAX_RUNNING_PER_KEY = 2;
export const MAX_RUNNING_PER_GROUP = 3;

// The job's tenant is the caller's (the column's default reads the
// connection's tenant, src/db/client.ts); queued as system work (asSystem), it
// is an instance-level job with none. Dedupe keys are per tenant.
export async function enqueue(tx: Tx | Db, j: NewJob): Promise<void> {
  const runAfter = j.runAfter ?? new Date();
  const payload = JSON.stringify(j.payload ?? {});
  if (j.dedupeKey !== undefined) {
    // A job given up on for this key is superseded by the new one.
    await tx.execute(sql`
      delete from ${job}
      where dedupe_key = ${j.dedupeKey} and status = 'failed'
        and tenant_id is not distinct from ${CONNECTION_TENANT}`);
  }
  // Raw SQL: the conflict target is the job_queued_dedupe index, whose first
  // part is an expression drizzle's target cannot name.
  await tx.execute(sql`
    insert into ${job} (id, kind, payload, dedupe_key, concurrency_key, max_attempts, run_after)
    values (${uuidv7()}, ${j.kind}, ${payload}::jsonb, ${j.dedupeKey ?? null},
      ${j.concurrency ? `${j.concurrency.group}|${j.concurrency.key}` : null}, ${j.maxAttempts}, ${runAfter.toISOString()}::timestamptz)
    on conflict (coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid), dedupe_key)
      where status = 'queued'
    do update set
      kind = excluded.kind,
      payload = excluded.payload,
      concurrency_key = excluded.concurrency_key,
      max_attempts = excluded.max_attempts,
      attempts = 0,
      run_after = excluded.run_after,
      last_error = null,
      updated_at = now()`);
}

// Takes the next job of one of these kinds that is due: a queued one whose
// run_after has passed, or a running one whose claim lapsed (its runner died or
// stalled). The claim counts as an attempt. SKIP LOCKED lets runners on several
// instances claim side by side without waiting on one another.
export async function claim(
  db: Db,
  kinds: readonly string[],
  runner: string,
  leaseMs: number,
  // Of the kinds, those that wait while their tenant is closed.
  heldWhenClosed: readonly string[] = [],
): Promise<JobRow | undefined> {
  if (!kinds.length) return undefined;
  const kindList = sql.join(
    kinds.map((k) => sql`${k}`),
    sql`, `,
  );
  // System work: the claim looks at every tenant's jobs. A suspended tenant's
  // jobs wait until it is resumed. A closed one's go on: nothing queues new ones
  // there, so what was under way when it closed (an invoice's email, a webhook)
  // is finished then rather than sent a year later, when it opens again.
  const result = await asSystem(() =>
    db.transaction(async (tx) => {
      // Held while it counts what runs, so two claims never both take a last
      // place. One per lane (a lane is its kinds), and a statement of its own:
      // the claim below must see what the last one committed.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`job.claim:${[...kinds].sort().join()}`}, 0))`,
      );
      return tx.execute(sql`
    with live as materialized (
      select tenant_id, kind, concurrency_key as key, split_part(concurrency_key, '|', 1) as grp
      from ${job} where status = 'running' and locked_until >= now()
    ), full_keys as materialized (
      select tenant_id, key from live where key is not null
      group by tenant_id, key having count(*) >= ${MAX_RUNNING_PER_KEY}
    ), full_groups as materialized (
      select tenant_id, grp from live where key is not null
      group by tenant_id, grp having count(*) >= ${MAX_RUNNING_PER_GROUP}
    ), busy as materialized (
      select tenant_id, count(*) as n from live where kind in (${kindList}) group by tenant_id
    )
    update ${job} set
      status = 'running',
      attempts = ${job.attempts} + 1,
      locked_by = ${runner},
      locked_until = now() + ${`${leaseMs} milliseconds`}::interval,
      updated_at = now()
    where ${job.id} = (
      select id from ${job} c
      where kind in (${kindList})
        and ((status = 'queued' and run_after <= now())
          or (status = 'running' and locked_until < now()))
        and (c.tenant_id is null
          or exists (select 1 from ${tenant} t where t.id = c.tenant_id and t.status = 'active' and t.deleted_at is null
            and (${isActiveSql(sql`t`)} or not (c.kind = any(${sql.param([...heldWhenClosed])}::text[])))))
        and (c.concurrency_key is null or (
          not exists (select 1 from full_keys f
            where f.key = c.concurrency_key and f.tenant_id is not distinct from c.tenant_id)
          and not exists (select 1 from full_groups g
            where g.grp = split_part(c.concurrency_key, '|', 1) and g.tenant_id is not distinct from c.tenant_id)))
      -- Fairness between tenants: a tenant with fewer jobs of these kinds
      -- running now goes first, so one busy tenant cannot starve the rest.
      order by coalesce((select b.n from busy b where b.tenant_id is not distinct from c.tenant_id), 0),
        coalesce(case when status = 'running' then locked_until end, run_after), id
      for update skip locked
      limit 1
    )
    returning *`);
    }),
  );
  const raw = result.rows[0] as Record<string, unknown> | undefined;
  return raw ? rowOf(raw) : undefined;
}

// db.execute hands back column names and driver values; this is the row as
// drizzle's own selects would give it.
function rowOf(r: Record<string, unknown>): JobRow {
  const date = (v: unknown) => (v === null || v === undefined ? null : new Date(v as string));
  return {
    id: r.id as string,
    kind: r.kind as string,
    tenantId: (r.tenant_id as string | null) ?? null,
    payload: r.payload as Record<string, unknown>,
    dedupeKey: (r.dedupe_key as string | null) ?? null,
    concurrencyKey: (r.concurrency_key as string | null) ?? null,
    status: r.status as JobRow["status"],
    attempts: Number(r.attempts),
    maxAttempts: Number(r.max_attempts),
    runAfter: date(r.run_after) as Date,
    lockedBy: (r.locked_by as string | null) ?? null,
    lockedUntil: date(r.locked_until),
    lastError: (r.last_error as string | null) ?? null,
    createdAt: date(r.created_at) as Date,
    updatedAt: date(r.updated_at) as Date,
  };
}

// Only the runner holding the claim may finish, retry or fail the job: a
// runner whose claim lapsed and was taken over finds no row and changes
// nothing.
const held = (j: JobRow) =>
  and(
    eq(job.id, j.id),
    eq(job.status, "running"),
    eq(job.lockedBy, j.lockedBy ?? ""),
    eq(job.attempts, j.attempts),
  );

// Done: the row goes. False when the claim was lost.
export async function complete(db: Db | Tx, j: JobRow): Promise<boolean> {
  const gone = await db.delete(job).where(held(j)).returning({ id: job.id });
  return gone.length > 0;
}

// True when a newer job for the same dedupe key was queued while this one ran
// (the write that queued it changed what this one was for). Retrying or giving
// up on this one would then be wrong: the newer job answers instead.
export async function superseded(db: Db | Tx, j: JobRow): Promise<boolean> {
  if (j.dedupeKey === null) return false;
  const [newer] = await db
    .select({ id: job.id })
    .from(job)
    .where(
      and(
        eq(job.dedupeKey, j.dedupeKey),
        eq(job.status, "queued"),
        ne(job.id, j.id),
        j.tenantId === null ? isNull(job.tenantId) : eq(job.tenantId, j.tenantId),
      ),
    )
    .limit(1);
  return newer !== undefined;
}

// Back to the queue, to run again at runAfter. A newer job queued for the same
// key meanwhile takes its place: this one is dropped. Call with the pool, not
// in a transaction, since the unique violation that says so aborts one.
export async function retryLater(db: Db, j: JobRow, runAfter: Date, error: string): Promise<boolean> {
  try {
    const rows = await db
      .update(job)
      .set({ status: "queued", runAfter, lockedBy: null, lockedUntil: null, lastError: clip(error) })
      .where(held(j))
      .returning({ id: job.id });
    return rows.length > 0;
  } catch (err) {
    const { code, constraint } = pgErrorOf(err);
    if (code !== UNIQUE_VIOLATION || constraint !== "job_queued_dedupe") throw err;
    return complete(db, j);
  }
}

// Put back to wait, without spending the attempt its claim counted: the job
// could not run yet (its module is disabled), which is not a failure. A newer
// job for the same key meanwhile takes its place, as in retryLater.
export async function holdLater(db: Db, j: JobRow, runAfter: Date, reason: string): Promise<boolean> {
  try {
    const rows = await db
      .update(job)
      .set({
        status: "queued",
        runAfter,
        attempts: sql`greatest(${job.attempts} - 1, 0)`,
        lockedBy: null,
        lockedUntil: null,
        lastError: clip(reason),
      })
      .where(held(j))
      .returning({ id: job.id });
    return rows.length > 0;
  } catch (err) {
    const { code, constraint } = pgErrorOf(err);
    if (code !== UNIQUE_VIOLATION || constraint !== "job_queued_dedupe") throw err;
    return complete(db, j);
  }
}

// Given up on: kept as failed, out of the queue.
export async function fail(db: Db | Tx, j: JobRow, error: string): Promise<boolean> {
  const rows = await db
    .update(job)
    .set({ status: "failed", lockedBy: null, lockedUntil: null, lastError: clip(error) })
    .where(held(j))
    .returning({ id: job.id });
  return rows.length > 0;
}

const clip = (s: string) => (s.length > 2000 ? `${s.slice(0, 1999)}…` : s);

// The wait before attempt n + 1, after n failed: base doubled each time, capped,
// with a fifth either way of jitter so jobs that failed together spread out.
export function backoffMs(
  attempts: number,
  { baseMs, capMs }: { baseMs: number; capMs: number },
  random: () => number = Math.random,
): number {
  const exp = Math.min(capMs, baseMs * 2 ** Math.max(0, attempts - 1));
  return Math.round(exp * (0.8 + 0.4 * random()));
}
