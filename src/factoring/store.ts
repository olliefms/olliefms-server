import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  type CustomerFactoringMode,
  customer,
  customerFactoring,
  document,
  type FactorEntryKind,
  type FactorSends,
  factor,
  factorEntry,
  factoringSchedule,
  factoringScheduleInvoice,
  factorNotice,
  invoice,
} from "../db/schema/index.js";
import { getBrand, logoBytes } from "../email/brand.js";
import { renderEmail } from "../email/render.js";
import { queueEmail } from "../email/store.js";
import { writeEvent } from "../events/journal.js";
import { holdFeature } from "../features/store.js";
import { notFound, Problem } from "../http/problems.js";
import { renderInvoice, type SendContext, sendInvoice } from "../invoices/delivery.js";
import { findInvoice, type InvoiceRecord, invoiceUpdated } from "../invoices/store.js";
import { enqueue } from "../jobs/queue.js";
import { cents } from "../loads/store.js";
import { money, PdfWriter } from "../pdf/document.js";
import { lockInvoices } from "../receivables/store.js";

// Every write to factoring (decisions FC1 to FC8, docs/STATE_MACHINES.md
// section 43). A factor is a record with expected terms; a customer is
// factored, no_buy or direct; an invoice is assigned to a factor (printing its
// remit-to); schedules offer invoices to a factor, are submitted (by email or
// a portal upload recorded by hand) and funded; every money movement with a
// factor is a ledger entry, never edited, reversed by an entry naming it.
//
// Lock order: an invoice's loads, then invoices (both in id order, as every
// invoice write), then the schedule, then the factor.

export const FACTOR_KIND = "factor" as const;
export const CUSTOMER_FACTORING_KIND = "customer_factoring" as const;
export const SCHEDULE_KIND = "factoring_schedule" as const;
export const ENTRY_KIND = "factor_entry" as const;
export const SUBMIT_JOB = "factoring.submit";
export const REPORT_JOB = "factoring.report";
export const SUBMIT_ATTEMPTS = 8;

export type FactorRow = typeof factor.$inferSelect;
export type ScheduleRow = typeof factoringSchedule.$inferSelect;
export type EntryRow = typeof factorEntry.$inferSelect;
export type NoticeRow = typeof factorNotice.$inferSelect;

const asMoney = (c: number) => (c / 100).toFixed(2);
const conflict = (slug: string, detail: string, extra?: Record<string, unknown>) =>
  new Problem(409, slug, "Conflict", detail, extra);
const badInput = (detail: string) => new Problem(400, "validation", "Bad Request", detail);

const event = (
  tx: Tx,
  actor: SignedIn,
  kind: string,
  type: string,
  id: string,
  payload: Record<string, unknown>,
) => writeEvent(tx, { type: `${kind}.${type}`, entityKind: kind, entityId: id, actor, payload });

// ---- factors ----

export type FactorInput = {
  name: string;
  remitTo: {
    name?: string | null | undefined;
    line1: string;
    line2?: string | null | undefined;
    city: string;
    state: string;
    postalCode?: string | null | undefined;
    country: string;
  };
  email?: string | null | undefined;
  phone?: string | null | undefined;
  portalUrl?: string | null | undefined;
  // Checked by the route: a loaded module with a factoring backend.
  module?: string | null | undefined;
  sends?: FactorSends | undefined;
  advanceRate: number;
  feePercent: number;
  reservePercent: number;
  recourseDays?: number | null | undefined;
  isDefault?: boolean | undefined;
  notes?: string | null | undefined;
};

const pct = (n: number) => n.toFixed(2);

function factorValues(
  i: { [K in keyof FactorInput]?: FactorInput[K] | undefined },
): Partial<typeof factor.$inferInsert> {
  const v: Partial<typeof factor.$inferInsert> = {};
  if (i.name !== undefined) v.name = i.name;
  if (i.remitTo !== undefined) {
    v.remitName = i.remitTo.name ?? null;
    v.remitLine1 = i.remitTo.line1;
    v.remitLine2 = i.remitTo.line2 ?? null;
    v.remitCity = i.remitTo.city;
    v.remitState = i.remitTo.state;
    v.remitPostalCode = i.remitTo.postalCode ?? null;
    v.remitCountry = i.remitTo.country;
  }
  if (i.email !== undefined) v.email = i.email;
  if (i.phone !== undefined) v.phone = i.phone;
  if (i.portalUrl !== undefined) v.portalUrl = i.portalUrl;
  if (i.module !== undefined) v.module = i.module;
  if (i.sends !== undefined) v.sends = i.sends;
  if (i.advanceRate !== undefined) v.advanceRate = pct(i.advanceRate);
  if (i.feePercent !== undefined) v.feePercent = pct(i.feePercent);
  if (i.reservePercent !== undefined) v.reservePercent = pct(i.reservePercent);
  if (i.recourseDays !== undefined) v.recourseDays = i.recourseDays;
  if (i.isDefault !== undefined) v.isDefault = i.isDefault;
  if (i.notes !== undefined) v.notes = i.notes;
  return v;
}

const nameTaken = (err: unknown) =>
  (err as { code?: string; constraint?: string })?.code === "23505" &&
  (err as { constraint?: string }).constraint === "factor_name_active";

async function guardName<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (err) {
    const cause = (err as { cause?: unknown }).cause ?? err;
    if (nameTaken(cause) || nameTaken(err)) {
      throw conflict("name-taken", "Another active factor has this name");
    }
    throw err;
  }
}

// One default at a time: taking it moves it.
async function clearDefault(tx: Tx, except: string | null) {
  await tx
    .update(factor)
    .set({ isDefault: false })
    .where(and(eq(factor.isDefault, true), except ? ne(factor.id, except) : undefined));
}

export async function createFactor(tx: Tx, actor: SignedIn, input: FactorInput): Promise<FactorRow> {
  if (input.isDefault) await clearDefault(tx, null);
  const [row] = await guardName(
    tx
      .insert(factor)
      .values({ ...(factorValues(input) as typeof factor.$inferInsert), createdBy: actor.principalId })
      .returning(),
  );
  if (!row) throw new Error("factor insert returned nothing");
  event(tx, actor, FACTOR_KIND, "created", row.id, { name: row.name, isDefault: row.isDefault });
  return row;
}

