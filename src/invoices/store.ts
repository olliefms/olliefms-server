import { and, asc, eq, gt, ilike, inArray, isNull, lt, max, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  customer,
  type InvoiceStatus,
  invoice,
  invoiceDelivery,
  invoiceLine,
  invoiceNumberCounter,
  invoiceRendition,
  load,
  loadRateItem,
} from "../db/schema/index.js";
import { missingDocuments } from "../documents/store.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { fleetToday } from "../fleet/common.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import {
  invoiceNumberTaken,
  invoicePaid,
  invoiceVoid,
  loadCancelled,
  loadInvoiced,
  loadNoRevenue,
  loadNotDelivered,
  loadTonuLines,
  Problem,
} from "../http/problems.js";
import { cents, type LoadRow, loadUpdated, lockedRecord, lockLoad, rateItemsOf } from "../loads/store.js";
import { loadDeliveredAt } from "../trips/coverage.js";

// Every write to invoices. An invoice bills one load: issuing it copies the
// customer's billing details and the load's revenue lines in, so nothing done
// to the customer or the load later changes it, and points the load at it
// (which closes the load). Voiding keeps the invoice as a record and frees the
// load. Each write locks the load row first, then the invoice row, and queues
// one invoice event and, when the load's view changes, one load event.

export const INVOICE_KIND = "invoice" as const;

export type InvoiceRow = typeof invoice.$inferSelect;
export type InvoiceLineRow = typeof invoiceLine.$inferSelect;
export type InvoiceRecord = InvoiceRow & {
  loadNumber: string;
  lines: InvoiceLineRow[];
  // The latest PDF's version (src/invoices/delivery.ts), and when it was
  // last sent or recorded as sent.
  pdfVersion: number | null;
  lastSentAt: Date | null;
};

export type InvoiceInput = {
  loadId: string;
  invoiceNumber?: string | undefined;
  invoicedOn?: string | undefined;
  dueOn?: string | undefined;
  notes?: string | null | undefined;
  // Issue without the customer's required documents, saying why (review D3).
  waiveDocuments?: { reason: string } | undefined;
};

export type InvoicePatch = {
  invoiceNumber?: string | undefined;
  invoicedOn?: string | undefined;
  dueOn?: string | undefined;
  notes?: string | null | undefined;
};

const badInput = (detail: string) => new Problem(400, "validation", "Bad Request", detail);

const invoiceEvent = (
  tx: Tx,
  actor: SignedIn,
  type: "created" | "updated",
  id: string,
  payload: Record<string, unknown>,
) =>
  writeEvent(tx, { type: `${INVOICE_KIND}.${type}`, entityKind: INVOICE_KIND, entityId: id, actor, payload });

async function guardNumber<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (err) {
    const { code, constraint } = pgErrorOf(err);
    if (code === UNIQUE_VIOLATION && constraint === "invoice_number_unique") {
      throw invoiceNumberTaken("Another invoice, voided ones included, has this number");
    }
    throw err;
  }
}

// A YYYY-MM-DD date some days later.
export function addDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// A number for an invoice issued without one: INV-<year>-<n>, n counting up
// from 1 each year (the year where the fleet is), skipping any number taken.
async function nextInvoiceNumber(tx: Tx, today: string): Promise<string> {
  const year = Number(today.slice(0, 4));
  for (;;) {
    const [row] = await tx
      .insert(invoiceNumberCounter)
      .values({ year, last: 1 })
      .onConflictDoUpdate({
        target: [invoiceNumberCounter.tenantId, invoiceNumberCounter.year],
        set: { last: sql`${invoiceNumberCounter.last} + 1` },
      })
      .returning({ last: invoiceNumberCounter.last });
    if (!row) throw new Error("nextInvoiceNumber: no counter row");
    const candidate = `INV-${year}-${String(row.last).padStart(4, "0")}`;
    const [taken] = await tx
      .select({ id: invoice.id })
      .from(invoice)
      .where(eq(sql`lower(${invoice.invoiceNumber})`, candidate.toLowerCase()))
      .limit(1);
    if (!taken) return candidate;
  }
}

