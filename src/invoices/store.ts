import { and, asc, eq, exists, ilike, inArray, isNull, lt, max, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  customer,
  type InvoiceKind,
  type InvoiceStatus,
  invoice,
  invoiceAdjustment,
  invoiceDelivery,
  invoiceLine,
  invoiceLoad,
  invoiceNumberCounter,
  invoiceRendition,
  load,
  loadRateItem,
  paymentApplication,
} from "../db/schema/index.js";
import { missingDocuments } from "../documents/evidence.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { factorForCustomer, liveScheduleOf } from "../factoring/assign.js";
import { fleetToday } from "../fleet/common.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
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
import { byAmount, byDay, naturally, type Place, sortedBy, sorting } from "../http/sorting.js";
import {
  billedLines,
  cents,
  type LoadRecord,
  type LoadRow,
  loadUpdated,
  lockedRecord,
  lockLoad,
  rateItemsOf,
} from "../loads/store.js";
import { loadDeliveredAt } from "../trips/coverage.js";

// Every write to invoices. A standard invoice bills one load, a summary one
// several loads of one customer, and a supplemental one the lines added to
// an invoice's loads after it was issued (decisions RC2, RC3). Issuing copies
// the customer's billing details and the revenue lines in, so nothing done to
// the customer or the loads later changes it; a standard or summary invoice
// points each of its loads at it (which closes them). Voiding keeps the
// invoice as a record and frees its loads and lines. Each write locks the
// invoice's load rows first, in id order (the order trips lock loads), then
// the invoice row, and queues one invoice event and, when a load's view
// changes, one load event for it.

export const INVOICE_KIND = "invoice" as const;

export type InvoiceRow = typeof invoice.$inferSelect;
export type InvoiceLineRow = typeof invoiceLine.$inferSelect;
export type InvoiceRecord = InvoiceRow & {
  // The loads it bills, in the order they were given.
  loads: Array<{ id: string; loadNumber: string; customerRef: string | null }>;
  // The loads named in a line: the load's number, or the first and how many
  // more ("L-1001+2") for a summary invoice.
  loadNumber: string;
  // The invoice a supplemental one adds to.
  supplements: { id: string; invoiceNumber: string } | null;
  lines: InvoiceLineRow[];
  // The latest PDF's version (src/invoices/delivery.ts), and when it was
  // last sent or recorded as sent.
  pdfVersion: number | null;
  lastSentAt: Date | null;
  // Live payments applied and adjustments, in dollars (src/receivables).
  amountPaid: number;
  amountAdjusted: number;
};

