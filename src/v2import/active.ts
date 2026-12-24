import { and, eq, inArray, sql } from "drizzle-orm";
import { type AuditActor, recordAudit } from "../cli/audit.js";
import type { Tx } from "../db/client.js";
import { job, v2ImportRun } from "../db/schema/index.js";
import { Problem } from "../http/problems.js";
import type { RunOptions, RunRow } from "./runs.js";

// The one run a company can have under way, and how it is ended.

export const RUN_JOB = "v2.import";

export const isActive = inArray(v2ImportRun.status, ["queued", "running"]);
export const active = (id: string) => and(eq(v2ImportRun.id, id), isActive);

export const actorOf = (run: RunRow): AuditActor => ({
  osUser: "(api)",
  actorPrincipalId: run.createdBy,
  actorClientId: run.createdClientId,
});

export async function endFailed(tx: Tx, id: string, failure: { reason: string; detail: string }) {
  const [run] = await tx
    .update(v2ImportRun)
    .set({ status: "failed", finishedAt: new Date(), failure })
    .where(active(id))
    .returning();
  if (run?.kind !== "import") return;
  const { replace, discardChanges, payFrom } = run.options as RunOptions;
  const draft = { target: null, detail: { replace, discardChanges, payFrom } };
  await recordAudit(tx, "v2 import", draft, { result: "refused", refusal: failure.reason }, actorOf(run));
}

// A run is queued with its job, so one whose job is no longer to be done, given
// up while the database could not be written, will never end by itself.
export async function endStranded(tx: Tx) {
  const stranded = await tx
    .select({ id: v2ImportRun.id })
    .from(v2ImportRun)
    .where(
      and(
        isActive,
        sql`not exists (select 1 from ${job} j where j.kind = ${RUN_JOB} and j.status in ('queued', 'running')
          and j.payload->>'runId' = ${v2ImportRun.id}::text)`,
      ),
    );
  for (const { id } of stranded) {
    await endFailed(tx, id, { reason: "unexpected", detail: "The run stopped before it ended" });
  }
}

export async function refuseWhileRunning(tx: Tx) {
  await endStranded(tx);
  const [run] = await tx.select({ id: v2ImportRun.id }).from(v2ImportRun).where(isActive);
  if (run) {
    throw new Problem(
      409,
      "import-running",
      "Conflict",
      "A trial run or an import is under way. Wait for it to end",
    );
  }
}