export async function updateFactor(
  tx: Tx,
  actor: SignedIn,
  id: string,
  patch: { [K in keyof FactorInput]?: FactorInput[K] | undefined },
): Promise<FactorRow | undefined> {
  // Taking the default locks the factor and the current default in id order,
  // so two factors taking it at once wait for each other instead of deadlocking.
  if (patch.isDefault) {
    await tx
      .select({ id: factor.id })
      .from(factor)
      .where(or(eq(factor.id, id), eq(factor.isDefault, true)))
      .orderBy(asc(factor.id))
      .for("update");
  }
  const [before] = await tx.select().from(factor).where(eq(factor.id, id)).for("update");
  if (!before) return undefined;
  if (before.archivedAt !== null) throw conflict("factor-archived", "The factor is archived");
  if (patch.isDefault) await clearDefault(tx, id);
  const values = factorValues(patch);
  if (!Object.keys(values).length) return before;
  const [row] = await guardName(tx.update(factor).set(values).where(eq(factor.id, id)).returning());
  if (!row) throw new Error("factor update returned nothing");
  event(tx, actor, FACTOR_KIND, "updated", id, { changed: Object.keys(patch) });
  return row;
}

// Archived: it takes no new invoices or schedules; its ledger stays.
export async function archiveFactor(tx: Tx, actor: SignedIn, id: string): Promise<FactorRow | undefined> {
  const [before] = await tx.select().from(factor).where(eq(factor.id, id)).for("update");
  if (!before) return undefined;
  if (before.archivedAt !== null) return before;
  // A schedule not yet funded that still offers invoices (an emptied draft,
  // or a submitted one the factor rejected whole, doesn't count).
  const [open] = await tx
    .select({ number: factoringSchedule.scheduleNumber })
    .from(factoringSchedule)
    .innerJoin(factoringScheduleInvoice, eq(factoringScheduleInvoice.scheduleId, factoringSchedule.id))
    .where(
      and(
        eq(factoringSchedule.factorId, id),
        ne(factoringSchedule.status, "funded"),
        isNull(factoringScheduleInvoice.rejectedAt),
      ),
    )
    .limit(1);
  if (open) {
    throw conflict(
      "factor-in-use",
      `Schedule ${open.number} still offers invoices to the factor: fund it, take them off, or record the rejections first`,
    );
  }
  // Customers factored with it (by name, or as the default) would quietly stop
  // being assigned while their debtors hold its notice.
  const [named] = await tx
    .select({ name: customer.name })
    .from(customerFactoring)
    .innerJoin(customer, eq(customer.id, customerFactoring.customerId))
    .where(
      and(
        eq(customerFactoring.mode, "factored"),
        before.isDefault
          ? or(eq(customerFactoring.factorId, id), isNull(customerFactoring.factorId))
          : eq(customerFactoring.factorId, id),
      ),
    )
    .limit(1);
  if (named) {
    throw conflict(
      "factor-in-use",
      `Customer ${named.name} is factored with it: set the customer's factoring to another factor or direct first`,
    );
  }
  const [row] = await tx
    .update(factor)
    .set({ archivedAt: new Date(), isDefault: false })
    .where(eq(factor.id, id))
    .returning();
  event(tx, actor, FACTOR_KIND, "updated", id, { changed: ["archived"] });
  return row;
}

export const findFactor = async (db: Pick<Tx, "select">, id: string) =>
  (await db.select().from(factor).where(eq(factor.id, id)))[0];

export const listFactors = (db: Pick<Tx, "select">, archived: boolean) =>
  db
    .select()
    .from(factor)
    .where(archived ? undefined : isNull(factor.archivedAt))
    .orderBy(asc(factor.name));

async function liveFactor(tx: Pick<Tx, "select">, id: string): Promise<FactorRow> {
  const f = await findFactor(tx, id);
  if (!f) throw badInput("factorId: no such factor");
  if (f.archivedAt !== null) throw conflict("factor-archived", `Factor ${f.name} is archived`);
  return f;
}

// ---- customers and notices of assignment ----

export async function customerFactoringOf(db: Pick<Tx, "select">, customerId: string) {
  const [setting] = await db
    .select()
    .from(customerFactoring)
    .where(eq(customerFactoring.customerId, customerId));
  const notices = await db
    .select({ n: factorNotice, factorName: factor.name })
    .from(factorNotice)
    .innerJoin(factor, eq(factor.id, factorNotice.factorId))
    .where(eq(factorNotice.customerId, customerId))
    .orderBy(asc(factor.name));
  return {
    customerId,
    mode: (setting?.mode ?? "direct") as CustomerFactoringMode,
    factorId: setting?.factorId ?? null,
    notices: notices.map((r) => ({ ...r.n, factorName: r.factorName })),
  };
}

export async function setCustomerFactoring(
  tx: Tx,
  actor: SignedIn,
  customerId: string,
  input: { mode: CustomerFactoringMode; factorId?: string | null | undefined },
) {
  if (input.mode === "factored") await holdFeature(tx, "factoring");
  const [c] = await tx
    .select({ id: customer.id })
    .from(customer)
    .where(eq(customer.id, customerId))
    .for("update");
  if (!c) return undefined;
  if (input.mode !== "factored" && input.factorId) throw badInput("factorId is for mode factored only");
  if (input.factorId) await liveFactor(tx, input.factorId);
  const values = { mode: input.mode, factorId: input.factorId ?? null, updatedBy: actor.principalId };
  await tx
    .insert(customerFactoring)
    .values({ customerId, ...values })
    .onConflictDoUpdate({ target: customerFactoring.customerId, set: values });
  event(tx, actor, CUSTOMER_FACTORING_KIND, "updated", customerId, {
    mode: input.mode,
    factorId: input.factorId ?? null,
  });
  return customerFactoringOf(tx, customerId);
}

export type NoticeInput = {
  sentOn?: string | null | undefined;
  acknowledgedOn?: string | null | undefined;
  documentId?: string | null | undefined;
  releasedOn?: string | null | undefined;
  releaseDocumentId?: string | null | undefined;
};