// Exactly one of loadId (standard), loadIds (summary when more than one) or
// supplementsId (supplemental).
export type InvoiceInput = {
  loadId?: string | undefined;
  loadIds?: string[] | undefined;
  supplementsId?: string | undefined;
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
  actor: SignedIn | { kind: "system" },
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

const conflict409 = (slug: string, detail: string, extra?: Record<string, unknown>) =>
  new Problem(409, slug, "Conflict", detail, extra);

// Lock these loads for update in id order (the order trips lock loads), and
// return them in that order. Undefined when one does not exist.
export async function lockLoads(tx: Tx, ids: string[]): Promise<LoadRow[] | undefined> {
  const out: LoadRow[] = [];
  for (const id of [...new Set(ids)].sort()) {
    const row = await lockLoad(tx, id);
    if (!row) return undefined;
    out.push(row);
  }
  return out;
}

// The revenue lines of a load that no live invoice bills, in order.
async function unbilledLines(tx: Tx, loadId: string) {
  const lines = await rateItemsOf(tx, loadId);
  const billed = await billedLines(
    tx,
    lines.map((r) => r.id),
  );
  return lines.filter((r) => !billed.has(r.id));
}

// The customer's required documents missing on these loads (review D3), for
// freight that moved: a TONU or an administrative load delivered nothing to
// have paper for. Refused unless waived.
async function documentsGate(
  tx: Tx,
  rows: LoadRow[],
  billTo: typeof customer.$inferSelect,
  waive: InvoiceInput["waiveDocuments"],
): Promise<{ waived: string | null; missing: string[] }> {
  const byLoad: Array<{ loadId: string; missing: string[] }> = [];
  for (const row of rows) {
    if (row.cancelledAt !== null || row.kind !== "freight") continue;
    const missing = await missingDocuments(tx, row.id, billTo.requiredDocuments, billTo.podFromBol);
    if (missing.length) byLoad.push({ loadId: row.id, missing });
  }
  const missing = [...new Set(byLoad.flatMap((m) => m.missing))];
  if (missing.length > 0 && !waive) {
    throw conflict409(
      "documents-missing",
      `The customer requires ${missing.join(", ")} on the load before it is invoiced; upload and link them, or issue with waiveDocuments and a reason`,
      { missing, loads: byLoad },
    );
  }
  return { waived: missing.length > 0 && waive ? waive.reason : null, missing };
}

// A number for a supplemental invoice: its original's, then -S1, -S2 and so
// on, skipping any number taken.
async function nextSupplementNumber(tx: Tx, original: InvoiceRow): Promise<string> {
  const [{ n } = { n: 0 }] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(invoice)
    .where(eq(invoice.supplementsId, original.id));
  for (let i = n + 1; ; i++) {
    const candidate = `${original.invoiceNumber}-S${i}`;
    const [taken] = await tx
      .select({ id: invoice.id })
      .from(invoice)
      .where(eq(sql`lower(${invoice.invoiceNumber})`, candidate.toLowerCase()))
      .limit(1);
    if (!taken) return candidate;
  }
}

// Issue an invoice. A standard or summary invoice bills its loads' revenue
// lines now, to their customer's billing details now; a supplemental one
// bills the lines its original's loads have gained since and no live invoice
// bills. Undefined when a load (or the original) does not exist.
export async function issueInvoice(
  tx: Tx,
  actor: SignedIn,
  input: InvoiceInput,
  now = new Date(),
): Promise<InvoiceRecord | undefined> {
  let kind: InvoiceKind;
  let loadIds: string[];
  let original: InvoiceRow | undefined;
  if (input.supplementsId !== undefined) {
    kind = "supplemental";
    const [peek] = await tx.select().from(invoice).where(eq(invoice.id, input.supplementsId));
    if (!peek) return undefined;
    loadIds = await loadIdsOf(tx, peek.id);
  } else {
    loadIds = input.loadIds ?? (input.loadId === undefined ? [] : [input.loadId]);
    if (!loadIds.length) throw badInput("Name loadId, loadIds or supplementsId");
    if (new Set(loadIds).size !== loadIds.length) throw badInput("loadIds: a load is listed twice");
    kind = loadIds.length > 1 ? "summary" : "standard";
  }
  const rows = await lockLoads(tx, loadIds);
  if (!rows) return undefined;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const ordered = loadIds.map((id) => byId.get(id) as LoadRow);
  if (kind === "supplemental") {
    const [locked] = await tx
      .select()
      .from(invoice)
      .where(eq(invoice.id, input.supplementsId as string))
      .for("update");
    original = locked;
    if (!original) return undefined;
    if (original.voidedAt !== null)
      throw invoiceVoid("The invoice is void; a supplemental one adds to a live invoice");
    if (original.kind === "supplemental") {
      throw conflict409(
        "invoice-supplemental",
        "This invoice is itself a supplemental one: supplement the invoice it adds to",
      );
    }
  } else {
    const customers = new Set(ordered.map((r) => r.customerId));
    if (customers.size > 1) {
      throw conflict409("loads-mixed-customers", "A summary invoice bills loads of one customer only");
    }
    for (const row of ordered) {
      if (row.invoiceId !== null) {
        throw loadInvoiced(
          `Load ${row.loadNumber} is invoiced; void that invoice first, or bill new lines on a supplemental invoice`,
        );
      }
      await assertEarned(tx, row);
    }
  }
  const loadsWas = new Map<string, LoadRecord>();
  for (const row of rows) loadsWas.set(row.id, await lockedRecord(tx, row.id));
  const customerId = original ? original.customerId : (ordered[0] as LoadRow).customerId;
  // Share locked: a billing change waits until the invoice has its copy.
  const [billTo] = await tx.select().from(customer).where(eq(customer.id, customerId)).for("share");
  if (!billTo) throw new Error("issueInvoice: the customer is missing");
  const lines: Array<{ loadId: string; row: Awaited<ReturnType<typeof unbilledLines>>[number] }> = [];
  for (const row of ordered)
    for (const line of await unbilledLines(tx, row.id)) lines.push({ loadId: row.id, row: line });
  const total = lines.reduce((sum, l) => sum + cents(l.row.amount), 0);
  // A load cancelled as a TONU is billed for the TONU fee only, on any invoice.
  const tonuBreach = lines.find(
    (l) => byId.get(l.loadId)?.cancelledAt !== null && ["linehaul", "fuel_surcharge"].includes(l.row.type),
  );
  if (tonuBreach) {
    throw loadTonuLines(
      "A load cancelled as a TONU is billed for the TONU fee only: remove its linehaul and fuel_surcharge lines",
    );
  }
  if (kind === "supplemental" && (!lines.length || total <= 0)) {
    throw conflict409(
      "no-unbilled-lines",
      "The invoice's loads have no revenue lines that are not billed yet, or they total zero or less; add the new charges to the load first",
    );
  }
  const { waived, missing } = await documentsGate(tx, ordered, billTo, input.waiveDocuments);
  const today = await fleetToday(tx, now);
  const invoicedOn = input.invoicedOn ?? today;
  const terms = billTo.paymentTermsDays;
  const dueOn = input.dueOn ?? addDays(invoicedOn, terms ?? 0);
  refuseDueBefore(invoicedOn, dueOn);
  const invoiceNumber =
    input.invoiceNumber ??
    (original ? await nextSupplementNumber(tx, original) : await nextInvoiceNumber(tx, today));
  const factorId = await factorForCustomer(tx, billTo.id);
  const [created] = await guardNumber(
    tx
      .insert(invoice)
      .values({
        invoiceNumber,
        kind,
        factorId,
        supplementsId: original?.id ?? null,
        customerId: billTo.id,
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
        balance: (total / 100).toFixed(2),
        notes: input.notes ?? null,
        documentsWaivedReason: waived,
        createdBy: actor.principalId,
      })
      .returning({ id: invoice.id }),
  );
  if (!created) throw new Error("issueInvoice: insert returned no row");
  await tx
    .insert(invoiceLoad)
    .values(ordered.map((r, i) => ({ invoiceId: created.id, loadId: r.id, position: i + 1 })));
  await tx.insert(invoiceLine).values(
    lines.map((l, i) => ({
      invoiceId: created.id,
      loadId: l.loadId,
      rateItemId: l.row.id,
      position: i + 1,
      type: l.row.type,
      description: l.row.description,
      amount: l.row.amount,
    })),
  );
  if (kind !== "supplemental") {
    await tx.update(load).set({ invoiceId: created.id }).where(inArray(load.id, loadIds));
  }
  invoiceEvent(tx, actor, "created", created.id, {
    invoiceNumber,
    kind,
    loadId: loadIds[0],
    loadIds,
    ...(original ? { supplementsId: original.id } : {}),
    ...(factorId ? { factorId } : {}),
    ...(waived ? { documentsWaived: { reason: waived, missing } } : {}),
  });
  for (const row of rows) {
    const was = loadsWas.get(row.id) as LoadRecord;
    await loadUpdated(
      tx,
      actor,
      was,
      kind === "supplemental" ? ["rateItems"] : ["status", "invoice", "rateItems"],
    );
  }
  return findInvoice(tx, created.id);
}

// The loads an invoice bills, in the order they were given.
export async function loadIdsOf(db: Pick<Tx, "select">, invoiceId: string): Promise<string[]> {
  const rows = await db
    .select({ loadId: invoiceLoad.loadId })
    .from(invoiceLoad)
    .where(eq(invoiceLoad.invoiceId, invoiceId))
    .orderBy(asc(invoiceLoad.position));
  return rows.map((r) => r.loadId);
}

// The invoice locked for update, after its loads: the same order as issuing.
export async function lockInvoice(tx: Tx, id: string): Promise<InvoiceRow | undefined> {
  const ids = await loadIdsOf(tx, id);
  if (!ids.length) return undefined;
  await lockLoads(tx, ids);
  const [row] = await tx.select().from(invoice).where(eq(invoice.id, id)).for("update");
  return row;
}

// The invoice and its loads as read under their locks, before a write.
export async function lockedPair(tx: Tx, row: InvoiceRow) {
  const invoiceWas = await findInvoice(tx, row.id);
  if (!invoiceWas) throw new Error("invoice update: the locked invoice is gone");
  const loadsWas: LoadRecord[] = [];
  for (const l of invoiceWas.loads) loadsWas.push(await lockedRecord(tx, l.id));
  return { invoiceWas, loadsWas };
}

export const eachLoadUpdated = async (tx: Tx, actor: SignedIn, loadsWas: LoadRecord[], changed: string[]) => {
  for (const was of loadsWas) await loadUpdated(tx, actor, was, changed);
};

// The invoice's update event, with old and new values (src/events/changes.ts).
export async function invoiceUpdated(
  tx: Tx,
  actor: SignedIn | { kind: "system" },
  was: InvoiceRecord,
  changed: string[],
) {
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
  const { invoiceWas, loadsWas } = await lockedPair(tx, before);
  await guardNumber(tx.update(invoice).set(next).where(eq(invoice.id, id)));
  const record = await invoiceUpdated(tx, actor, invoiceWas, changed);
  const shown = changed.filter((f) => f !== "notes");
  if (shown.length && before.voidedAt === null) {
    // A load shows its primary invoice, and each billed line's invoice number.
    const lines = shown.includes("invoiceNumber") ? ["rateItems"] : [];
    const onLoad = before.kind === "supplemental" ? lines : ["invoice", ...lines];
    if (onLoad.length) await eachLoadUpdated(tx, actor, loadsWas, onLoad);
  }
  return record;
}

// Void the invoice: it stays as a record under its number, its lines are
// unbilled again, and (for a standard or summary invoice) its loads are open
// again (or cancelled again, for a TONU). A void invoice is left as it is; a
// paid one is refused, and so is one with a live supplemental invoice.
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
  if (before.balance !== before.total) {
    throw invoicePaid("Payments or adjustments are recorded against the invoice; reverse them first");
  }
  // Offered or sold to a factor (section 43, F1): it comes off the schedule
  // (a draft), is rejected, or (sold) is charged back or repurchased first.
  const scheduled = await liveScheduleOf(tx, id);
  if (scheduled && (scheduled.status !== "funded" || before.factorId !== null)) {
    throw new Problem(
      409,
      "invoice-on-schedule",
      "Conflict",
      `The invoice is on factoring schedule ${scheduled.number} (${scheduled.status}); take it off, record the factor's rejection, or (funded) its chargeback or repurchase first`,
    );
  }
  const [supplement] = await tx
    .select({ invoiceNumber: invoice.invoiceNumber })
    .from(invoice)
    .where(and(eq(invoice.supplementsId, id), isNull(invoice.voidedAt)))
    .limit(1);
  if (supplement) {
    throw conflict409(
      "invoice-has-supplementals",
      `Supplemental invoice ${supplement.invoiceNumber} adds to this one; void it first`,
    );
  }
  const { invoiceWas, loadsWas } = await lockedPair(tx, before);
  await tx
    .update(invoice)
    .set({ voidedAt: now, voidedBy: actor.principalId, voidReason: reason })
    .where(eq(invoice.id, id));
  const loadIds = loadsWas.map((l) => l.id);
  if (before.kind !== "supplemental") {
    await tx
      .update(load)
      .set({ invoiceId: null })
      .where(and(inArray(load.id, loadIds), eq(load.invoiceId, id)));
  }
  const record = await invoiceUpdated(tx, actor, invoiceWas, ["status"]);
  await eachLoadUpdated(
    tx,
    actor,
    loadsWas,
    before.kind === "supplemental" ? ["rateItems"] : ["status", "invoice", "rateItems"],
  );
  return record;
}

