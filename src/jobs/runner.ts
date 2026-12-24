import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { Db } from "../db/client.js";
import { asSystem, DEFAULT_TENANT_ID, runInTenant } from "../tenancy/context.js";
import { tenantNow } from "../tenancy/service.js";
import { learnTenantAddress } from "../tenancy/urls.js";
import { backoffMs, claim, complete, fail, holdLater, type JobRow, retryLater, superseded } from "./queue.js";

// The background job runner. Each server instance runs one (JOBS=off turns it
// off), and runners on several instances share the job table safely: a claim is
// a row lock taken with SKIP LOCKED, and a claim that lapses (its runner died)
// is taken again after leaseMs. A job may therefore run more than once, so a
// handler must be safe to repeat.
//
// Each handler names its lane, and each lane has its own claim loops: one per
// job it may run at once on this instance. `geocode` runs one at a time, which
// keeps Nominatim's one request a second, and so does `routing`; `delivery` runs several, so a slow
// receiver never holds up the rest; `import` runs one, because it holds a whole
// company in memory; `default` runs one. A slow job in one lane
// never waits on, or holds up, another lane.
export const JOB_LANES = ["default", "geocode", "routing", "delivery", "import", "demo"] as const;
export type JobLane = (typeof JOB_LANES)[number];
export type LaneConcurrency = Record<JobLane, number>;
export const DEFAULT_LANE_CONCURRENCY: LaneConcurrency = {
  default: 1,
  geocode: 1,
  routing: 1,
  delivery: 8,
  import: 1,
  demo: 2,
};

// The longest a service's own Retry-After may put a job off.
export const MAX_RETRY_AFTER_MS = 12 * 3600_000;

// A failure worth trying again later: a service that was down, slow or busy.
// retryAfterMs, when the service said how long to wait, sets the least wait,
// up to MAX_RETRY_AFTER_MS.
export class RetryableJobError extends Error {
  constructor(
    message: string,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

// Not a failure: the job cannot run yet and waits holdMs, its attempt given
// back. Module jobs throw it while their module is disabled.
export class HeldJobError extends Error {
  constructor(
    message: string,
    public readonly holdMs: number,
  ) {
    super(message);
  }
}

export type JobHandler = {
  kind: string;
  // Declared by every handler, so a new kind never lands in a lane by default.
  lane: JobLane;
  maxAttempts: number;
  backoff: { baseMs: number; capMs: number };
  // A job that repeats for as long as the server runs, each run queueing the
  // next (a tick, a scan, a prune). It is never given up on: a run that throws,
  // whatever it throws and however often, is tried again with backoff, since
  // nothing else would queue it before the next boot. maxAttempts is not read.
  recurring?: true;
  // Waits while its company is closed: it goes on for as long as the company
  // does, or calls on a module. Any other queued job is finished (claim).
  heldWhenClosed?: true;
  // What the job sends to anyone or asks of another service, which a demo
  // company never does, as strangers use it (docs/design/demo-company.md, DM14):
  // inDemo runs in its place there, and "skip" does nothing. "never": it does
  // neither. Every handler outside the default lane says which
  // (test/unit/job-outside.test.ts).
  outside?: "never" | { inDemo: "skip" | JobHandler["run"] };
  // Runs the job. Throwing RetryableJobError queues it again with backoff until
  // maxAttempts; any other error is a bug or bad data, and gives up at once
  // (but see recurring).
  run(payload: Record<string, unknown>, job: JobRow): Promise<void>;
  // Called once when the job is given up on, before it is marked failed. A
  // newer job for the same key can be queued while it runs; a handler whose
  // giving up writes elsewhere checks superseded() under its own lock.
  giveUp?(payload: Record<string, unknown>, error: string, job: JobRow): Promise<void>;
};

export type JobRunner = {
  start(): void;
  // Look for work now instead of at the next poll. A write that queued a job
  // calls it after its transaction commits.
  wake(): void;
  // Claims and runs one due job, of one lane's kinds when a lane is named. True
  // when there was one. Tests drive the runner with this instead of start().
  runOnce(lane?: JobLane): Promise<boolean>;
  // Stops claiming and waits for the job in hand to finish.
  stop(): Promise<void>;
};

type Log = Pick<Console, "log" | "warn" | "error">;

// A tenant that can't be found counts as a demo: nothing is sent for it.
async function inDemo(db: Db, job: JobRow): Promise<boolean> {
  if (!job.tenantId || job.tenantId === DEFAULT_TENANT_ID) return false;
  return (await tenantNow(db, job.tenantId))?.demo !== false;
}

export function createJobRunner(opts: {
  db: Db;
  handlers: JobHandler[];
  lanes?: Partial<LaneConcurrency>;
  pollMs?: number;
  leaseMs?: number;
  now?: () => Date;
  log?: Log;
}): JobRunner {
  const { db } = opts;
  const pollMs = opts.pollMs ?? 2_000;
  const leaseMs = opts.leaseMs ?? 5 * 60_000;
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? console;
  const handlers = new Map(opts.handlers.map((h) => [h.kind, h]));
  const kinds = [...handlers.keys()];
  const heldWhenClosed = opts.handlers.filter((h) => h.heldWhenClosed).map((h) => h.kind);
  const kindsOf = (lane: JobLane) => opts.handlers.filter((h) => h.lane === lane).map((h) => h.kind);
  const concurrency = { ...DEFAULT_LANE_CONCURRENCY, ...opts.lanes };
  const name = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

  let running = false;
  let loops: Promise<void>[] = [];
  type Sleeper = { timer: NodeJS.Timeout; resolve: () => void };
  const sleepers = new Set<Sleeper>();

  const rouse = (s: Sleeper) => {
    clearTimeout(s.timer);
    sleepers.delete(s);
    s.resolve();
  };
  // Every idle loop looks again: a write does not know which lane its job is in.
  const wake = () => {
    for (const s of [...sleepers]) rouse(s);
  };

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const s: Sleeper = { timer: setTimeout(() => rouse(s), ms), resolve };
      sleepers.add(s);
    });

