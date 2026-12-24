import { parentPort, workerData } from "node:worker_threads";
import { loadConfig } from "../config.js";
import { createDb, surviveDrops } from "../db/client.js";
import { blobStoreFor } from "../documents/blobStore.js";
import { runInTenant } from "../tenancy/context.js";
import { setInstanceTunablesFrom } from "../tenancy/settings.js";
import type { WorkerInput, WorkerOutput } from "./jobs.js";
import { executeRun, failureOf } from "./runs.js";

// One trial run or import, on a thread of its own (src/v2import/jobs.ts).

const { tenantId, runId } = workerData as WorkerInput;
const config = loadConfig(process.env);
setInstanceTunablesFrom(config);
const { db, pool } = createDb(config.databaseUrl, { max: 2 });
surviveDrops(pool);
let out: WorkerOutput = { failure: null };
try {
  await runInTenant(tenantId, () =>
    executeRun(db, blobStoreFor(config.documents), runId, {
      external: config.oidc !== null && config.oidc !== undefined,
    }),
  );
} catch (err) {
  out = { failure: failureOf(err) };
}
await pool.end();
parentPort?.postMessage(out);