// Record a notice of assignment's progress: only the fields given change.
export async function setNotice(
  tx: Tx,
  actor: SignedIn,
  customerId: string,
  factorId: string,
  input: NoticeInput,
) {
  const [c] = await tx.select({ id: customer.id }).from(customer).where(eq(customer.id, customerId));
  if (!c) return undefined;
  if (!(await findFactor(tx, factorId))) throw badInput("factorId: no such factor");
  for (const [field, type] of [
    ["documentId", "notice_of_assignment"],
    ["releaseDocumentId", "letter_of_release"],
  ] as const) {
    const docId = input[field];
    if (!docId) continue;
    const [d] = await tx.select({ type: document.type }).from(document).where(eq(document.id, docId));
    if (!d) throw badInput(`${field}: no such document`);
    if (d.type !== type) throw badInput(`${field}: the document is a ${d.type}, not a ${type}`);
  }
  const [before] = await tx
    .select()
    .from(factorNotice)
    .where(and(eq(factorNotice.customerId, customerId), eq(factorNotice.factorId, factorId)))
    .for("update");
  const next = {
    sentOn: input.sentOn !== undefined ? input.sentOn : (before?.sentOn ?? null),
    acknowledgedOn:
      input.acknowledgedOn !== undefined ? input.acknowledgedOn : (before?.acknowledgedOn ?? null),
    documentId: input.documentId !== undefined ? input.documentId : (before?.documentId ?? null),
    releasedOn: input.releasedOn !== undefined ? input.releasedOn : (before?.releasedOn ?? null),
    releaseDocumentId:
      input.releaseDocumentId !== undefined ? input.releaseDocumentId : (before?.releaseDocumentId ?? null),
  };
  if (next.acknowledgedOn && (!next.sentOn || next.acknowledgedOn < next.sentOn)) {
    throw badInput("acknowledgedOn needs sentOn on or before it");
  }
  await tx
    .insert(factorNotice)
    .values({ customerId, factorId, ...next, updatedBy: actor.principalId })
    .onConflictDoUpdate({
      target: [factorNotice.customerId, factorNotice.factorId],
      set: { ...next, updatedBy: actor.principalId },
    });
  event(tx, actor, CUSTOMER_FACTORING_KIND, "updated", customerId, { notice: { factorId, ...next } });
  return customerFactoringOf(tx, customerId);
}

// ---- an invoice's assignment ----

// Where a schedule entry stands for this invoice: the live one, if any.
export async function liveEntryOf(db: Pick<Tx, "select">, invoiceId: string) {
  const [row] = await db
    .select({
      scheduleId: factoringScheduleInvoice.scheduleId,
      amount: factoringScheduleInvoice.amount,
      status: factoringSchedule.status,
      number: factoringSchedule.scheduleNumber,
      factorId: factoringSchedule.factorId,
      fundedOn: factoringSchedule.fundedOn,
    })
    .from(factoringScheduleInvoice)
    .innerJoin(factoringSchedule, eq(factoringSchedule.id, factoringScheduleInvoice.scheduleId))
    .where(
      and(eq(factoringScheduleInvoice.invoiceId, invoiceId), isNull(factoringScheduleInvoice.rejectedAt)),
    );
  return row;
}