  async function settle(job: JobRow, handler: JobHandler, error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof HeldJobError) {
      await holdLater(db, job, new Date(now().getTime() + error.holdMs), message);
      return;
    }
    const retryable = error instanceof RetryableJobError;
    const retryAfterMs = retryable ? (error.retryAfterMs ?? 0) : 0;
    if (!retryable) log.error(`job ${job.kind} ${job.id} failed:`, error);
    // A newer job for the same key was queued while this one ran: it answers
    // instead, so this one is neither retried nor given up on.
    if (await superseded(db, job)) {
      await complete(db, job);
      log.warn(`job ${job.kind} ${job.id}: attempt ${job.attempts} failed, superseded by a newer job`);
      return;
    }
    if (handler.recurring || (retryable && job.attempts < job.maxAttempts)) {
      const wait = Math.max(
        backoffMs(job.attempts, handler.backoff),
        Math.min(retryAfterMs, MAX_RETRY_AFTER_MS),
      );
      await retryLater(db, job, new Date(now().getTime() + wait), message);
      log.warn(
        `job ${job.kind} ${job.id}: attempt ${job.attempts} failed, retrying in ${Math.round(wait / 1000)}s`,
      );
      return;
    }
    await giveUp(job, handler, message);
  }

  async function giveUp(job: JobRow, handler: JobHandler, message: string) {
    try {
      await handler.giveUp?.(job.payload, message, job);
    } catch (err) {
      log.error(`job ${job.kind} ${job.id}: giving up failed:`, err);
    }
    await fail(db, job, message);
    log.warn(`job ${job.kind} ${job.id} given up after ${job.attempts} attempt(s)`);
  }

  async function runOnce(lane?: JobLane): Promise<boolean> {
    const job = await claim(db, lane ? kindsOf(lane) : kinds, name, leaseMs, heldWhenClosed);
    if (!job) return false;
    // The job runs, and is finished, as its tenant: every query it makes sees
    // that tenant's rows only. An instance-level job runs as system work.
    if (!job.tenantId) return asSystem(() => runClaimed(job));
    const tenantId = job.tenantId;
    // The tenant's address, for links and issuers its handler builds.
    await learnTenantAddress(db, tenantId);
    return runInTenant(tenantId, () => runClaimed(job));
  }

  async function runClaimed(job: JobRow): Promise<boolean> {
    const handler = handlers.get(job.kind);
    if (!handler) throw new Error(`job ${job.id}: no handler for ${job.kind}`);
    // A claim that lapsed on its last attempt (its runner died mid-run) has
    // had its tries. A recurring one has no last attempt.
    if (!handler.recurring && job.attempts > job.maxAttempts) {
      if (await superseded(db, job)) await complete(db, job);
      else await giveUp(job, handler, job.lastError ?? "the runner stopped while the job ran");
      return true;
    }
    try {
      if (!handler.outside || handler.outside === "never" || !(await inDemo(db, job)))
        await handler.run(job.payload, job);
      else if (handler.outside.inDemo !== "skip") await handler.outside.inDemo(job.payload, job);
    } catch (err) {
      await settle(job, handler, err);
      return true;
    }
    await complete(db, job);
    return true;
  }

  async function run(lane: JobLane) {
    while (running) {
      let worked = false;
      try {
        worked = await runOnce(lane);
      } catch (err) {
        // The database was unreachable, or a bug: wait a poll and try again.
        log.error("job runner:", err);
      }
      if (!worked && running) await sleep(pollMs);
    }
  }

  return {
    start() {
      if (running || !kinds.length) return;
      running = true;
      for (const lane of JOB_LANES) {
        if (!kindsOf(lane).length) continue;
        for (let i = 0; i < Math.max(1, concurrency[lane]); i++) loops.push(run(lane));
      }
    },
    wake,
    runOnce,
    async stop() {
      running = false;
      wake();
      await Promise.all(loops);
      loops = [];
    },
  };
}