// Whether the load has earned what it would bill. An administrative load has
// at any time; a load cancelled as a TONU has, for the TONU fee; any other
// cancelled load never has. A freight load has once every delivery stop is
// departed on a trip that is not cancelled (loadDeliveredAt). This is the one
// place that rule lives.
export async function assertEarned(tx: Tx, row: LoadRow): Promise<void> {
  if (row.cancelledAt !== null && row.cancelReason !== "tonu") {
    throw loadCancelled("A cancelled load is invoiced only when it was cancelled as a TONU");
  }
  if (row.cancelledAt === null && row.kind === "freight" && (await loadDeliveredAt(tx, row.id)) === null) {
    throw loadNotDelivered(
      "A freight load is invoiced once every delivery stop is departed on a trip that is not cancelled",
    );
  }
  const lines = await rateItemsOf(tx, row.id);
  const total = lines.reduce((sum, r) => sum + cents(r.amount), 0);
  if (!lines.length || total <= 0) {
    throw loadNoRevenue("A load is invoiced with revenue: at least one line and a total above zero");
  }
  if (row.cancelledAt !== null) {
    const types = new Set(lines.map((r) => r.type));
    if (!types.has("tonu") || types.has("linehaul") || types.has("fuel_surcharge")) {
      throw loadTonuLines(
        "A TONU invoice bills the TONU fee: replace the booked lines with a tonu line (the booked lines are kept)",
      );
    }
  }
}

const refuseDueBefore = (invoicedOn: string, dueOn: string) => {
  if (dueOn < invoicedOn) throw badInput("dueOn: an invoice is not due before its date");
};

// Issue an invoice for a load: what it bills is the load's revenue lines now,
// to the customer's billing details now. Undefined when there is no such load.
export async function issueInvoice(
  tx: Tx,
  actor: SignedIn,
  input: InvoiceInput,
  now = new Date(),
): Promise<InvoiceRecord | undefined> {
  const row = await lockLoad(tx, input.loadId);
  if (!row) return undefined;
  if (row.invoiceId !== null) throw loadInvoiced("The load is invoiced; void that invoice first");
  await assertEarned(tx, row);
  const loadWas = await lockedRecord(tx, row.id);
  // Share locked: a billing change waits until the invoice has its copy.
  const [billTo] = await tx.select().from(customer).where(eq(customer.id, row.customerId)).for("share");
  if (!billTo) throw new Error("issueInvoice: the load's customer is missing");
  // The customer's required documents (review D3), for freight that moved:
  // a TONU or an administrative load delivered nothing to have paper for.
  const missing =
    row.cancelledAt === null && row.kind === "freight"
      ? await missingDocuments(tx, row.id, billTo.requiredDocuments, billTo.podFromBol)
      : [];
  if (missing.length > 0 && !input.waiveDocuments) {
    throw new Problem(
      409,
      "documents-missing",
      "Conflict",
      `The customer requires ${missing.join(", ")} on the load before it is invoiced; upload and link them, or issue with waiveDocuments and a reason`,
      { missing },
    );
  }
  const waived = missing.length > 0 && input.waiveDocuments ? input.waiveDocuments.reason : null;
  const today = await fleetToday(tx, now);
  const invoicedOn = input.invoicedOn ?? today;
  const terms = billTo.paymentTermsDays;
  const dueOn = input.dueOn ?? addDays(invoicedOn, terms ?? 0);
  refuseDueBefore(invoicedOn, dueOn);
  const lines = await rateItemsOf(tx, row.id);
  const total = lines.reduce((sum, r) => sum + cents(r.amount), 0);
  const invoiceNumber = input.invoiceNumber ?? (await nextInvoiceNumber(tx, today));
  const [created] = await guardNumber(
    tx
      .insert(invoice)
      .values({
        invoiceNumber,
        customerId: billTo.id,
        loadId: row.id,
        invoicedOn,
        dueOn,
        paymentTermsDays: terms,
        billToName: billTo.name,
        billToLine1: billTo.billingLine1,
        billToLine2: billTo.billingLine2,
        billToCity: billTo.billingCity,
        billToState: billTo.billingState,
        billToPostalCode: billTo.billingPostalCode,
        billToCountry: billTo.billingCountry,
        billToEmails: billTo.invoiceEmails,
        billToMcNumber: billTo.mcNumber,
        total: (total / 100).toFixed(2),
        notes: input.notes ?? null,
        documentsWaivedReason: waived,
        createdBy: actor.principalId,
      })
      .returning({ id: invoice.id }),
  );
  if (!created) throw new Error("issueInvoice: insert returned no row");
  await tx.insert(invoiceLine).values(
    lines.map((r) => ({
      invoiceId: created.id,
      position: r.position,
      type: r.type,
      description: r.description,
      amount: r.amount,
    })),
  );
  await tx.update(load).set({ invoiceId: created.id }).where(eq(load.id, row.id));
  invoiceEvent(tx, actor, "created", created.id, {
    invoiceNumber,
    loadId: row.id,
    ...(waived ? { documentsWaived: { reason: waived, missing } } : {}),
  });
  await loadUpdated(tx, actor, loadWas, ["status", "invoice"]);
  return findInvoice(tx, created.id);
}