// ---- reads ----

async function withLines(db: Pick<Tx, "select">, rows: InvoiceRow[]): Promise<InvoiceRecord[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const lines = await db
    .select()
    .from(invoiceLine)
    .where(inArray(invoiceLine.invoiceId, ids))
    .orderBy(asc(invoiceLine.invoiceId), asc(invoiceLine.position));
  const links = await db
    .select({
      invoiceId: invoiceLoad.invoiceId,
      id: load.id,
      loadNumber: load.loadNumber,
      customerRef: load.customerRef,
    })
    .from(invoiceLoad)
    .innerJoin(load, eq(load.id, invoiceLoad.loadId))
    .where(inArray(invoiceLoad.invoiceId, ids))
    .orderBy(asc(invoiceLoad.invoiceId), asc(invoiceLoad.position));
  const originalIds = [...new Set(rows.flatMap((r) => (r.supplementsId ? [r.supplementsId] : [])))];
  const originals = originalIds.length
    ? await db
        .select({ id: invoice.id, invoiceNumber: invoice.invoiceNumber })
        .from(invoice)
        .where(inArray(invoice.id, originalIds))
    : [];
  const versions = await db
    .select({ invoiceId: invoiceRendition.invoiceId, version: max(invoiceRendition.version) })
    .from(invoiceRendition)
    .where(inArray(invoiceRendition.invoiceId, ids))
    .groupBy(invoiceRendition.invoiceId);
  const paid = await db
    .select({ invoiceId: paymentApplication.invoiceId, sum: sql<string>`sum(${paymentApplication.amount})` })
    .from(paymentApplication)
    .where(and(inArray(paymentApplication.invoiceId, ids), isNull(paymentApplication.reversedAt)))
    .groupBy(paymentApplication.invoiceId);
  const adjusted = await db
    .select({ invoiceId: invoiceAdjustment.invoiceId, sum: sql<string>`sum(${invoiceAdjustment.amount})` })
    .from(invoiceAdjustment)
    .where(and(inArray(invoiceAdjustment.invoiceId, ids), isNull(invoiceAdjustment.reversedAt)))
    .groupBy(invoiceAdjustment.invoiceId);
  const sent = await db
    .select({ invoiceId: invoiceDelivery.invoiceId, at: max(invoiceDelivery.updatedAt) })
    .from(invoiceDelivery)
    .where(
      and(inArray(invoiceDelivery.invoiceId, ids), inArray(invoiceDelivery.status, ["sent", "recorded"])),
    )
    .groupBy(invoiceDelivery.invoiceId);
  return rows.map((row) => {
    const loads = links
      .filter((l) => l.invoiceId === row.id)
      .map(({ id, loadNumber, customerRef }) => ({ id, loadNumber, customerRef }));
    return {
      ...row,
      loads,
      loadNumber:
        loads.length > 1 ? `${loads[0]?.loadNumber}+${loads.length - 1}` : (loads[0]?.loadNumber ?? ""),
      supplements: originals.find((o) => o.id === row.supplementsId) ?? null,
      lines: lines.filter((l) => l.invoiceId === row.id),
      pdfVersion: versions.find((v) => v.invoiceId === row.id)?.version ?? null,
      lastSentAt: sent.find((v) => v.invoiceId === row.id)?.at ?? null,
      amountPaid: cents(paid.find((v) => v.invoiceId === row.id)?.sum ?? 0) / 100,
      amountAdjusted: cents(adjusted.find((v) => v.invoiceId === row.id)?.sum ?? 0) / 100,
    };
  });
}

