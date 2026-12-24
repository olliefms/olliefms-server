import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import {
  factor,
  factorEntry,
  factoringSchedule,
  getTenantSetting,
  invoice,
  invoiceDelivery,
  setTenantSetting,
} from "../db/schema/index.js";
import type { BlobStore } from "../documents/blobStore.js";
import { writeEvent } from "../events/journal.js";
import { fleetToday } from "../fleet/common.js";
import { AttachmentsUnbuildable, deliveryAttachments, renderInvoice } from "../invoices/delivery.js";
import { findInvoice, invoiceUpdated } from "../invoices/store.js";
import { HeldJobError, type JobHandler, RetryableJobError } from "../jobs/runner.js";
import { cents } from "../loads/store.js";
import type { FactoringSubmission, FactorReportEntry } from "../module-api/index.js";
import type { ModuleHost } from "../modules/host.js";
import { findState } from "../modules/state.js";
import { raiseNotification } from "../notifications/raise.js";
import { lockInvoices } from "../receivables/store.js";
import {
  addDays,
  ENTRY_KIND,
  findSchedule,
  liveEntryOf,
  REPORT_JOB,
  SCHEDULE_KIND,
  SUBMIT_ATTEMPTS,
  SUBMIT_JOB,
} from "./store.js";

// Factoring backends (module interface 0.3.0, docs/operations/factoring.md):
// a factor that names a module has its schedules submitted, and its reports
// read, through that module's `factoring` backend. Both run here, as jobs in
// the delivery lane, the module's call outside any transaction; what it
// answers is written only while what was asked still holds.

const SYSTEM = { kind: "system" } as const;
const REPORT_CURSOR = "factoring_report";
export const REPORT_OVERLAP_DAYS = 30;
const HOLD_MS = 10 * 60_000;

// A module's error as a job error: one marked retryable is worth another try.
function asJobError(err: unknown): unknown {
  const e = err as { retryable?: unknown; retryAfterMs?: unknown; message?: unknown };
  if (e && e.retryable === true) {
    return new RetryableJobError(
      String(e.message ?? "the factor's system is busy"),
      typeof e.retryAfterMs === "number" ? e.retryAfterMs : undefined,
    );
  }
  return err;
}

async function backendFor(db: Db, host: ModuleHost | undefined, moduleName: string | null) {
  const m = moduleName ? host?.find(moduleName) : undefined;
  const backend = m?.def.factoring;
  if (!m || !backend)
    throw new Error(`module ${moduleName ?? "(none)"} with a factoring backend is not loaded`);
  const state = await findState(db, m.def.name);
  if (!state?.enabled) throw new HeldJobError(`module ${m.def.name} is disabled`, HOLD_MS);
  return { m, backend, ctx: host?.contextFor(m) };
}