// The invoice locked for update, after its load: the same order as issuing.
async function lockInvoice(tx: Tx, id: string): Promise<InvoiceRow | undefined> {
  const [peek] = await tx.select({ loadId: invoice.loadId }).from(invoice).where(eq(invoice.id, id));
  if (!peek) return undefined;
  await lockLoad(tx, peek.loadId);
  const [row] = await tx.select().from(invoice).where(eq(invoice.id, id)).for("update");
  return row;
}

// The invoice and its load as read under their locks, before a write.
async function lockedPair(tx: Tx, row: InvoiceRow) {
  const invoiceWas = await findInvoice(tx, row.id);
  if (!invoiceWas) throw new Error("invoice update: the locked invoice is gone");
  return { invoiceWas, loadWas: await lockedRecord(tx, row.loadId) };
}

// The invoice's update event, with old and new values (src/events/changes.ts).
async function invoiceUpdated(tx: Tx, actor: SignedIn, was: InvoiceRecord, changed: string[]) {
  const now = await findInvoice(tx, was.id);
  if (!now) throw new Error("invoice update: the invoice is gone");
  invoiceEvent(tx, actor, "updated", was.id, changePayload(INVOICE_KIND, was, now, changed));
  return now;
}

const PLAIN = ["invoiceNumber", "invoicedOn", "dueOn", "notes"] as const;

// Correct an invoice's number, dates or notes. Only the fields given change:
// a new date does not move the due date. A void invoice takes notes only.
export async function updateInvoice(
  tx: Tx,
  actor: SignedIn,
  id: string,
  patch: InvoicePatch,
): Promise<InvoiceRecord | undefined> {
  const before = await lockInvoice(tx, id);
  if (!before) return undefined;
  const next: Partial<InvoiceRow> = {};
  const changed: string[] = [];
  for (const key of PLAIN) {
    const value = patch[key];
    if (value !== undefined && value !== before[key]) {
      (next as Record<string, unknown>)[key] = value;
      changed.push(key);
    }
  }
  if (!changed.length) return findInvoice(tx, id);
  if (before.voidedAt !== null && changed.some((f) => f !== "notes")) {
    throw invoiceVoid("The invoice is void; only its notes change");
  }
  refuseDueBefore(next.invoicedOn ?? before.invoicedOn, next.dueOn ?? before.dueOn);
  const { invoiceWas, loadWas } = await lockedPair(tx, before);
  await guardNumber(tx.update(invoice).set(next).where(eq(invoice.id, id)));
  const record = await invoiceUpdated(tx, actor, invoiceWas, changed);
  const shown = changed.filter((f) => f !== "notes");
  if (shown.length && before.voidedAt === null) await loadUpdated(tx, actor, loadWas, ["invoice"]);
  return record;
}