export async function findInvoice(db: Pick<Tx, "select">, id: string): Promise<InvoiceRecord | undefined> {
  const rows = await db.select().from(invoice).where(eq(invoice.id, id));
  return (await withLines(db, rows))[0];
}

const containing = (text: string) => `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

// What the list can be sorted by (src/http/sorting.ts).
const INVOICE_SORTS = {
  invoiceNumber: [naturally(invoice.invoiceNumber)],
  customerName: [naturally(invoice.billToName)],
  invoicedOn: [byDay(invoice.invoicedOn)],
  dueOn: [byDay(invoice.dueOn)],
  balance: [byAmount(invoice.balance)],
};

export async function listInvoices(
  db: Pick<Tx, "select">,
  q: Paging &
    Place & {
      status?: InvoiceStatus | undefined;
      kind?: InvoiceKind | undefined;
      // Issued and due before this date.
      overdueOn?: string | undefined;
      customerId?: string | undefined;
      loadId?: string | undefined;
      supplementsId?: string | undefined;
      q?: string | undefined;
    },
): Promise<Listed<InvoiceRecord>> {
  const filters = and(
    q.status ? eq(invoice.status, q.status) : undefined,
    q.kind ? eq(invoice.kind, q.kind) : undefined,
    q.overdueOn
      ? and(inArray(invoice.status, ["issued", "partial"]), lt(invoice.dueOn, q.overdueOn))
      : undefined,
    q.customerId ? eq(invoice.customerId, q.customerId) : undefined,
    q.supplementsId ? eq(invoice.supplementsId, q.supplementsId) : undefined,
    q.loadId
      ? exists(
          db
            .select({ one: sql`1` })
            .from(invoiceLoad)
            .where(and(sql`${invoiceLoad.invoiceId} = "invoice"."id"`, eq(invoiceLoad.loadId, q.loadId))),
        )
      : undefined,
    q.q ? ilike(invoice.invoiceNumber, containing(q.q)) : undefined,
  );
  const by = sorting(invoice.id, INVOICE_SORTS, q);
  const rows = await db
    .select({ row: invoice, key: by.key })
    .from(invoice)
    .where(and(filters, by.after))
    .orderBy(...by.by)
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return {
    rows: await withLines(
      db,
      rows.map((r) => r.row),
    ),
    total: await countOf(db, q, invoice, filters),
    ...sortedBy(q, rows),
  };
}

// What each customer owes or has booked, in cents, against its credit limit:
// what is still owed on invoices past their due date, what is owed on ones
// not yet due, and revenue lines not yet invoiced. Shown, never enforced.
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
      overdue: sql<string>`coalesce(sum(${invoice.balance}) filter (where ${invoice.dueOn} < ${today}), 0)`,
      invoiced: sql<string>`coalesce(sum(${invoice.balance}) filter (where ${invoice.dueOn} >= ${today}), 0)`,
    })
    .from(invoice)
    .where(and(inArray(invoice.customerId, customerIds), inArray(invoice.status, ["issued", "partial"])))
    .groupBy(invoice.customerId);
  // Revenue lines no live invoice bills yet: an open load's, and lines added
  // to an invoiced load since (a supplemental invoice's to come).
  const booked = await db
    .select({
      customerId: load.customerId,
      uninvoiced: sql<string>`coalesce(sum(${loadRateItem.amount}), 0)`,
    })
    .from(load)
    .innerJoin(loadRateItem, eq(loadRateItem.loadId, load.id))
    .where(
      and(
        inArray(load.customerId, customerIds),
        inArray(load.status, ["open", "invoiced"]),
        sql`not exists (select 1 from ${invoiceLine} il join ${invoice} i on i.id = il.invoice_id
          where il.rate_item_id = ${loadRateItem.id} and i.voided_at is null)`,
      ),
    )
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
