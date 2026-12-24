import { Worker } from "node:worker_threads";
import { lt } from "drizzle-orm";
import { sanitise } from "../cli/errors.js";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import { v2ImportRun, v2Upload } from "../db/schema/index.js";
import type { BlobStore } from "../documents/blobStore.js";
import { Problem } from "../http/problems.js";
import { enqueue } from "../jobs/queue.js";
import { type JobHandler, RetryableJobError } from "../jobs/runner.js";
import { asSystem, requireTenantId } from "../tenancy/context.js";
import { forEveryTenant } from "../tenancy/store.js";
import { endStranded, isActive, RUN_JOB } from "./active.js";
import { executeRun, failureOf, markFailed, markRunning, pruneRuns } from "./runs.js";
import { dropUpload, sweepDropped, UPLOAD_DAYS } from "./uploads.js";

// A run reads a whole company into memory and works on it for a while, so it
// gets a thread and a memory limit of its own: every other request goes on, and
// an export too large ends the run, not the server.
// A quarter of what the container may use, 512 MB at most: the rest of the
// server needs its share.
const MB = 1024 * 1024;
const workerMb = () => Math.max(128, Math.min(512, Math.floor(process.constrainedMemory() / MB / 4) || 512));
// The next company's run waits for this one.
const RUN_MS = 30 * 60_000;
export type WorkerInput = { tenantId: string; runId: string };
export type WorkerOutput = { failure: ReturnType<typeof failureOf> | null };

function inWorker(input: WorkerInput): Promise<ReturnType<typeof failureOf> | null> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./worker.js", import.meta.url), {
      workerData: input,
      resourceLimits: { maxOldGenerationSizeMb: workerMb(), maxYoungGenerationSizeMb: 32 },
    });
    let said: WorkerOutput | undefined;
    const late = setTimeout(() => {
      resolve({
        reason: "too-large",
        detail: `The run took longer than ${RUN_MS / 60_000} minutes. Whoever runs the server can import the export with its command line`,
        again: false,
      });
      void worker.terminate();
    }, RUN_MS);
    worker.once("message", (m: WorkerOutput) => {
      said = m;
    });
    worker.once("error", (err) => resolve(failureOf(err)));
    worker.once("exit", () => {
      clearTimeout(late);
      if (said) resolve(said.failure);
      else reject(new Error("the import's thread ended without an answer"));
    });
  });
}

export function runHandler(db: Db, config: Config, store: BlobStore): JobHandler {
  const external = config.oidc !== null && config.oidc !== undefined;
  // Run from source (development, tests) there is no worker.js to start.
  const built = import.meta.url.endsWith(".js");
  return {
    kind: RUN_JOB,
    lane: "import",
    outside: "never",
    maxAttempts: 2,
    backoff: { baseMs: 5_000, capMs: 5_000 },
    async run(payload) {
      const runId = String(payload.runId);
      const mine = await markRunning(db, runId).catch((err) => {
        throw new RetryableJobError(sanitise(err).message);
      });
      if (!mine.length) return;
      const failure = built
        ? await inWorker({ tenantId: requireTenantId(), runId })
        : await executeRun(db, store, runId, { external }).then(() => null, failureOf);
      if (!failure) {
        await queueSweep(db).catch(() => {});
        return;
      }
      const { again, ...why } = failure;
      if (again) throw new RetryableJobError(why.detail);
      await markFailed(db, runId, why);
      await queueSweep(db).catch(() => {});
    },
    async giveUp(payload, error) {
      await markFailed(db, String(payload.runId), { reason: "unexpected", detail: error.slice(0, 300) });
      await queueSweep(db).catch(() => {});
    },
  };
}

export const PRUNE_JOB = "v2.prune";
export const SWEEP_JOB = "v2.sweep";
const DAY_MS = 86_400_000;

export const queueUploadPrune = (db: Db, runAfter = new Date()) =>
  asSystem(() => enqueue(db, { kind: PRUNE_JOB, dedupeKey: PRUNE_JOB, maxAttempts: 5, runAfter }));
export const queueSweep = (db: Db) =>
  asSystem(() => enqueue(db, { kind: SWEEP_JOB, dedupeKey: SWEEP_JOB, maxAttempts: 8 }));

// Daily, in every tenant: exports nobody has used for UPLOAD_DAYS, old trial
// runs, and runs that can no longer end.
export function uploadPruneHandler(db: Db): JobHandler {
  return {
    kind: PRUNE_JOB,
    lane: "default",
    recurring: true,
    maxAttempts: 5,
    backoff: { baseMs: 60_000, capMs: 3_600_000 },
    async run() {
      const before = new Date(Date.now() - UPLOAD_DAYS * DAY_MS);
      await forEveryTenant(db, async () => {
        try {
          await db.transaction(endStranded);
          await pruneRuns(db, before);
          const [old] = await db
            .select({ id: v2Upload.id })
            .from(v2Upload)
            .where(lt(v2Upload.usedAt, before));
          if (old) await db.transaction(dropUpload);
        } catch (err) {
          // A run began meanwhile: the export is in use.
          if (err instanceof Problem) return;
          // One tenant's failure never holds back the others.
          console.warn(`${PRUNE_JOB}: a tenant's pass failed`, sanitise(err).message);
        }
      });
      await queueSweep(db);
      await queueUploadPrune(db, new Date(Date.now() + DAY_MS));
    },
  };
}

const SWEEP_BATCH = 500;
const SWEEP_MS = 60_000;

// Deletes the files of exports that were deleted or replaced, in every tenant,
// a while at a time so that an import need not wait long for its turn.
export function sweepHandler(db: Db, store: BlobStore): JobHandler {
  return {
    kind: SWEEP_JOB,
    lane: "import",
    outside: "never",
    maxAttempts: 8,
    backoff: { baseMs: 30_000, capMs: 3_600_000 },
    async run() {
      const until = Date.now() + SWEEP_MS;
      let failed: string | undefined;
      let more = false;
      await forEveryTenant(db, async () => {
        try {
          // A run's own files are not named yet: it asks for a sweep when it ends.
          const [run] = await db.select({ id: v2ImportRun.id }).from(v2ImportRun).where(isActive);
          if (run) return;
          let left = 1;
          while (left && Date.now() < until) left = await sweepDropped(db, store, SWEEP_BATCH);
          more ||= left > 0;
        } catch (err) {
          failed = sanitise(err).message;
        }
      });
      if (failed) throw new RetryableJobError(`files of an export could not be deleted: ${failed}`);
      if (more) await queueSweep(db);
    },
  };
}
