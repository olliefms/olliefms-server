import { and, eq, ne, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { job } from "../db/schema/index.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";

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
  maxAttempts: number;
  runAfter?: Date;
  // Jobs that share a key run at most the handler's perKeyLimit at a time
  // (claim). Kept in the payload as CONCURRENCY_KEY.
  concurrencyKey?: string;
};

export const CONCURRENCY_KEY = "concurrencyKey";
// Taken by every claim that applies a per-key limit, so two claimers never
// both see a key below its limit.
const KEYED_CLAIM_LOCK = "job.claim.keyed";

export async function enqueue(tx: Tx | Db, j: NewJob): Promise<void> {
  const runAfter = j.runAfter ?? new Date();
  const payload =
    j.concurrencyKey === undefined
      ? (j.payload ?? {})
      : { ...j.payload, [CONCURRENCY_KEY]: j.concurrencyKey };
  if (j.dedupeKey !== undefined) {
    // A job given up on for this key is superseded by the new one.
    await tx.delete(job).where(and(eq(job.dedupeKey, j.dedupeKey), eq(job.status, "failed")));
  }
  await tx
    .insert(job)
    .values({
      kind: j.kind,
      payload,
      dedupeKey: j.dedupeKey ?? null,
      maxAttempts: j.maxAttempts,
      runAfter,
    })
    .onConflictDoUpdate({
      target: job.dedupeKey,
      targetWhere: sql`${job.status} = 'queued'`,
      set: {
        kind: j.kind,
        payload,
        maxAttempts: j.maxAttempts,
        attempts: 0,
        runAfter,
        lastError: null,
      },
    });
}

// Takes the next job of one of these kinds that is due: a queued one whose
// run_after has passed, or a running one whose claim lapsed (its runner died or
// stalled). The claim counts as an attempt. SKIP LOCKED lets runners on several
// instances claim side by side without waiting on one another.
//
// With perKeyLimit, a job whose concurrency key already has that many live
// claims is passed over until one finishes. Those claims take one advisory
// lock in turn, so the count each one sees includes every claim before it.
export async function claim(
  db: Db,
  kinds: readonly string[],
  runner: string,
  leaseMs: number,
  perKeyLimit?: number,
): Promise<JobRow | undefined> {
  if (!kinds.length) return undefined;
  const kindList = sql.join(
    kinds.map((k) => sql`${k}`),
    sql`, `,
  );
  const keyed =
    perKeyLimit === undefined
      ? sql``
      : sql`and (c.payload->>${CONCURRENCY_KEY} is null or (
          select count(*) from job r
          where r.payload->>${CONCURRENCY_KEY} = c.payload->>${CONCURRENCY_KEY}
            and r.status = 'running' and r.locked_until >= now()
        ) < ${Math.max(1, perKeyLimit)})`;
  const statement = sql`
    update ${job} set
      status = 'running',
      attempts = ${job.attempts} + 1,
      locked_by = ${runner},
      locked_until = now() + ${`${leaseMs} milliseconds`}::interval,
      updated_at = now()
    where ${job.id} = (
      select c.id from job c
      where c.kind in (${kindList})
        and ((c.status = 'queued' and c.run_after <= now())
          or (c.status = 'running' and c.locked_until < now()))
        ${keyed}
      order by coalesce(case when c.status = 'running' then c.locked_until end, c.run_after), c.id
      for update skip locked
      limit 1
    )
    returning *`;
  const result =
    perKeyLimit === undefined
      ? await db.execute(statement)
      : await db.transaction(async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${KEYED_CLAIM_LOCK}))`);
          return tx.execute(statement);
        });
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
    payload: r.payload as Record<string, unknown>,
    dedupeKey: (r.dedupe_key as string | null) ?? null,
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
    .where(and(eq(job.dedupeKey, j.dedupeKey), eq(job.status, "queued"), ne(job.id, j.id)))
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
