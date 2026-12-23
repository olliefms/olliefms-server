import { Worker } from "node:worker_threads";
import { lt } from "drizzle-orm";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import { v2Upload } from "../db/schema/index.js";
import type { BlobStore } from "../documents/blobStore.js";
import { Problem } from "../http/problems.js";
import { enqueue } from "../jobs/queue.js";
import { type JobHandler, RetryableJobError } from "../jobs/runner.js";
import { asSystem, requireTenantId } from "../tenancy/context.js";
import { forEachTenant } from "../tenancy/store.js";
import { executeRun, failureOf, markFailed, markRunning, pruneRuns, RUN_JOB } from "./runs.js";
import { dropUpload, sweep, UPLOAD_DAYS } from "./uploads.js";

// A run reads a whole company into memory and works on it for a while, so it
// gets a thread and a memory limit of its own: every other request goes on, and
// an export too large ends the run, not the server.
// A quarter of what the container may use, 512 MB at most: the rest of the
// server needs its share.
const MB = 1024 * 1024;
const workerMb = () => Math.max(128, Math.min(512, Math.floor(process.constrainedMemory() / MB / 4) || 512));
export type WorkerInput = { tenantId: string; runId: string };
export type WorkerOutput = { failure: ReturnType<typeof failureOf> | null };

function inWorker(input: WorkerInput): Promise<ReturnType<typeof failureOf> | null> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./worker.js", import.meta.url), {
      workerData: input,
      resourceLimits: { maxOldGenerationSizeMb: workerMb(), maxYoungGenerationSizeMb: 32 },
    });
    let said: WorkerOutput | undefined;
    worker.once("message", (m: WorkerOutput) => {
      said = m;
    });
    worker.once("error", (err) => resolve(failureOf(err)));
    worker.once("exit", () =>
      said ? resolve(said.failure) : reject(new Error("the import's thread ended without an answer")),
    );
  });
}

export function runHandler(db: Db, config: Config, store: BlobStore): JobHandler {
  const external = config.oidc !== null && config.oidc !== undefined;
  // Run from source (development, tests) there is no worker.js to start.
  const built = import.meta.url.endsWith(".js");
  return {
    kind: RUN_JOB,
    lane: "import",
    maxAttempts: 2,
    backoff: { baseMs: 5_000, capMs: 5_000 },
    async run(payload) {
      const runId = String(payload.runId);
      if (!(await markRunning(db, runId)).length) return;
      const failure = built
        ? await inWorker({ tenantId: requireTenantId(), runId })
        : await executeRun(db, store, runId, { external }).then(() => null, failureOf);
      if (!failure) return;
      const { again, ...why } = failure;
      if (again) throw new RetryableJobError(why.detail);
      await markFailed(db, runId, why);
    },
    async giveUp(payload, error) {
      await markFailed(db, String(payload.runId), { reason: "unexpected", detail: error.slice(0, 300) });
    },
  };
}

export const PRUNE_JOB = "v2.prune";
const DAY_MS = 86_400_000;

export const queueUploadPrune = (db: Db, runAfter = new Date()) =>
  asSystem(() => enqueue(db, { kind: PRUNE_JOB, dedupeKey: PRUNE_JOB, maxAttempts: 5, runAfter }));

// Daily: exports nobody has used for UPLOAD_DAYS, and old trial runs.
export function uploadPruneHandler(db: Db, store: BlobStore): JobHandler {
  return {
    kind: PRUNE_JOB,
    lane: "default",
    recurring: true,
    maxAttempts: 5,
    backoff: { baseMs: 60_000, capMs: 3_600_000 },
    async run() {
      const before = new Date(Date.now() - UPLOAD_DAYS * DAY_MS);
      await forEachTenant(db, async () => {
        await pruneRuns(db, before);
        const [old] = await db.select({ id: v2Upload.id }).from(v2Upload).where(lt(v2Upload.usedAt, before));
        if (!old) return;
        try {
          await sweep(db, store, await db.transaction((tx) => dropUpload(tx)));
        } catch (err) {
          // A run began meanwhile: it is in use.
          if (!(err instanceof Problem)) throw err;
        }
      });
      await queueUploadPrune(db, new Date(Date.now() + DAY_MS));
    },
  };
}
