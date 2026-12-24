import { and, desc, eq, getTableColumns, gt, lt, or, sql } from "drizzle-orm";
import { type AuditDraft, recordAudit } from "../cli/audit.js";
import { CliError, errorChain, refused, sanitise } from "../cli/errors.js";
import type { Db, Tx } from "../db/client.js";
import { principal, v2ImportRun, v2Upload } from "../db/schema/index.js";
import type { BlobStore } from "../documents/blobStore.js";
import { conflict, notFound, Problem } from "../http/problems.js";
import { enqueue } from "../jobs/queue.js";
import { active, actorOf, endFailed, RUN_JOB, refuseWhileRunning } from "./active.js";
import { applyImport, checkReady, type Imported } from "./apply.js";
import { takeFiles } from "./files.js";
import { customerKey, type Issue } from "./plan.js";
import type { V2Export } from "./read.js";
import { forApi, reportLines } from "./report.js";
import {
  currentUpload,
  lockUpload,
  noteLoose,
  readUpload,
  recheckStored,
  requireComplete,
  type UploadManifest,
  uploadSource,
} from "./uploads.js";

// Trial runs and imports asked for through the API. Both are jobs, because one
// takes a minute or two. An import carries out a trial run that succeeded, on
// the same export with the same choices, so nobody imports what they could not
// have read first.

const RUNS_SHOWN = 20;

export type RunOptions = {
  payFrom: string | null;
  termsDays: number | null;
  customerMap: Array<{ from: string; to: string }>;
  replace: boolean;
  discardChanges: boolean;
};
export type RunRow = typeof v2ImportRun.$inferSelect;
export type Asker = { principalId: string; clientId: string | null };

export type RunSummary = {
  counts: Record<string, number>;
  replaced: number;
  totals: Array<{ label: string; v2: number; v3: number }>;
  unsettled: { count: number; amount: number };
  unbilled: { count: number; amount: number };
  payDifferences: number;
  issues: Array<{ severity: Issue["severity"]; code: string; count: number }>;
  peopleWithoutAccount: number;
};
export type RunReport = {
  text: string;
  issues: Issue[];
  unsettled: Imported["plan"]["unsettled"];
  unbilled: Imported["plan"]["unbilled"];
  payDifferences: Imported["payDifferences"];
  customers: Array<{ name: string; loads: number }>;
  people: Imported["people"];
};

async function queueRun(
  tx: Tx,
  by: Asker,
  values: Pick<typeof v2ImportRun.$inferInsert, "kind" | "uploadDigest" | "options" | "trialId">,
): Promise<RunRow> {
  const [run] = await tx
    .insert(v2ImportRun)
    .values({ ...values, createdBy: by.principalId, createdClientId: by.clientId })
    .returning();
  if (!run) throw new Error("run insert returned no row");
  await tx.update(v2Upload).set({ usedAt: new Date() });
  await enqueue(tx, { kind: RUN_JOB, dedupeKey: RUN_JOB, payload: { runId: run.id }, maxAttempts: 2 });
  return run;
}

export async function startTrial(tx: Tx, by: Asker, options: RunOptions): Promise<RunRow> {
  await lockUpload(tx);
  await refuseWhileRunning(tx);
  const upload = await requireComplete(tx);
  return queueRun(tx, by, { kind: "trial", uploadDigest: upload.digest, options });
}