// Void the invoice: it stays as a record under its number, and the load is
// open again (or cancelled again, for a TONU). A void invoice is left as it
// is; a paid one is refused.
export async function voidInvoice(
  tx: Tx,
  actor: SignedIn,
  id: string,
  reason: string,
  now = new Date(),
): Promise<InvoiceRecord | undefined> {
  const before = await lockInvoice(tx, id);
  if (!before) return undefined;
  if (before.voidedAt !== null) return findInvoice(tx, id);
  if (before.paidOn !== null) throw invoicePaid("The invoice is paid; take the payment off first");
  const { invoiceWas, loadWas } = await lockedPair(tx, before);
  await tx
    .update(invoice)
    .set({ voidedAt: now, voidedBy: actor.principalId, voidReason: reason })
    .where(eq(invoice.id, id));
  await tx
    .update(load)
    .set({ invoiceId: null })
    .where(and(eq(load.id, before.loadId), eq(load.invoiceId, id)));
  const record = await invoiceUpdated(tx, actor, invoiceWas, ["status"]);
  await loadUpdated(tx, actor, loadWas, ["status", "invoice"]);
  return record;
}

// Record that the invoice was paid in full on a date, or correct that date.
export async function recordPayment(
  tx: Tx,
  actor: SignedIn,
  id: string,
  paidOn: string,
  now = new Date(),
): Promise<InvoiceRecord | undefined> {
  const before = await lockInvoice(tx, id);
  if (!before) return undefined;
  if (before.voidedAt !== null) throw invoiceVoid("The invoice is void");
  if (before.paidOn === paidOn) return findInvoice(tx, id);
  const fresh = before.paidOn === null;
  const { invoiceWas, loadWas } = await lockedPair(tx, before);
  await tx
    .update(invoice)
    .set({ paidOn, ...(fresh ? { paidAt: now, paidBy: actor.principalId } : {}) })
    .where(eq(invoice.id, id));
  const record = await invoiceUpdated(tx, actor, invoiceWas, fresh ? ["status", "payment"] : ["payment"]);
  if (fresh) await loadUpdated(tx, actor, loadWas, ["invoice"]);
  return record;
}

// Take a recorded payment off. An invoice not paid is left as it is.
export async function clearPayment(tx: Tx, actor: SignedIn, id: string): Promise<InvoiceRecord | undefined> {
  const before = await lockInvoice(tx, id);
  if (!before) return undefined;
  if (before.paidOn === null) return findInvoice(tx, id);
  const { invoiceWas, loadWas } = await lockedPair(tx, before);
  await tx.update(invoice).set({ paidOn: null, paidAt: null, paidBy: null }).where(eq(invoice.id, id));
  const record = await invoiceUpdated(tx, actor, invoiceWas, ["status", "payment"]);
  await loadUpdated(tx, actor, loadWas, ["invoice"]);
  return record;
}

// ---- reads ----

async function withLines(
  db: Pick<Tx, "select">,
  rows: Array<{ row: InvoiceRow; loadNumber: string }>,
): Promise<InvoiceRecord[]> {
  if (!rows.length) return [];
  const lines = await db
    .select()
    .from(invoiceLine)
    .where(
      inArray(
        invoiceLine.invoiceId,
        rows.map((r) => r.row.id),
      ),
    )
    .orderBy(asc(invoiceLine.invoiceId), asc(invoiceLine.position));
  const ids = rows.map((r) => r.row.id);
  const versions = await db
    .select({ invoiceId: invoiceRendition.invoiceId, version: max(invoiceRendition.version) })
    .from(invoiceRendition)
    .where(inArray(invoiceRendition.invoiceId, ids))
    .groupBy(invoiceRendition.invoiceId);
  const sent = await db
    .select({ invoiceId: invoiceDelivery.invoiceId, at: max(invoiceDelivery.updatedAt) })
    .from(invoiceDelivery)
    .where(
      and(inArray(invoiceDelivery.invoiceId, ids), inArray(invoiceDelivery.status, ["sent", "recorded"])),
    )
    .groupBy(invoiceDelivery.invoiceId);
  return rows.map(({ row, loadNumber }) => ({
    ...row,
    loadNumber,
    lines: lines.filter((l) => l.invoiceId === row.id),
    pdfVersion: versions.find((v) => v.invoiceId === row.id)?.version ?? null,
    lastSentAt: sent.find((v) => v.invoiceId === row.id)?.at ?? null,
  }));
}