export function factoringHandlers(
  db: Db,
  deps: { modules?: ModuleHost | undefined; blobs?: BlobStore | undefined },
): JobHandler[] {
  const submit: JobHandler = {
    kind: SUBMIT_JOB,
    outside: { inDemo: "skip" },
    lane: "delivery",
    maxAttempts: SUBMIT_ATTEMPTS,
    backoff: { baseMs: 60_000, capMs: 4 * 3_600_000 },
    async run(payload) {
      const scheduleId = String(payload.scheduleId);
      const deliveryIds = (payload.deliveryIds as string[] | undefined) ?? [];
      const s = await findSchedule(db, scheduleId);
      // Accepted already, or withdrawn after a failure: nothing to do.
      if (!s || s.submittedAt || !s.submitQueuedAt || !s.pdf) return;
      const [f] = await db.select().from(factor).where(eq(factor.id, s.factorId));
      if (!f) return;
      const { backend, ctx } = await backendFor(db, deps.modules, f.module);
      if (!deps.blobs) throw new Error("this server cannot read documents to hand the factor");
      const deliveries = deliveryIds.length
        ? await db.select().from(invoiceDelivery).where(inArray(invoiceDelivery.id, deliveryIds))
        : [];
      const invoices: Array<FactoringSubmission["invoices"][number]> = [];
      for (const line of s.invoices.filter((i) => !i.rejected)) {
        const inv = await findInvoice(db, line.invoiceId);
        const d = deliveries.find((x) => x.invoiceId === line.invoiceId);
        if (!inv || !d) throw new Error(`invoice ${line.invoiceNumber}: its sending is gone`);
        let files: Awaited<ReturnType<typeof deliveryAttachments>>;
        try {
          files = await deliveryAttachments(db, deps.blobs, d.id);
        } catch (err) {
          if (err instanceof AttachmentsUnbuildable) throw err;
          throw new RetryableJobError(`the documents could not be read: ${(err as Error).message}`);
        }
        invoices.push({
          id: inv.id,
          invoiceNumber: inv.invoiceNumber,
          invoicedOn: inv.invoicedOn,
          dueOn: inv.dueOn,
          amount: line.amount,
          debtor: { name: line.customerName, mcNumber: inv.billToMcNumber },
          loadNumbers: inv.loads.map((l) => l.loadNumber),
          files: files.map((x) => ({ filename: x.filename, contentType: x.contentType, content: x.content })),
        });
      }
      const submission: FactoringSubmission = {
        submissionId: `${s.id}:${s.submitQueuedAt.toISOString()}`,
        factor: { id: f.id, name: f.name },
        schedule: {
          id: s.id,
          number: s.scheduleNumber,
          total: s.total,
          pdf: {
            filename: `Schedule-${s.scheduleNumber}.pdf`,
            contentType: "application/pdf",
            content: s.pdf,
          },
        },
        invoices,
      };
      let answer: { reference: string | null };
      try {
        answer = await backend.submit(submission, ctx as NonNullable<typeof ctx>);
      } catch (err) {
        throw asJobError(err);
      }
      await db.transaction(async (tx) => {
        const [now] = await tx
          .select()
          .from(factoringSchedule)
          .where(eq(factoringSchedule.id, scheduleId))
          .for("update");
        if (!now || now.submittedAt || !now.submitQueuedAt || !now.submitQueuedBy) return;
        await tx
          .update(factoringSchedule)
          .set({
            submittedAt: new Date(),
            submittedBy: now.submitQueuedBy,
            submitMethod: "module",
            submitReference: answer.reference?.slice(0, 200) ?? null,
            submitError: null,
          })
          .where(eq(factoringSchedule.id, scheduleId));
        if (deliveryIds.length) {
          await tx
            .update(invoiceDelivery)
            .set({ status: "sent", reference: answer.reference?.slice(0, 200) ?? null })
            .where(and(inArray(invoiceDelivery.id, deliveryIds), eq(invoiceDelivery.status, "queued")));
        }
        writeEvent(tx, {
          type: `${SCHEDULE_KIND}.updated`,
          entityKind: SCHEDULE_KIND,
          entityId: scheduleId,
          actor: SYSTEM,
          payload: {
            changed: ["status"],
            status: "submitted",
            method: "module",
            reference: answer.reference,
          },
        });
      });
    },
    // The factor's module could not take it: the schedule is a draft again,
    // with the reason, and the office is told.
    async giveUp(payload, error) {
      const scheduleId = String(payload.scheduleId);
      const deliveryIds = (payload.deliveryIds as string[] | undefined) ?? [];
      await db.transaction(async (tx) => {
        const [now] = await tx
          .select()
          .from(factoringSchedule)
          .where(eq(factoringSchedule.id, scheduleId))
          .for("update");
        if (!now || now.submittedAt || !now.submitQueuedAt) return;
        const reason = error.slice(0, 500);
        await tx
          .update(factoringSchedule)
          .set({ submitQueuedAt: null, submitQueuedBy: null, submitError: reason, pdf: null })
          .where(eq(factoringSchedule.id, scheduleId));
        if (deliveryIds.length) {
          await tx
            .update(invoiceDelivery)
            .set({ status: "failed", failure: `The factor's module did not take the schedule: ${reason}` })
            .where(and(inArray(invoiceDelivery.id, deliveryIds), eq(invoiceDelivery.status, "queued")));
        }
        writeEvent(tx, {
          type: `${SCHEDULE_KIND}.updated`,
          entityKind: SCHEDULE_KIND,
          entityId: scheduleId,
          actor: SYSTEM,
          payload: { changed: ["status"], status: "draft", submitError: reason },
        });
        const [f] = await tx.select({ name: factor.name }).from(factor).where(eq(factor.id, now.factorId));
        raiseNotification(tx, {
          type: "factoring.submit_failed",
          entity: { kind: SCHEDULE_KIND, id: scheduleId },
          data: { number: now.scheduleNumber, factorName: f?.name ?? "", reason: reason.slice(0, 160) },
          target: { kind: "holders" },
          key: `factoring.submit_failed:${scheduleId}:${now.submitQueuedAt.toISOString()}`,
        });
      });
    },
  };

  const report: JobHandler = {
    kind: REPORT_JOB,
    outside: { inDemo: "skip" },
    // Asked for again each day the company is open.
    heldWhenClosed: true,
    lane: "delivery",
    maxAttempts: 5,
    backoff: { baseMs: 5 * 60_000, capMs: 4 * 3_600_000 },
    async run(payload) {
      const factorId = String(payload.factorId);
      const [f] = await db.select().from(factor).where(eq(factor.id, factorId));
      if (!f || f.archivedAt || !f.module) return;
      const { backend, ctx } = await backendFor(db, deps.modules, f.module);
      if (!backend.report) return;
      // Asked from REPORT_OVERLAP_DAYS before the last pull that went
      // through whole, so a movement reported late with an earlier date is
      // still seen; each is recorded once by its reference.
      const cursorKey = `${REPORT_CURSOR}:${factorId}`;
      const lastPull = await getTenantSetting<string>(db, cursorKey);
      const today = await fleetToday(db, new Date());
      let entries: readonly FactorReportEntry[];
      try {
        entries = await backend.report(
          {
            factor: { id: f.id, name: f.name },
            since: lastPull ? addDays(lastPull, -REPORT_OVERLAP_DAYS) : null,
          },
          ctx as NonNullable<typeof ctx>,
        );
      } catch (err) {
        throw asJobError(err);
      }
      for (const e of entries) await db.transaction((tx) => recordReported(tx, factorId, e));
      await setTenantSetting(db, cursorKey, today);
    },
  };

  return [submit, report];
}