export async function startImport(tx: Tx, by: Asker, trialId: string): Promise<RunRow> {
  await lockUpload(tx);
  await refuseWhileRunning(tx);
  const [trial] = await tx.select().from(v2ImportRun).where(eq(v2ImportRun.id, trialId));
  if (trial?.kind !== "trial") throw notFound("No such trial run");
  if (trial.status !== "succeeded") throw conflict("That trial run failed, so it cannot be imported");
  const upload = await requireComplete(tx);
  if (upload.digest !== trial.uploadDigest)
    throw conflict("Another export was sent since that trial run. Run a trial of it first");
  // It showed the company as it was before that import, not what is there now.
  const [since] = await tx
    .select({ id: v2ImportRun.id })
    .from(v2ImportRun)
    .where(
      and(
        eq(v2ImportRun.kind, "import"),
        eq(v2ImportRun.status, "succeeded"),
        gt(v2ImportRun.createdAt, trial.createdAt),
      ),
    )
    .limit(1);
  if (since) throw conflict("Records were imported since that trial run. Run another one first");
  const options = trial.options as RunOptions;
  if (options.payFrom === null && (trial.summary as RunSummary | null)?.unsettled.count) {
    throw new Problem(
      409,
      "pay-from-needed",
      "Conflict",
      "v2 has pay it never marked as settled. Run a trial with payFrom, which says what of it is still owed, and import that",
    );
  }
  return queueRun(tx, by, { kind: "import", uploadDigest: trial.uploadDigest, options, trialId });
}

// Without the report, which can be megabytes: the list is asked for every few
// seconds while a run is under way.
const { report: _report, ...listed } = getTableColumns(v2ImportRun);
const byName = { name: principal.displayName, username: principal.username };
export async function listRuns(db: Pick<Db, "select">, id?: string) {
  return db
    .select({ run: listed, ...byName })
    .from(v2ImportRun)
    .leftJoin(principal, eq(principal.id, v2ImportRun.createdBy))
    .where(id === undefined ? undefined : eq(v2ImportRun.id, id))
    .orderBy(desc(v2ImportRun.id))
    .limit(RUNS_SHOWN);
}

export async function reportOf(db: Pick<Db, "select">, id: string): Promise<RunReport | null> {
  const [run] = await db
    .select({ report: v2ImportRun.report })
    .from(v2ImportRun)
    .where(eq(v2ImportRun.id, id));
  return (run?.report as RunReport | null | undefined) ?? null;
}

const sum = (rows: ReadonlyArray<{ amount: number }>) =>
  Math.round(rows.reduce((n, r) => n + r.amount, 0) * 100) / 100;