const invoiceColumns = { row: invoice, loadNumber: load.loadNumber };

export async function findInvoice(db: Pick<Tx, "select">, id: string): Promise<InvoiceRecord | undefined> {
  const rows = await db
    .select(invoiceColumns)
    .from(invoice)
    .innerJoin(load, eq(load.id, invoice.loadId))
    .where(eq(invoice.id, id));
  return (await withLines(db, rows))[0];
}

const containing = (text: string) => `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

export async function listInvoices(
  db: Pick<Tx, "select">,
  q: {
    limit: number;
    after?: string | undefined;
    status?: InvoiceStatus | undefined;
    // Issued and due before this date.
    overdueOn?: string | undefined;
    customerId?: string | undefined;
    loadId?: string | undefined;
    q?: string | undefined;
  },
): Promise<InvoiceRecord[]> {
  const rows = await db
    .select(invoiceColumns)
    .from(invoice)
    .innerJoin(load, eq(load.id, invoice.loadId))
    .where(
      and(
        q.status ? eq(invoice.status, q.status) : undefined,
        q.overdueOn ? and(eq(invoice.status, "issued"), lt(invoice.dueOn, q.overdueOn)) : undefined,
        q.customerId ? eq(invoice.customerId, q.customerId) : undefined,
        q.loadId ? eq(invoice.loadId, q.loadId) : undefined,
        q.q ? ilike(invoice.invoiceNumber, containing(q.q)) : undefined,
        q.after ? gt(invoice.id, q.after) : undefined,
      ),
    )
    .orderBy(asc(invoice.id))
    .limit(q.limit + 1);
  return withLines(db, rows);
}

// What each customer owes or has booked, in cents, against its credit limit:
// issued invoices past their due date, issued invoices not yet due, and the
// revenue of open loads not yet invoiced. Shown, never enforced.
export type Exposure = { overdue: number; invoiced: number; uninvoiced: number };

export async function exposureOf(
  db: Pick<Tx, "select">,
  customerIds: string[],
  today: string,
): Promise<Map<string, Exposure>> {
  const out = new Map<string, Exposure>(
    customerIds.map((id) => [id, { overdue: 0, invoiced: 0, uninvoiced: 0 }]),
  );
  if (!customerIds.length) return out;
  const owed = await db
    .select({
      customerId: invoice.customerId,
      overdue: sql<string>`coalesce(sum(${invoice.total}) filter (where ${invoice.dueOn} < ${today}), 0)`,
      invoiced: sql<string>`coalesce(sum(${invoice.total}) filter (where ${invoice.dueOn} >= ${today}), 0)`,
    })
    .from(invoice)
    .where(and(inArray(invoice.customerId, customerIds), eq(invoice.status, "issued")))
    .groupBy(invoice.customerId);
  const booked = await db
    .select({
      customerId: load.customerId,
      uninvoiced: sql<string>`coalesce(sum(${loadRateItem.amount}), 0)`,
    })
    .from(load)
    .innerJoin(loadRateItem, eq(loadRateItem.loadId, load.id))
    .where(and(inArray(load.customerId, customerIds), eq(load.status, "open"), isNull(load.invoiceId)))
    .groupBy(load.customerId);
  for (const r of owed) {
    const e = out.get(r.customerId);
    if (e) {
      e.overdue = cents(r.overdue);
      e.invoiced = cents(r.invoiced);
    }
  }
  for (const r of booked) {
    const e = out.get(r.customerId);
    if (e) e.uninvoiced = cents(r.uninvoiced);
  }
  return out;
}