const REPORTED_KINDS = new Set([
  "reserve_release",
  "chargeback",
  "chargeback_fee",
  "repurchase",
  "other_fee",
]);

// One reported movement, once per reference. Malformed ones are skipped: a
// module's bad line must not stop the rest.
export async function recordReported(tx: Tx, factorId: string, e: FactorReportEntry) {
  const reference = String(e.reference ?? "").slice(0, 200);
  const amount = cents(Number(e.amount));
  if (!reference || !REPORTED_KINDS.has(e.kind) || !(amount > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(e.on)) return;
  const [inv] = e.invoiceNumber
    ? await tx
        .select({ id: invoice.id })
        .from(invoice)
        .where(sql`lower(${invoice.invoiceNumber}) = lower(${e.invoiceNumber})`)
    : [];
  const locked = inv ? await lockInvoices(tx, [inv.id]) : undefined;
  const entry = inv ? locked?.get(inv.id) : undefined;
  const missing = e.invoiceNumber && !inv ? `Invoice ${e.invoiceNumber} is not on file. ` : "";
  const [row] = await tx
    .insert(factorEntry)
    .values({
      factorId,
      kind: e.kind,
      amount: (amount / 100).toFixed(2),
      entryOn: e.on,
      invoiceId: inv?.id ?? null,
      externalRef: reference,
      note: `${missing}${e.note ?? ""}`.slice(0, 1000) || null,
      createdBy: null,
    })
    .onConflictDoNothing()
    .returning();
  if (!row) return;
  const bought = entry ? await liveEntryOf(tx, entry.row.id) : undefined;
  if (
    entry &&
    (e.kind === "chargeback" || e.kind === "repurchase") &&
    entry.row.factorId === factorId &&
    bought?.factorId === factorId &&
    bought.fundedOn
  ) {
    await tx.update(invoice).set({ factorId: null }).where(eq(invoice.id, entry.row.id));
    await invoiceUpdated(tx, SYSTEM, entry.was, ["factorId"]);
    await renderInvoice(tx, null, entry.row.id);
  }
  writeEvent(tx, {
    type: `${ENTRY_KIND}.created`,
    entityKind: ENTRY_KIND,
    entityId: row.id,
    actor: SYSTEM,
    payload: { factorId, kind: row.kind, amount: Number(row.amount), invoiceId: row.invoiceId, reference },
  });
}