function outcome(
  v2: V2Export,
  r: Imported,
  o: { dryRun: boolean; payFrom: string | null; external: boolean },
) {
  const groups = new Map<string, RunSummary["issues"][number]>();
  for (const i of r.plan.issues) {
    const g = groups.get(`${i.severity} ${i.code}`) ?? { severity: i.severity, code: i.code, count: 0 };
    g.count += 1;
    groups.set(`${i.severity} ${i.code}`, g);
  }
  const loads = new Map<string, number>();
  for (const l of r.plan.rows.load) loads.set(l.customerId, (loads.get(l.customerId) ?? 0) + 1);
  const summary: RunSummary = {
    counts: r.counts,
    replaced: r.replaced,
    totals: r.plan.totals.map(({ label, v2, v3 }) => ({ label, v2, v3 })),
    unsettled: { count: r.plan.unsettled.length, amount: sum(r.plan.unsettled) },
    unbilled: { count: r.plan.unbilled.length, amount: sum(r.plan.unbilled) },
    payDifferences: r.payDifferences.length,
    issues: [...groups.values()],
    peopleWithoutAccount: r.people.filter((p) => !p.matched).length,
  };
  const report: RunReport = {
    text: reportLines(v2, r, { ...o, full: true, api: true }).join("\n"),
    issues: r.plan.issues,
    unsettled: r.plan.unsettled,
    unbilled: r.plan.unbilled,
    payDifferences: r.payDifferences,
    customers: r.plan.rows.customer
      .map((c) => ({ name: c.name, loads: loads.get(c.id as string) ?? 0 }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    people: r.people,
  };
  return { summary, report };
}

class TrialRun extends Error {
  constructor(readonly result: Imported) {
    super("trial run");
  }
}

const done = (tx: Pick<Tx, "update">, id: string, o: ReturnType<typeof outcome>) =>
  tx
    .update(v2ImportRun)
    .set({ status: "succeeded", finishedAt: new Date(), summary: o.summary, report: o.report })
    .where(active(id));

// Does the run and writes how it ended, in the import's own transaction. A run
// can be claimed twice, when its first runner stalls: the second waits for the
// first one's transaction and then finds it done.
export async function executeRun(
  db: Db,
  store: BlobStore,
  runId: string,
  o: { external: boolean },
): Promise<void> {
  const [run] = await db.select().from(v2ImportRun).where(active(runId));
  if (!run) return;
  const upload = await currentUpload(db);
  if (!upload || upload.digest !== run.uploadDigest) throw refused("upload_gone", "the export is gone");
  const { payFrom, ...options } = run.options as RunOptions;
  const dryRun = run.kind === "trial";
  await db.transaction((tx) => checkReady(tx, options));
  if (await recheckStored(db, store)) {
    throw refused(
      "upload_incomplete",
      "part of the export is gone from the document store: send it again, which sends only what is missing, then try again",
    );
  }
  const put = async (sha: string, bytes: Uint8Array) => {
    await noteLoose(db, sha, bytes.length);
    await store.put(sha, bytes);
  };
  const v2 = await readUpload(upload.manifest as UploadManifest, store);
  const settings = {
    ...options,
    payFrom,
    now: new Date(),
    dryRun,
    customerMap: new Map(options.customerMap.map((c) => [customerKey(c.from), c.to])),
    files: await takeFiles(v2, await uploadSource(db, store), dryRun ? null : put),
    store: dryRun ? null : store,
  };
  const show = { dryRun, payFrom, external: o.external };
  try {
    await db.transaction(
      async (tx) => {
        // A thread that dies leaves its query running, with the run's row and
        // the company's locked, unless Postgres looks whether anyone is there.
        await tx.execute(sql`set local client_connection_check_interval = '5s'`);
        await tx.execute(sql`set local statement_timeout = '10min'`);
        const [mine] = await tx
          .select({ id: v2ImportRun.id })
          .from(v2ImportRun)
          .where(active(runId))
          .for("update");
        if (!mine) return;
        const result = await applyImport(tx, v2, settings);
        if (dryRun) throw new TrialRun(result);
        await done(tx, runId, outcome(v2, result, show));
        const { replace, discardChanges } = options;
        const { load, trip, invoice, settlement, document } = result.counts;
        const detail = { replace, discardChanges, payFrom, replaced: result.replaced };
        const draft: AuditDraft = {
          target: null,
          detail: {
            ...detail,
            loads: load,
            trips: trip,
            invoices: invoice,
            settlements: settlement,
            documents: document,
          },
        };
        await recordAudit(tx, "v2 import", draft, { result: "ok" }, actorOf(run));
      },
      { isolationLevel: "read committed" },
    );
  } catch (err) {
    if (!(err instanceof TrialRun)) throw err;
    await done(db, runId, outcome(v2, err.result, show));
  }
}

// How a run that did not finish ended. `again`: worth one more try.
export function failureOf(err: unknown): { reason: string; detail: string; again: boolean } {
  if (err instanceof CliError)
    return {
      reason: (err.reason ?? "refused").replaceAll("_", "-"),
      detail: forApi(err.message),
      again: false,
    };
  const codes = errorChain(err).map((e) => e.code);
  if (codes.includes("ERR_WORKER_OUT_OF_MEMORY")) {
    return {
      reason: "too-large",
      detail: "The export is too large for this server to import this way",
      again: false,
    };
  }
  return { reason: "unexpected", detail: `The run stopped: ${sanitise(err).message}`, again: true };
}

export const markRunning = (db: Db, id: string) =>
  db
    .update(v2ImportRun)
    .set({ status: "running", startedAt: sql`coalesce(${v2ImportRun.startedAt}, now())` })
    .where(active(id))
    .returning({ id: v2ImportRun.id });

export const markFailed = (db: Db, id: string, failure: { reason: string; detail: string }) =>
  db.transaction((tx) => endFailed(tx, id, failure));

// What an import did is kept; trial runs, and imports that failed, are not.
export const pruneRuns = (db: Db, before: Date) =>
  db
    .delete(v2ImportRun)
    .where(
      and(
        lt(v2ImportRun.finishedAt, before),
        or(eq(v2ImportRun.kind, "trial"), eq(v2ImportRun.status, "failed")),
      ),
    );