export const addDays = (day: string, days: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

// An invoice's factoring: its factor, that factor's notice with its customer,
// its schedule, and (funded, on recourse) the day it can be charged back.
export async function invoiceFactoring(db: Pick<Tx, "select">, inv: InvoiceRecord) {
  const f = inv.factorId ? await findFactor(db, inv.factorId) : undefined;
  const [notice] = f
    ? await db
        .select()
        .from(factorNotice)
        .where(and(eq(factorNotice.customerId, inv.customerId), eq(factorNotice.factorId, f.id)))
    : [];
  const entry = await liveEntryOf(db, inv.id);
  const recourseOn =
    f && entry?.fundedOn && f.recourseDays !== null && entry.factorId === f.id
      ? addDays(entry.fundedOn, f.recourseDays)
      : null;
  return {
    invoiceId: inv.id,
    factor: f ? { id: f.id, name: f.name, sends: f.sends } : null,
    notice: notice
      ? {
          sentOn: notice.sentOn,
          acknowledgedOn: notice.acknowledgedOn,
          releasedOn: notice.releasedOn,
          documentId: notice.documentId,
        }
      : null,
    // FC2: issued all the same, but the debtor may pay the wrong party.
    noticeAcknowledged: !!notice?.acknowledgedOn && !notice.releasedOn,
    schedule: entry
      ? { id: entry.scheduleId, number: entry.number, status: entry.status, amount: Number(entry.amount) }
      : null,
    fundedOn: entry?.fundedOn ?? null,
    recourseOn,
  };
}

// Assign an invoice to a factor, or take it back (null), until it is on a
// submitted schedule. Its PDF is rendered again by the route.
export async function setInvoiceFactor(
  tx: Tx,
  actor: SignedIn,
  invoiceId: string,
  factorId: string | null,
): Promise<InvoiceRecord | undefined> {
  if (factorId) await holdFeature(tx, "factoring");
  const locked = await lockInvoices(tx, [invoiceId]);
  const entry = locked.get(invoiceId);
  if (!entry) return undefined;
  if (entry.row.voidedAt !== null) throw conflict("invoice-void", "The invoice is void");
  if (entry.row.factorId === factorId) return findInvoice(tx, invoiceId);
  if (factorId) await liveFactor(tx, factorId);
  const onSchedule = await liveEntryOf(tx, invoiceId);
  // A bought invoice charged back by mistake goes back to the factor that
  // bought it; nothing else moves an invoice on a schedule.
  const backToBuyer = !!onSchedule?.fundedOn && onSchedule.factorId === factorId;
  if (onSchedule && !backToBuyer) {
    throw conflict(
      "invoice-on-schedule",
      `The invoice is on schedule ${onSchedule.number} (${onSchedule.status}); take it off or have the factor reject it first`,
    );
  }
  await tx.update(invoice).set({ factorId }).where(eq(invoice.id, invoiceId));
  return invoiceUpdated(tx, actor, entry.was, ["factorId"]);
}

// ---- schedules ----

export type ScheduleRecord = ScheduleRow & {
  factorName: string;
  invoices: Array<{
    invoiceId: string;
    invoiceNumber: string;
    customerId: string;
    customerName: string;
    amount: number;
    rejected: { at: Date; by: string; reason: string } | null;
  }>;
  total: number;
};

export async function findSchedule(db: Pick<Tx, "select">, id: string): Promise<ScheduleRecord | undefined> {
  const [row] = await db
    .select({ s: factoringSchedule, factorName: factor.name })
    .from(factoringSchedule)
    .innerJoin(factor, eq(factor.id, factoringSchedule.factorId))
    .where(eq(factoringSchedule.id, id));
  if (!row) return undefined;
  return withInvoices(db, row.s, row.factorName);
}

async function withInvoices(
  db: Pick<Tx, "select">,
  s: ScheduleRow,
  factorName: string,
): Promise<ScheduleRecord> {
  const items = await db
    .select({
      e: factoringScheduleInvoice,
      invoiceNumber: invoice.invoiceNumber,
      customerId: invoice.customerId,
      customerName: customer.name,
    })
    .from(factoringScheduleInvoice)
    .innerJoin(invoice, eq(invoice.id, factoringScheduleInvoice.invoiceId))
    .innerJoin(customer, eq(customer.id, invoice.customerId))
    .where(eq(factoringScheduleInvoice.scheduleId, s.id))
    .orderBy(asc(invoice.invoiceNumber));
  const invoices = items.map((i) => ({
    invoiceId: i.e.invoiceId,
    invoiceNumber: i.invoiceNumber,
    customerId: i.customerId,
    customerName: i.customerName,
    amount: Number(i.e.amount),
    rejected:
      i.e.rejectedAt && i.e.rejectedBy && i.e.rejectReason
        ? { at: i.e.rejectedAt, by: i.e.rejectedBy, reason: i.e.rejectReason }
        : null,
  }));
  return {
    ...s,
    factorName,
    invoices,
    total: invoices.filter((i) => !i.rejected).reduce((sum, i) => sum + Math.round(i.amount * 100), 0) / 100,
  };
}

export async function listSchedules(
  db: Pick<Tx, "select">,
  q: { factorId?: string | undefined; status?: string | undefined },
): Promise<ScheduleRecord[]> {
  const rows = await db
    .select({ s: factoringSchedule, factorName: factor.name })
    .from(factoringSchedule)
    .innerJoin(factor, eq(factor.id, factoringSchedule.factorId))
    .where(
      and(
        q.factorId ? eq(factoringSchedule.factorId, q.factorId) : undefined,
        q.status ? sql`${factoringSchedule.status} = ${q.status}` : undefined,
      ),
    )
    .orderBy(desc(factoringSchedule.createdAt))
    .limit(200);
  const out: ScheduleRecord[] = [];
  for (const r of rows) out.push(await withInvoices(db, r.s, r.factorName));
  return out;
}

async function lockSchedule(tx: Tx, id: string) {
  const [row] = await tx.select().from(factoringSchedule).where(eq(factoringSchedule.id, id)).for("update");
  return row;
}

const scheduleEvent = (tx: Tx, actor: SignedIn, type: "created" | "updated", s: ScheduleRecord, extra = {}) =>
  event(tx, actor, SCHEDULE_KIND, type, s.id, {
    factorId: s.factorId,
    number: s.scheduleNumber,
    status: s.status,
    invoiceIds: s.invoices.filter((i) => !i.rejected).map((i) => i.invoiceId),
    total: s.total,
    ...extra,
  });

export async function createSchedule(
  tx: Tx,
  actor: SignedIn,
  input: { factorId: string; invoiceIds?: string[] | undefined; notes?: string | null | undefined },
): Promise<ScheduleRecord> {
  // The invoices first (lock order), then the factor for the number.
  const locked = await lockInvoices(tx, input.invoiceIds ?? []);
  const [f] = await tx.select().from(factor).where(eq(factor.id, input.factorId)).for("update");
  if (!f) throw badInput("factorId: no such factor");
  if (f.archivedAt !== null) throw conflict("factor-archived", `Factor ${f.name} is archived`);
  const [last] = await tx
    .select({ n: sql<number>`coalesce(max(${factoringSchedule.scheduleNumber}), 0)::int` })
    .from(factoringSchedule)
    .where(eq(factoringSchedule.factorId, f.id));
  const [row] = await tx
    .insert(factoringSchedule)
    .values({
      factorId: f.id,
      scheduleNumber: (last?.n ?? 0) + 1,
      notes: input.notes ?? null,
      createdBy: actor.principalId,
    })
    .returning();
  if (!row) throw new Error("schedule insert returned nothing");
  await putOn(tx, row, f, locked, input.invoiceIds ?? []);
  const record = await mustSchedule(tx, row.id);
  scheduleEvent(tx, actor, "created", record);
  return record;
}

async function putOn(
  tx: Tx,
  s: ScheduleRow,
  f: FactorRow,
  locked: Awaited<ReturnType<typeof lockInvoices>>,
  ids: string[],
) {
  for (const id of [...new Set(ids)]) {
    const entry = locked.get(id);
    if (!entry) throw notFound(`Invoice ${id} not found`);
    const inv = entry.row;
    if (inv.voidedAt !== null) throw conflict("invoice-void", `Invoice ${inv.invoiceNumber} is void`);
    if (inv.factorId !== f.id) {
      throw conflict(
        "invoice-not-factored",
        `Invoice ${inv.invoiceNumber} is not assigned to ${f.name}; assign it first (PUT /v1/invoices/{id}/factoring)`,
      );
    }
    if (cents(inv.balance) <= 0) throw conflict("invoice-paid", `Invoice ${inv.invoiceNumber} owes nothing`);
    const on = await liveEntryOf(tx, id);
    if (on) {
      if (on.scheduleId === s.id) continue;
      throw conflict(
        "invoice-on-schedule",
        `Invoice ${inv.invoiceNumber} is already on schedule ${on.number}`,
      );
    }
    // An invoice rejected from this schedule before is put back.
    await tx
      .insert(factoringScheduleInvoice)
      .values({ scheduleId: s.id, invoiceId: id, amount: inv.balance })
      .onConflictDoUpdate({
        target: [factoringScheduleInvoice.scheduleId, factoringScheduleInvoice.invoiceId],
        set: { amount: inv.balance, rejectedAt: null, rejectedBy: null, rejectReason: null },
      });
  }
}

async function mustSchedule(tx: Pick<Tx, "select">, id: string) {
  const s = await findSchedule(tx, id);
  if (!s) throw new Error("schedule: the row is gone");
  return s;
}

const draftOnly = (s: ScheduleRow) => {
  if (s.status !== "draft") throw conflict("schedule-state", `The schedule is ${s.status}`);
};

export async function addToSchedule(tx: Tx, actor: SignedIn, id: string, invoiceIds: string[]) {
  const locked = await lockInvoices(tx, invoiceIds);
  const s = await lockSchedule(tx, id);
  if (!s) return undefined;
  draftOnly(s);
  const f = await liveFactor(tx, s.factorId);
  await putOn(tx, s, f, locked, invoiceIds);
  const record = await mustSchedule(tx, id);
  scheduleEvent(tx, actor, "updated", record, { changed: ["invoices"] });
  return record;
}

export async function removeFromSchedule(tx: Tx, actor: SignedIn, id: string, invoiceId: string) {
  const locked = await lockInvoices(tx, [invoiceId]);
  const s = await lockSchedule(tx, id);
  if (!s || !locked.size) return undefined;
  draftOnly(s);
  await tx
    .delete(factoringScheduleInvoice)
    .where(
      and(eq(factoringScheduleInvoice.scheduleId, id), eq(factoringScheduleInvoice.invoiceId, invoiceId)),
    );
  const record = await mustSchedule(tx, id);
  scheduleEvent(tx, actor, "updated", record, { changed: ["invoices"] });
  return record;
}

async function schedulePdf(db: Pick<Tx, "select">, s: ScheduleRecord, f: FactorRow): Promise<Buffer> {
  const brand = await getBrand(db);
  const logo = await logoBytes(db);
  const w = await PdfWriter.open(
    `Schedule of accounts ${s.scheduleNumber} - ${f.name}`,
    `${brand.name} schedule of accounts ${s.scheduleNumber} for ${f.name}`,
    new Date(),
  );
  await w.header(
    { name: brand.name, logo: logo ? { bytes: logo.bytes, mediaType: logo.mediaType } : null },
    "SCHEDULE OF ACCOUNTS",
    [
      ["Schedule", String(s.scheduleNumber)],
      ["Factor", f.name],
      ["Invoices", String(s.invoices.filter((i) => !i.rejected).length)],
      ["Total", money(s.total)],
    ],
  );
  w.table(
    [
      { label: "Invoice", width: 120 },
      { label: "Debtor", width: 296 },
      { label: "Amount", width: 100, align: "right" },
    ],
    s.invoices.filter((i) => !i.rejected).map((i) => [i.invoiceNumber, i.customerName, money(i.amount)]),
  );
  w.totals([["Total", money(s.total)]]);
  w.paragraph(
    `${brand.name} assigns and sells the accounts listed above to ${f.name} under the factoring agreement between them.`,
  );
  return Buffer.from(await w.bytes());
}

// Submit: by email (the schedule PDF, then each invoice with its required
// documents, to the factor), or record a portal upload done by hand. Each
// invoice's sending is recorded with method factoring.
export async function submitSchedule(
  tx: Tx,
  actor: SignedIn,
  id: string,
  input: {
    method: "email" | "portal" | "module";
    to?: string[] | undefined;
    reference?: string | null | undefined;
    note?: string | null | undefined;
  },
  ctx: SendContext,
): Promise<ScheduleRecord | undefined> {
  const s0 = await findSchedule(tx, id);
  if (!s0) return undefined;
  const ids = s0.invoices.filter((i) => !i.rejected).map((i) => i.invoiceId);
  const locked = await lockInvoices(tx, ids);
  const s = await lockSchedule(tx, id);
  if (!s) return undefined;
  draftOnly(s);
  const record = await mustSchedule(tx, id);
  const live = record.invoices.filter((i) => !i.rejected);
  if (!live.length) throw conflict("schedule-empty", "The schedule has no invoices");
  if (live.some((i) => !locked.has(i.invoiceId))) {
    throw conflict("schedule-state", "The schedule changed while it was being submitted; try again");
  }
  // What was true when each went on may not be now: each is still the
  // factor's, live and owing, and is offered at what it owes today.
  for (const i of live) {
    const inv = locked.get(i.invoiceId)?.row;
    if (!inv) continue;
    if (inv.voidedAt !== null)
      throw conflict("invoice-void", `Invoice ${inv.invoiceNumber} is void; take it off`);
    if (inv.factorId !== s.factorId) {
      throw conflict(
        "invoice-not-factored",
        `Invoice ${inv.invoiceNumber} is no longer assigned to the factor; take it off`,
      );
    }
    if (cents(inv.balance) <= 0)
      throw conflict("invoice-paid", `Invoice ${inv.invoiceNumber} owes nothing; take it off`);
    if (cents(inv.balance) !== Math.round(i.amount * 100)) {
      await tx
        .update(factoringScheduleInvoice)
        .set({ amount: inv.balance })
        .where(
          and(
            eq(factoringScheduleInvoice.scheduleId, id),
            eq(factoringScheduleInvoice.invoiceId, i.invoiceId),
          ),
        );
    }
  }
  const f = await liveFactor(tx, s.factorId);
  const to = input.method === "email" ? (input.to?.length ? input.to : f.email ? [f.email] : []) : [];
  if (input.method === "email" && !to.length) {
    throw conflict("no-recipients", `${f.name} has no email address: give to, or submit by portal`);
  }
  if (input.method === "email" && !ctx.emailOn) {
    throw conflict("email-off", "This tenant cannot send email: no SMTP server is set");
  }
  if (input.method === "module" && !f.module) {
    throw conflict(
      "factor-no-module",
      `${f.name} is not connected through a module: submit by email or portal`,
    );
  }
  const current = await mustSchedule(tx, id);
  const pdf = await schedulePdf(tx, current, f);
  const deliveryIds: string[] = [];
  for (const i of live) {
    const d = await sendInvoice(
      tx,
      actor,
      i.invoiceId,
      {
        factoringVia: input.method,
        to,
        reference: input.reference ?? null,
        note: input.note ?? `Schedule ${s.scheduleNumber} to ${f.name}`,
      },
      ctx,
    );
    if (d) deliveryIds.push(d.id);
  }
  if (input.method === "module") {
    // The factor's module takes it from here (src/factoring/backend.ts): the
    // schedule is submitting until it accepts.
    await tx
      .update(factoringSchedule)
      .set({ submitQueuedAt: new Date(), submitQueuedBy: actor.principalId, submitError: null, pdf })
      .where(eq(factoringSchedule.id, id));
    await enqueue(tx, {
      kind: SUBMIT_JOB,
      payload: { scheduleId: id, deliveryIds },
      dedupeKey: `${SUBMIT_JOB}:${id}`,
      maxAttempts: SUBMIT_ATTEMPTS,
    });
    const queued = await mustSchedule(tx, id);
    scheduleEvent(tx, actor, "updated", queued, { changed: ["status"], method: input.method });
    return queued;
  }
  await tx
    .update(factoringSchedule)
    .set({
      submittedAt: new Date(),
      submittedBy: actor.principalId,
      submitMethod: input.method,
      submitReference: input.reference ?? null,
      pdf,
    })
    .where(eq(factoringSchedule.id, id));
  if (input.method === "email") {
    const brand = await getBrand(tx);
    const r = renderEmail(brand, {
      preheader: `Schedule ${s.scheduleNumber}: ${live.length} invoices, ${money(current.total)}`,
      heading: `Schedule of accounts ${s.scheduleNumber}`,
      paragraphs: [
        `Please find attached schedule of accounts ${s.scheduleNumber}: ${live.length} invoice${live.length === 1 ? "" : "s"} totalling ${money(current.total)}. Each invoice follows in its own message with its documents.`,
        ...(input.note ? [input.note] : []),
      ],
      footer: [`Sent by ${brand.name}.`],
    });
    for (const address of to) {
      await queueEmail(
        tx,
        {
          to: address,
          purpose: "factoring",
          subject: `Schedule ${s.scheduleNumber} - ${brand.name}`,
          text: r.text,
          html: r.html,
          attachments: [
            ...(r.usesLogo ? [{ kind: "brand-logo" as const, cid: "logo" }] : []),
            { kind: "factoring-schedule" as const, scheduleId: id },
          ],
          related: { kind: SCHEDULE_KIND, id },
          createdBy: actor.principalId,
        },
        ctx.messageIdDomain,
      );
    }
  }
  const done = await mustSchedule(tx, id);
  scheduleEvent(tx, actor, "updated", done, { changed: ["status"], method: input.method });
  return done;
}

// The factor declined an invoice on a submitted schedule: it comes off, and
// the invoice is no longer assigned (FC4), so it prints the fleet's remit-to.
export async function rejectFromSchedule(
  tx: Tx,
  actor: SignedIn,
  id: string,
  invoiceId: string,
  reason: string,
  now = new Date(),
) {
  const locked = await lockInvoices(tx, [invoiceId]);
  const s = await lockSchedule(tx, id);
  const entry = locked.get(invoiceId);
  if (!s || !entry) return undefined;
  if (s.status !== "submitted") throw conflict("schedule-state", `The schedule is ${s.status}`);
  const [row] = await tx
    .update(factoringScheduleInvoice)
    .set({ rejectedAt: now, rejectedBy: actor.principalId, rejectReason: reason })
    .where(
      and(
        eq(factoringScheduleInvoice.scheduleId, id),
        eq(factoringScheduleInvoice.invoiceId, invoiceId),
        isNull(factoringScheduleInvoice.rejectedAt),
      ),
    )
    .returning();
  if (!row) return undefined;
  if (entry.row.factorId === s.factorId) {
    await tx.update(invoice).set({ factorId: null }).where(eq(invoice.id, invoiceId));
    await invoiceUpdated(tx, actor, entry.was, ["factorId"]);
    await renderInvoice(tx, actor, invoiceId);
  }
  const record = await mustSchedule(tx, id);
  scheduleEvent(tx, actor, "updated", record, { changed: ["invoices"], rejected: { invoiceId, reason } });
  return record;
}

export type FundingLine = {
  invoiceId: string;
  advance?: number | undefined;
  fee?: number | undefined;
  reserve?: number | undefined;
};

type FundingRow = { invoiceId: string; advance: number; fee: number; reserve: number };

// The ledger keeps an advance before its fee comes off. Factors quote it both
// ways. 90 advanced, 3 fee and 10 held takes the fee out of the 90; 90, 3 and
// 7 already left it out, so the whole fee is added back. Either way advance
// and reserve come to the invoice, which is what the debtor pays the factor,
// and the factor's account clears once the reserve is released.

// Advance, fee and reserve are each rounded, so together they can miss the
// invoice by a cent: it goes to the reserve or, with none held, to the fee.
// The deposit (advance less fee) stays the same.
function fitted(r: FundingRow, amount: number): FundingRow {
  const off = amount - r.advance - r.reserve;
  if (Math.abs(off) !== 1) return r;
  if (r.reserve > 0) return { ...r, reserve: r.reserve + off };
  return r.fee > 0 ? { ...r, advance: r.advance + off, fee: r.fee + off } : r;
}

// The line with its advance read as after the fee, if the three fit in the
// invoice (to the cent of rounding).
const readAfterFee = (r: FundingRow, amount: number): FundingRow | undefined =>
  r.advance + r.fee + r.reserve <= amount + 1
    ? fitted({ ...r, advance: r.advance + r.fee }, amount)
    : undefined;

// The factor bought the schedule: one advance, fee and reserve entry per
// invoice (prefilled from the factor's terms, or as given) and any other
// fees, which must come to the deposit received, to the cent. An advance given
// may be before or after the fee; the deposit tells which.
export async function fundSchedule(
  tx: Tx,
  actor: SignedIn,
  id: string,
  input: {
    fundedOn: string;
    deposit: number;
    lines?: FundingLine[] | undefined;
    otherFees?: number | undefined;
    note?: string | null | undefined;
  },
  now = new Date(),
): Promise<ScheduleRecord | undefined> {
  const s = await lockSchedule(tx, id);
  if (!s) return undefined;
  if (s.status !== "submitted") throw conflict("schedule-state", `The schedule is ${s.status}`);
  const [f] = await tx.select().from(factor).where(eq(factor.id, s.factorId)).for("update");
  if (!f) throw new Error("fund: the factor is gone");
  const record = await mustSchedule(tx, id);
  const live = record.invoices.filter((i) => !i.rejected);
  if (!live.length) throw conflict("schedule-empty", "Every invoice was rejected; nothing was bought");
  const given = new Map((input.lines ?? []).map((l) => [l.invoiceId, l]));
  for (const l of input.lines ?? []) {
    if (!live.some((i) => i.invoiceId === l.invoiceId)) {
      throw badInput(`lines: invoice ${l.invoiceId} is not on the schedule`);
    }
  }
  const of = (amount: number, rate: string) => Math.round((amount * Number(rate)) / 100);
  // How the factor's own terms are meant: over 100 together, the fee comes out
  // of the advance; exactly 100, it is on top. Under 100 (no reserve recorded,
  // say) is taken as on top, but the deposit may show otherwise.
  const terms = Number(f.advanceRate) + Number(f.feePercent) + Number(f.reservePercent) - 100;
  const termsSay = Math.abs(terms) < 1e-6 ? "after" : terms > 0 ? "before" : "either";
  // Each line as first read, and with every advance after or before its fee.
  const first: FundingRow[] = [];
  const after: FundingRow[] = [];
  const before: FundingRow[] = [];
  for (const i of live) {
    const amount = Math.round(i.amount * 100);
    const l = given.get(i.invoiceId);
    const r = {
      invoiceId: i.invoiceId,
      advance: l?.advance !== undefined ? cents(l.advance) : of(amount, f.advanceRate),
      fee: l?.fee !== undefined ? cents(l.fee) : of(amount, f.feePercent),
      reserve: l?.reserve !== undefined ? cents(l.reserve) : of(amount, f.reservePercent),
    };
    const asBefore = fitted(r, amount);
    const asAfter = readAfterFee(r, amount) ?? asBefore;
    const says = l?.advance !== undefined ? "given" : termsSay;
    first.push(says === "given" || says === "before" ? asBefore : asAfter);
    after.push(says === "before" ? asBefore : asAfter);
    before.push(says === "after" ? asAfter : asBefore);
  }
  const other = cents(input.otherFees ?? 0);
  const comesTo = (rows: FundingRow[]) => rows.reduce((sum, r) => sum + r.advance - r.fee, 0) - other;
  const expected = comesTo(first);
  const rows = [first, after, before].find((r) => comesTo(r) === cents(input.deposit));
  if (!rows) {
    throw conflict(
      "funding-mismatch",
      `Advances less fees come to ${asMoney(expected)}, not the ${asMoney(cents(input.deposit))} deposited; give each invoice's advance, fee and reserve as the factor's purchase report shows`,
      {
        expected: expected / 100,
        lines: first.map((r) => ({
          ...r,
          advance: r.advance / 100,
          fee: r.fee / 100,
          reserve: r.reserve / 100,
        })),
      },
    );
  }
  const entry = (kind: FactorEntryKind, amount: number, invoiceId: string | null) =>
    amount > 0
      ? tx.insert(factorEntry).values({
          factorId: f.id,
          kind,
          amount: asMoney(amount),
          entryOn: input.fundedOn,
          invoiceId,
          scheduleId: id,
          note: input.note ?? null,
          createdBy: actor.principalId,
        })
      : Promise.resolve();
  for (const r of rows) {
    await entry("advance", r.advance, r.invoiceId);
    await entry("fee", r.fee, r.invoiceId);
    await entry("reserve_held", r.reserve, r.invoiceId);
  }
  await entry("other_fee", other, null);
  await tx
    .update(factoringSchedule)
    .set({
      fundedOn: input.fundedOn,
      fundedAt: now,
      fundedBy: actor.principalId,
      deposit: asMoney(cents(input.deposit)),
    })
    .where(eq(factoringSchedule.id, id));
  const done = await mustSchedule(tx, id);
  scheduleEvent(tx, actor, "updated", done, { changed: ["status"], deposit: cents(input.deposit) / 100 });
  event(tx, actor, ENTRY_KIND, "created", id, {
    factorId: f.id,
    scheduleId: id,
    entries: rows.map((r) => ({
      invoiceId: r.invoiceId,
      advance: r.advance / 100,
      fee: r.fee / 100,
      reserve: r.reserve / 100,
    })),
    otherFees: other / 100,
  });
  return done;
}

// ---- the ledger ----

export const MANUAL_ENTRY_KINDS = [
  "reserve_release",
  "chargeback",
  "chargeback_fee",
  "repurchase",
  "other_fee",
] as const satisfies readonly FactorEntryKind[];

// A movement the factor reported: a reserve release, a chargeback (with its
// fee), a repurchase, a wire fee. A chargeback or repurchase of an invoice
// ends its assignment (FC7): it is collected directly again.
export async function addEntry(
  tx: Tx,
  actor: SignedIn,
  factorId: string,
  input: {
    kind: (typeof MANUAL_ENTRY_KINDS)[number];
    amount: number;
    entryOn: string;
    invoiceId?: string | null | undefined;
    note?: string | null | undefined;
  },
): Promise<EntryRow | undefined> {
  if (!(cents(input.amount) > 0)) throw badInput("amount is more than zero, to the cent");
  const locked = input.invoiceId ? await lockInvoices(tx, [input.invoiceId]) : undefined;
  const inv = input.invoiceId ? locked?.get(input.invoiceId) : undefined;
  if (input.invoiceId && !inv) throw badInput("invoiceId: no such invoice");
  const [f] = await tx.select().from(factor).where(eq(factor.id, factorId)).for("update");
  if (!f) return undefined;
  if (inv) {
    const [ever] = await tx
      .select({ id: factorEntry.id })
      .from(factorEntry)
      .where(and(eq(factorEntry.factorId, factorId), eq(factorEntry.invoiceId, inv.row.id)))
      .limit(1);
    if (!ever && inv.row.factorId !== factorId) {
      throw conflict(
        "invoice-not-factored",
        `Invoice ${inv.row.invoiceNumber} was never factored by ${f.name}`,
      );
    }
    // Only a bought invoice is charged back or repurchased: one merely
    // offered is rejected from its schedule instead.
    if (input.kind === "chargeback" || input.kind === "repurchase") {
      const on = await liveEntryOf(tx, inv.row.id);
      if (!on || on.factorId !== factorId || !on.fundedOn) {
        throw conflict(
          "invoice-not-funded",
          `Invoice ${inv.row.invoiceNumber} was not bought by ${f.name}: record the factor's rejection on its schedule instead`,
        );
      }
    }
  }
  const [row] = await tx
    .insert(factorEntry)
    .values({
      factorId,
      kind: input.kind,
      amount: asMoney(cents(input.amount)),
      entryOn: input.entryOn,
      invoiceId: input.invoiceId ?? null,
      note: input.note ?? null,
      createdBy: actor.principalId,
    })
    .returning();
  if (!row) throw new Error("entry insert returned nothing");
  if (inv && (input.kind === "chargeback" || input.kind === "repurchase") && inv.row.factorId === factorId) {
    await tx.update(invoice).set({ factorId: null }).where(eq(invoice.id, inv.row.id));
    await invoiceUpdated(tx, actor, inv.was, ["factorId"]);
    await renderInvoice(tx, actor, inv.row.id);
  }
  event(tx, actor, ENTRY_KIND, "created", row.id, {
    factorId,
    kind: row.kind,
    amount: Number(row.amount),
    invoiceId: row.invoiceId,
  });
  return row;
}

// Reverse an entry made by mistake: an entry of the same kind and amount
// naming it, counted the other way. Once only. Reversing a chargeback does
// not assign the invoice again: if the factor holds it after all, assign it
// back with PUT /v1/invoices/{id}/factoring (allowed to the factor that
// bought it).
export async function reverseEntry(
  tx: Tx,
  actor: SignedIn,
  factorId: string,
  entryId: string,
  input: { entryOn: string; note?: string | null | undefined },
): Promise<EntryRow | undefined> {
  const [f] = await tx.select().from(factor).where(eq(factor.id, factorId)).for("update");
  if (!f) return undefined;
  const [e] = await tx
    .select()
    .from(factorEntry)
    .where(and(eq(factorEntry.id, entryId), eq(factorEntry.factorId, factorId)));
  if (!e) return undefined;
  if (e.reversesId) throw conflict("entry-reversal", "A reversal is not reversed; enter the movement again");
  const [done] = await tx.select().from(factorEntry).where(eq(factorEntry.reversesId, entryId));
  if (done) return done;
  const [row] = await tx
    .insert(factorEntry)
    .values({
      factorId,
      kind: e.kind,
      amount: e.amount,
      entryOn: input.entryOn,
      invoiceId: e.invoiceId,
      scheduleId: e.scheduleId,
      reversesId: e.id,
      note: input.note ?? null,
      createdBy: actor.principalId,
    })
    .returning();
  if (!row) throw new Error("entry insert returned nothing");
  event(tx, actor, ENTRY_KIND, "created", row.id, {
    factorId,
    kind: row.kind,
    amount: -Number(row.amount),
    invoiceId: row.invoiceId,
    reversesId: e.id,
  });
  return row;
}

export const listEntries = (db: Pick<Tx, "select">, factorId: string, invoiceId?: string) =>
  db
    .select()
    .from(factorEntry)
    .where(
      and(eq(factorEntry.factorId, factorId), invoiceId ? eq(factorEntry.invoiceId, invoiceId) : undefined),
    )
    .orderBy(asc(factorEntry.entryOn), asc(factorEntry.createdAt), asc(factorEntry.id))
    .limit(5000);

// What a factor holds and costs (FC5): totals by kind (a reversal counts the
// other way), the reserve it still holds, and the cost of factoring as a share
// of what it bought, for the factor and per debtor.
export async function factorSummary(db: Pick<Tx, "execute">, factorId: string, from?: string, to?: string) {
  const range = sql`${from ? sql`and e.entry_on >= ${from}::date` : sql``} ${to ? sql`and e.entry_on <= ${to}::date` : sql``}`;
  const byKind = await db.execute(sql`
    select e.kind, sum(case when e.reverses_id is null then e.amount else -e.amount end)::text as total
    from ${factorEntry} e where e.factor_id = ${factorId} ${range} group by e.kind`);
  const totals: Record<string, number> = {};
  for (const r of byKind.rows as Array<{ kind: string; total: string }>)
    totals[r.kind] = cents(r.total) / 100;
  const t = (k: string) => Math.round((totals[k] ?? 0) * 100);
  const factored = await db.execute(sql`
    select coalesce(sum(si.amount), 0)::text as total
    from ${factoringScheduleInvoice} si join ${factoringSchedule} s on s.id = si.schedule_id
    where s.factor_id = ${factorId} and s.funded_at is not null and si.rejected_at is null
      ${from ? sql`and s.funded_on >= ${from}::date` : sql``} ${to ? sql`and s.funded_on <= ${to}::date` : sql``}`);
  const bought = cents((factored.rows[0] as { total?: string } | undefined)?.total ?? 0);
  const cost = t("fee") + t("chargeback_fee") + t("other_fee");
  const perCustomer = await db.execute(sql`
    select i.customer_id, c.name,
      coalesce(sum(case when e.kind = 'advance' then (case when e.reverses_id is null then e.amount else -e.amount end) end), 0)::text as advanced,
      coalesce(sum(case when e.kind in ('fee', 'chargeback_fee') then (case when e.reverses_id is null then e.amount else -e.amount end) end), 0)::text as fees,
      coalesce(sum(case when e.kind = 'chargeback' then (case when e.reverses_id is null then e.amount else -e.amount end) end), 0)::text as chargebacks,
      coalesce((select sum(si.amount) from ${factoringScheduleInvoice} si join ${factoringSchedule} s on s.id = si.schedule_id
        join ${invoice} i2 on i2.id = si.invoice_id
        where s.factor_id = ${factorId} and s.funded_at is not null and si.rejected_at is null and i2.customer_id = i.customer_id), 0)::text as bought
    from ${factorEntry} e join ${invoice} i on i.id = e.invoice_id join ${customer} c on c.id = i.customer_id
    where e.factor_id = ${factorId} ${range}
    group by i.customer_id, c.name order by c.name`);
  const pctOf = (part: number, whole: number) =>
    whole > 0 ? Math.round((part / whole) * 10000) / 100 : null;
  return {
    factorId,
    from: from ?? null,
    to: to ?? null,
    factored: bought / 100,
    advanced: t("advance") / 100,
    fees: t("fee") / 100,
    chargebacks: t("chargeback") / 100,
    chargebackFees: t("chargeback_fee") / 100,
    otherFees: t("other_fee") / 100,
    repurchased: t("repurchase") / 100,
    reserveHeld: (t("reserve_held") - t("reserve_release")) / 100,
    costPercent: pctOf(cost, bought),
    chargebackPercent: pctOf(t("chargeback"), bought),
    customers: (perCustomer.rows as Array<Record<string, string>>).map((r) => {
      const b = cents(r.bought ?? 0);
      const fees = cents(r.fees ?? 0);
      const cb = cents(r.chargebacks ?? 0);
      return {
        customerId: String(r.customer_id),
        customerName: String(r.name),
        factored: b / 100,
        fees: fees / 100,
        chargebacks: cb / 100,
        costPercent: pctOf(fees, b),
        chargebackPercent: pctOf(cb, b),
      };
    }),
  };
}

// Checked by the route that the invoice ids it is given exist.
export async function invoicesExist(db: Pick<Tx, "select">, ids: string[]) {
  if (!ids.length) return true;
  const rows = await db.select({ id: invoice.id }).from(invoice).where(inArray(invoice.id, ids));
  return rows.length === new Set(ids).size;
}
