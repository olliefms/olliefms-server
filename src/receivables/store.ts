import { and, asc, desc, eq, gt, ilike, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  type AdjustmentKind,
  type AdjustmentReason,
  customer,
  document,
  invoice,
  invoiceAdjustment,
  invoiceCollectionNote,
  type PaymentMethod,
  payment,
  paymentApplication,
  paymentRefund,
} from "../db/schema/index.js";
import { writeEvent } from "../events/journal.js";
import { fleetToday } from "../fleet/common.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
import { invoicePaid, invoiceVoid, notFound, Problem } from "../http/problems.js";
import {
  eachLoadUpdated,
  findInvoice,
  type InvoiceRecord,
  type InvoiceRow,
  invoiceUpdated,
  loadIdsOf,
  lockedPair,
  lockLoads,
} from "../invoices/store.js";
import { cents } from "../loads/store.js";

// Every write to money received (decisions RC4 to RC9, docs/STATE_MACHINES.md
// section 42). A payment is money in; an application puts part of it against
// an invoice; an adjustment lowers an invoice's balance without money (a
// short pay, a discount, a write-off, bad debt); a refund pays credit back.
// None is ever edited or deleted: a mistake is reversed, and the reversed row
// stays. The invoice's stored balance (its total less live applications and
// adjustments) is rewritten here and only here, under the invoice's lock.
//
// Lock order: the loads of every invoice touched, in id order; then those
// invoices, in id order; then the payment. The same order as invoice writes,
// so a void racing an application waits instead of deadlocking.

export const PAYMENT_KIND = "payment" as const;
export const COLLECTION_NOTE_KIND = "invoice_collection_note" as const;

export type PaymentRow = typeof payment.$inferSelect;
export type ApplicationRow = typeof paymentApplication.$inferSelect;
export type AdjustmentRow = typeof invoiceAdjustment.$inferSelect;
export type RefundRow = typeof paymentRefund.$inferSelect;
export type CollectionNoteRow = typeof invoiceCollectionNote.$inferSelect;

export type PaymentRecord = PaymentRow & {
  customerName: string;
  applications: Array<ApplicationRow & { invoiceNumber: string }>;
  adjustments: Array<AdjustmentRow & { invoiceNumber: string }>;
  refunds: RefundRow[];
  // In cents: the amount less live applications and refunds.
  unapplied: number;
};

export type ApplicationInput = { invoiceId: string; amount: number; appliedOn?: string | undefined };
export type AdjustmentInput = {
  invoiceId: string;
  kind: AdjustmentKind;
  reason: AdjustmentReason;
  note?: string | null | undefined;
  amount: number;
  adjustedOn?: string | undefined;
};
export type PaymentInput = {
  customerId: string;
  method: PaymentMethod;
  reference?: string | null | undefined;
  receivedOn: string;
  amount: number;
  notes?: string | null | undefined;
  documentId?: string | null | undefined;
  applications?: ApplicationInput[] | undefined;
  adjustments?: AdjustmentInput[] | undefined;
};

const asMoney = (c: number) => (c / 100).toFixed(2);
const conflict = (slug: string, detail: string, extra?: Record<string, unknown>) =>
  new Problem(409, slug, "Conflict", detail, extra);
const badInput = (detail: string) => new Problem(400, "validation", "Bad Request", detail);

const paymentEvent = (
  tx: Tx,
  actor: SignedIn,
  type: "created" | "applied" | "unapplied" | "refunded" | "voided",
  row: PaymentRecord,
  extra: Record<string, unknown> = {},
) =>
  writeEvent(tx, {
    type: `${PAYMENT_KIND}.${type}`,
    entityKind: PAYMENT_KIND,
    entityId: row.id,
    actor,
    payload: {
      customerId: row.customerId,
      method: row.method,
      reference: row.reference,
      receivedOn: row.receivedOn,
      amount: Number(row.amount),
      unapplied: row.unapplied / 100,
      voided: row.voidedAt !== null,
      ...extra,
    },
  });

// ---- locking ----

export type Locked = Map<
  string,
  { row: InvoiceRow; was: InvoiceRecord; loadsWas: Awaited<ReturnType<typeof lockedPair>>["loadsWas"] }
>;

// Lock the invoices (and their loads first), in the order every invoice write
// uses. Unknown ids are left out of the map.
export async function lockInvoices(tx: Tx, ids: string[]): Promise<Locked> {
  const unique = [...new Set(ids)].sort();
  const loadIds = new Set<string>();
  for (const id of unique) for (const l of await loadIdsOf(tx, id)) loadIds.add(l);
  await lockLoads(tx, [...loadIds]);
  const rows = unique.length
    ? await tx
        .select()
        .from(invoice)
        .where(inArray(invoice.id, unique))
        .orderBy(asc(invoice.id))
        .for("update")
    : [];
  const out: Locked = new Map();
  for (const row of rows) {
    const { invoiceWas, loadsWas } = await lockedPair(tx, row);
    out.set(row.id, { row, was: invoiceWas, loadsWas });
  }
  return out;
}

async function lockPayment(tx: Tx, id: string): Promise<PaymentRow | undefined> {
  const [row] = await tx.select().from(payment).where(eq(payment.id, id)).for("update");
  return row;
}

// The invoices a payment's live rows touch: read, then locked, then read
// again under the lock until the set is stable (a concurrent application
// could add one between the read and the lock).
async function lockPaymentWithInvoices(
  tx: Tx,
  id: string,
  more: string[] = [],
): Promise<{ pay: PaymentRow; invoices: Locked } | undefined> {
  // On a changed set, roll back to the savepoint (which lets go of the
  // locks taken since) and start again, so no invoice is ever locked while
  // the payment is held.
  for (;;) {
    await tx.execute(sql`savepoint receivables_lock`);
    const touched = await invoicesOfPayment(tx, id);
    const invoices = await lockInvoices(tx, [...touched, ...more]);
    const pay = await lockPayment(tx, id);
    if (!pay) return undefined;
    const now = await invoicesOfPayment(tx, id);
    if (now.every((i) => touched.includes(i))) {
      await tx.execute(sql`release savepoint receivables_lock`);
      return { pay, invoices };
    }
    await tx.execute(sql`rollback to savepoint receivables_lock`);
  }
}

async function invoicesOfPayment(tx: Tx, id: string): Promise<string[]> {
  const apps = await tx
    .selectDistinct({ id: paymentApplication.invoiceId })
    .from(paymentApplication)
    .where(and(eq(paymentApplication.paymentId, id), isNull(paymentApplication.reversedAt)));
  const adjs = await tx
    .selectDistinct({ id: invoiceAdjustment.invoiceId })
    .from(invoiceAdjustment)
    .where(and(eq(invoiceAdjustment.paymentId, id), isNull(invoiceAdjustment.reversedAt)));
  return [...new Set([...apps, ...adjs].map((r) => r.id))].sort();
}

// ---- balances ----

// What is applied and adjusted on each invoice, in cents, counting live rows.
async function moneyOn(tx: Pick<Tx, "select">, ids: string[]) {
  const out = new Map<string, { paid: number; adjusted: number; settledOn: string | null }>(
    ids.map((id) => [id, { paid: 0, adjusted: 0, settledOn: null }]),
  );
  if (!ids.length) return out;
  const apps = await tx
    .select({
      invoiceId: paymentApplication.invoiceId,
      sum: sql<string>`sum(${paymentApplication.amount})`,
      last: sql<string>`max(${paymentApplication.appliedOn})::text`,
    })
    .from(paymentApplication)
    .where(and(inArray(paymentApplication.invoiceId, ids), isNull(paymentApplication.reversedAt)))
    .groupBy(paymentApplication.invoiceId);
  const adjs = await tx
    .select({
      invoiceId: invoiceAdjustment.invoiceId,
      sum: sql<string>`sum(${invoiceAdjustment.amount})`,
      last: sql<string>`max(${invoiceAdjustment.adjustedOn})::text`,
    })
    .from(invoiceAdjustment)
    .where(and(inArray(invoiceAdjustment.invoiceId, ids), isNull(invoiceAdjustment.reversedAt)))
    .groupBy(invoiceAdjustment.invoiceId);
  for (const a of apps) {
    const e = out.get(a.invoiceId);
    if (e) {
      e.paid = cents(a.sum);
      e.settledOn = a.last;
    }
  }
  for (const a of adjs) {
    const e = out.get(a.invoiceId);
    if (e) {
      e.adjusted = cents(a.sum);
      if (!e.settledOn || a.last > e.settledOn) e.settledOn = a.last;
    }
  }
  return out;
}

// Rewrite each locked invoice's balance from its live rows; on a change,
// queue its update event (and its loads', when its status changed). The day
// it is paid is the latest day of the money that settled it.
async function refreshBalances(tx: Tx, actor: SignedIn, locked: Locked, now = new Date()) {
  const ids = [...locked.keys()];
  const money = await moneyOn(tx, ids);
  for (const id of ids) {
    const entry = locked.get(id);
    const m = money.get(id);
    if (!entry || !m) continue;
    const { row, was, loadsWas } = entry;
    const total = cents(row.total);
    const balance = total - m.paid - m.adjusted;
    if (balance < 0) throw new Error("receivables: an invoice's balance went below zero");
    if (balance === cents(row.balance)) continue;
    const paid = balance === 0;
    await tx
      .update(invoice)
      .set({
        balance: asMoney(balance),
        paidOn: paid ? m.settledOn : null,
        paidAt: paid ? now : null,
        paidBy: paid ? actor.principalId : null,
      })
      .where(eq(invoice.id, id));
    const statusOf = (b: number) => (b === 0 ? "paid" : b < total ? "partial" : "issued");
    const statusChanged = statusOf(balance) !== row.status;
    const changed = [
      "balance",
      ...(statusChanged ? ["status"] : []),
      ...(paid || row.paidOn ? ["payment"] : []),
    ];
    const after = await invoiceUpdated(tx, actor, was, changed);
    if (statusChanged && row.kind !== "supplemental") await eachLoadUpdated(tx, actor, loadsWas, ["invoice"]);
    // Read back, so a second refresh in the same write compares with what
    // is stored now (status and paid day included).
    const [fresh] = await tx.select().from(invoice).where(eq(invoice.id, id));
    if (fresh) entry.row = fresh;
    entry.was = after;
  }
}

// ---- checks ----

const live = (row: InvoiceRow) => {
  if (row.voidedAt !== null) throw invoiceVoid(`Invoice ${row.invoiceNumber} is void`);
};

// What the rows would take off each invoice may not be more than it owes.
function refuseOverpay(
  locked: Locked,
  apps: ApplicationInput[],
  adjs: AdjustmentInput[],
  customerId: string | null,
) {
  const taking = new Map<string, number>();
  for (const a of [...apps, ...adjs]) {
    const entry = locked.get(a.invoiceId);
    if (!entry) throw notFound(`Invoice ${a.invoiceId} not found`);
    live(entry.row);
    if (customerId !== null && entry.row.customerId !== customerId) {
      throw conflict(
        "payment-customer-mismatch",
        `Invoice ${entry.row.invoiceNumber} bills another customer than the payment's`,
      );
    }
    taking.set(a.invoiceId, (taking.get(a.invoiceId) ?? 0) + cents(a.amount));
  }
  for (const [id, take] of taking) {
    const entry = locked.get(id);
    if (!entry) continue;
    const owed = cents(entry.row.balance);
    if (take > owed) {
      throw conflict(
        "invoice-overpaid",
        `Invoice ${entry.row.invoiceNumber} owes ${asMoney(owed)}; ${asMoney(take)} would be more than that. Leave the rest on account`,
        { invoiceId: id, balance: owed / 100 },
      );
    }
  }
}

function refuseNonPositive(amounts: number[]) {
  for (const a of amounts) {
    if (!(cents(a) > 0)) throw badInput("Every amount is more than zero, to the cent");
  }
}

// ---- writes ----

const later = (a: string, b: string) => (a > b ? a : b);

// The day money counts from (for aging, statements, the paid day) may not
// be before the invoice's date, nor (for an application) before the payment
// was received: else a report as of an earlier day would lose credit the
// customer had then. Left out, it is the later of those and the default.
function moneyDay(
  given: string | undefined,
  fallback: string,
  invoicedOn: string,
  receivedOn: string | null,
  what: string,
): string {
  if (given === undefined) return later(later(fallback, invoicedOn), receivedOn ?? fallback);
  if (given < invoicedOn) throw badInput(`${what} is before the invoice's date (${invoicedOn})`);
  if (receivedOn && given < receivedOn)
    throw badInput(`${what} is before the payment was received (${receivedOn})`);
  return given;
}

async function insertRows(
  tx: Tx,
  actor: SignedIn,
  pay: PaymentRow,
  apps: ApplicationInput[],
  adjs: AdjustmentInput[],
  locked: Locked,
  fallback: string = pay.receivedOn,
) {
  const dateOf = (id: string) => locked.get(id)?.row.invoicedOn ?? fallback;
  for (const a of apps) {
    await tx.insert(paymentApplication).values({
      paymentId: pay.id,
      invoiceId: a.invoiceId,
      amount: asMoney(cents(a.amount)),
      appliedOn: moneyDay(a.appliedOn, fallback, dateOf(a.invoiceId), pay.receivedOn, "appliedOn"),
      createdBy: actor.principalId,
    });
  }
  for (const a of adjs) {
    const on = moneyDay(a.adjustedOn, fallback, dateOf(a.invoiceId), null, "adjustedOn");
    await insertAdjustment(tx, actor, { ...a, adjustedOn: on }, pay.id, on);
  }
}

async function insertAdjustment(
  tx: Tx,
  actor: SignedIn,
  a: AdjustmentInput,
  paymentId: string | null,
  defaultOn: string,
) {
  if (a.reason === "other" && !a.note) throw badInput("An adjustment for reason other needs a note");
  const [row] = await tx
    .insert(invoiceAdjustment)
    .values({
      invoiceId: a.invoiceId,
      paymentId,
      kind: a.kind,
      reason: a.reason,
      note: a.note ?? null,
      amount: asMoney(cents(a.amount)),
      adjustedOn: a.adjustedOn ?? defaultOn,
      createdBy: actor.principalId,
    })
    .returning();
  if (!row) throw new Error("adjustment insert returned nothing");
  return row;
}

async function unappliedOf(tx: Pick<Tx, "select">, id: string, amount: string): Promise<number> {
  const [apps] = await tx
    .select({ sum: sql<string>`coalesce(sum(${paymentApplication.amount}), 0)` })
    .from(paymentApplication)
    .where(and(eq(paymentApplication.paymentId, id), isNull(paymentApplication.reversedAt)));
  const [refunds] = await tx
    .select({ sum: sql<string>`coalesce(sum(${paymentRefund.amount}), 0)` })
    .from(paymentRefund)
    .where(and(eq(paymentRefund.paymentId, id), isNull(paymentRefund.reversedAt)));
  return cents(amount) - cents(apps?.sum ?? 0) - cents(refunds?.sum ?? 0);
}

function refuseOverapply(pay: PaymentRow, unapplied: number, apps: ApplicationInput[]) {
  const asked = apps.reduce((s, a) => s + cents(a.amount), 0);
  if (asked > unapplied) {
    throw conflict(
      "payment-overapplied",
      `The payment has ${asMoney(unapplied)} left to apply; ${asMoney(asked)} is more than that`,
      { paymentId: pay.id, unapplied: unapplied / 100 },
    );
  }
}

async function refuseUnknownCustomer(tx: Tx, id: string) {
  const [c] = await tx.select({ id: customer.id }).from(customer).where(eq(customer.id, id));
  if (!c) throw notFound("Customer not found");
}

async function refuseUnknownDocument(tx: Tx, id: string | null | undefined) {
  if (!id) return;
  const [d] = await tx.select({ id: document.id }).from(document).where(eq(document.id, id));
  if (!d) throw badInput("documentId: no such document");
}

// Record a payment received, and put it against invoices (with any short pay
// or other adjustment found on the remittance) in the same write. What it
// does not pay stays on account as the customer's credit.
export async function createPayment(
  tx: Tx,
  actor: SignedIn,
  input: PaymentInput,
  opts: { shortcut?: boolean; carrierStatementId?: string } = {},
): Promise<PaymentRecord> {
  const apps = input.applications ?? [];
  const adjs = input.adjustments ?? [];
  refuseNonPositive([input.amount, ...apps.map((a) => a.amount), ...adjs.map((a) => a.amount)]);
  await refuseUnknownCustomer(tx, input.customerId);
  await refuseUnknownDocument(tx, input.documentId);
  const locked = await lockInvoices(
    tx,
    [...apps, ...adjs].map((a) => a.invoiceId),
  );
  refuseOverpay(locked, apps, adjs, input.customerId);
  const [pay] = await tx
    .insert(payment)
    .values({
      customerId: input.customerId,
      method: input.method,
      reference: input.reference ?? null,
      receivedOn: input.receivedOn,
      amount: asMoney(cents(input.amount)),
      notes: input.notes ?? null,
      documentId: input.documentId ?? null,
      shortcut: opts.shortcut ?? false,
      carrierStatementId: opts.carrierStatementId ?? null,
      createdBy: actor.principalId,
    })
    .returning();
  if (!pay) throw new Error("payment insert returned nothing");
  refuseOverapply(pay, cents(pay.amount), apps);
  await insertRows(tx, actor, pay, apps, adjs, locked);
  await refreshBalances(tx, actor, locked);
  const record = await mustFind(tx, pay.id);
  paymentEvent(tx, actor, "created", record, { invoiceIds: [...locked.keys()] });
  return record;
}

// Put more of a payment against invoices, with any adjustments.
export async function applyPayment(
  tx: Tx,
  actor: SignedIn,
  id: string,
  input: { applications?: ApplicationInput[] | undefined; adjustments?: AdjustmentInput[] | undefined },
): Promise<PaymentRecord | undefined> {
  const apps = input.applications ?? [];
  const adjs = input.adjustments ?? [];
  if (!apps.length && !adjs.length) throw badInput("Give at least one application or adjustment");
  refuseNonPositive([...apps.map((a) => a.amount), ...adjs.map((a) => a.amount)]);
  const got = await lockPaymentWithInvoices(
    tx,
    id,
    [...apps, ...adjs].map((a) => a.invoiceId),
  );
  if (!got) return undefined;
  const { pay, invoices } = got;
  if (pay.voidedAt !== null) throw conflict("payment-void", "The payment is void");
  refuseOverpay(invoices, apps, adjs, pay.customerId);
  refuseOverapply(pay, await unappliedOf(tx, pay.id, pay.amount), apps);
  // Credit applied later counts from the day it is applied.
  await insertRows(tx, actor, pay, apps, adjs, invoices, await fleetToday(tx, new Date()));
  await refreshBalances(tx, actor, invoices);
  const record = await mustFind(tx, pay.id);
  paymentEvent(tx, actor, "applied", record, {
    invoiceIds: [...new Set([...apps, ...adjs].map((a) => a.invoiceId))],
  });
  return record;
}

// Take one application off: its amount goes back on account.
export async function unapply(
  tx: Tx,
  actor: SignedIn,
  paymentId: string,
  applicationId: string,
  reason: string,
  now = new Date(),
): Promise<PaymentRecord | undefined> {
  const got = await lockPaymentWithInvoices(tx, paymentId);
  if (!got) return undefined;
  const [app] = await tx
    .select()
    .from(paymentApplication)
    .where(and(eq(paymentApplication.id, applicationId), eq(paymentApplication.paymentId, paymentId)));
  if (!app) return undefined;
  if (app.reversedAt !== null) return mustFind(tx, paymentId);
  await tx
    .update(paymentApplication)
    .set({ reversedAt: now, reversedBy: actor.principalId, reverseReason: reason })
    .where(eq(paymentApplication.id, app.id));
  await refreshBalances(tx, actor, got.invoices, now);
  const record = await mustFind(tx, paymentId);
  paymentEvent(tx, actor, "unapplied", record, { invoiceIds: [app.invoiceId], reason });
  return record;
}

// Void a payment entered by mistake (a bounced check, a duplicate): its
// applications and the adjustments recorded with it are reversed. A payment
// with a live refund is refused: the refund is reversed first. One that came
// with a carrier's statement is voided with it (src/carrierStatements/store.ts).
export async function voidPayment(
  tx: Tx,
  actor: SignedIn,
  id: string,
  reason: string,
  now = new Date(),
  opts: { withStatement?: boolean } = {},
): Promise<PaymentRecord | undefined> {
  const got = await lockPaymentWithInvoices(tx, id);
  if (!got) return undefined;
  const { pay, invoices } = got;
  if (pay.voidedAt !== null) return mustFind(tx, id);
  if (pay.carrierStatementId !== null && !opts.withStatement) {
    throw conflict(
      "payment-on-statement",
      "The payment came with a carrier's statement; void the statement",
      {
        carrierStatementId: pay.carrierStatementId,
      },
    );
  }
  const [refund] = await tx
    .select({ id: paymentRefund.id })
    .from(paymentRefund)
    .where(and(eq(paymentRefund.paymentId, id), isNull(paymentRefund.reversedAt)))
    .limit(1);
  if (refund)
    throw conflict("payment-refunded", "Part of the payment was refunded; reverse the refund first");
  await reverseAllOf(tx, actor, id, reason, now);
  await tx
    .update(payment)
    .set({ voidedAt: now, voidedBy: actor.principalId, voidReason: reason })
    .where(eq(payment.id, id));
  await refreshBalances(tx, actor, invoices, now);
  const record = await mustFind(tx, id);
  paymentEvent(tx, actor, "voided", record, { invoiceIds: [...invoices.keys()], reason });
  return record;
}

async function reverseAllOf(tx: Tx, actor: SignedIn, paymentId: string, reason: string, now: Date) {
  await tx
    .update(paymentApplication)
    .set({ reversedAt: now, reversedBy: actor.principalId, reverseReason: reason })
    .where(and(eq(paymentApplication.paymentId, paymentId), isNull(paymentApplication.reversedAt)));
  await tx
    .update(invoiceAdjustment)
    .set({ reversedAt: now, reversedBy: actor.principalId, reverseReason: reason })
    .where(and(eq(invoiceAdjustment.paymentId, paymentId), isNull(invoiceAdjustment.reversedAt)));
}

// Pay credit on account back to the payer.
export async function refundPayment(
  tx: Tx,
  actor: SignedIn,
  id: string,
  input: {
    amount: number;
    refundedOn: string;
    reference?: string | null | undefined;
    note?: string | null | undefined;
  },
): Promise<PaymentRecord | undefined> {
  refuseNonPositive([input.amount]);
  const pay = await lockPayment(tx, id);
  if (!pay) return undefined;
  if (pay.voidedAt !== null) throw conflict("payment-void", "The payment is void");
  if (input.refundedOn < pay.receivedOn) {
    throw badInput(`refundedOn is before the payment was received (${pay.receivedOn})`);
  }
  const left = await unappliedOf(tx, id, pay.amount);
  if (cents(input.amount) > left) {
    throw conflict(
      "payment-overapplied",
      `The payment has ${asMoney(left)} on account; a refund of ${asMoney(cents(input.amount))} is more than that`,
      { paymentId: id, unapplied: left / 100 },
    );
  }
  await tx.insert(paymentRefund).values({
    paymentId: id,
    amount: asMoney(cents(input.amount)),
    refundedOn: input.refundedOn,
    reference: input.reference ?? null,
    note: input.note ?? null,
    createdBy: actor.principalId,
  });
  const record = await mustFind(tx, id);
  paymentEvent(tx, actor, "refunded", record, { refund: cents(input.amount) / 100 });
  return record;
}

export async function reverseRefund(
  tx: Tx,
  actor: SignedIn,
  paymentId: string,
  refundId: string,
  now = new Date(),
): Promise<PaymentRecord | undefined> {
  const pay = await lockPayment(tx, paymentId);
  if (!pay) return undefined;
  const [row] = await tx
    .select()
    .from(paymentRefund)
    .where(and(eq(paymentRefund.id, refundId), eq(paymentRefund.paymentId, paymentId)));
  if (!row) return undefined;
  if (row.reversedAt === null) {
    await tx
      .update(paymentRefund)
      .set({ reversedAt: now, reversedBy: actor.principalId })
      .where(eq(paymentRefund.id, refundId));
  }
  const record = await mustFind(tx, paymentId);
  if (row.reversedAt === null) paymentEvent(tx, actor, "refunded", record, { refund: -Number(row.amount) });
  return record;
}

// An adjustment on its own: a write-off, bad debt, or a short pay noticed
// after the payment was entered.
export async function addAdjustment(
  tx: Tx,
  actor: SignedIn,
  input: AdjustmentInput & { paymentId?: string | null | undefined },
  today: string,
): Promise<{ invoice: InvoiceRecord; adjustment: AdjustmentRow } | undefined> {
  refuseNonPositive([input.amount]);
  const locked = await lockInvoices(tx, [input.invoiceId]);
  if (!locked.size) return undefined;
  if (input.paymentId) {
    // Locked after the invoice, so a void of the payment can't miss it.
    const p = await lockPayment(tx, input.paymentId);
    if (!p) throw badInput("paymentId: no such payment");
    if (p.voidedAt !== null) throw conflict("payment-void", "The payment is void");
    if (p.shortcut)
      throw badInput("paymentId: a payment made by the paid-in-full shortcut carries no adjustments");
    refuseOverpay(locked, [], [input], p.customerId);
  } else {
    refuseOverpay(locked, [], [input], null);
  }
  const entry = locked.get(input.invoiceId);
  const on = moneyDay(input.adjustedOn, today, entry?.row.invoicedOn ?? today, null, "adjustedOn");
  const row = await insertAdjustment(tx, actor, { ...input, adjustedOn: on }, input.paymentId ?? null, on);
  await refreshBalances(tx, actor, locked);
  const inv = await findInvoice(tx, input.invoiceId);
  if (!inv) throw new Error("adjustment: the invoice is gone");
  return { invoice: inv, adjustment: row };
}

export async function reverseAdjustment(
  tx: Tx,
  actor: SignedIn,
  invoiceId: string,
  adjustmentId: string,
  reason: string,
  now = new Date(),
): Promise<InvoiceRecord | undefined> {
  const locked = await lockInvoices(tx, [invoiceId]);
  if (!locked.size) return undefined;
  const [row] = await tx
    .select()
    .from(invoiceAdjustment)
    .where(and(eq(invoiceAdjustment.id, adjustmentId), eq(invoiceAdjustment.invoiceId, invoiceId)));
  if (!row) return undefined;
  if (row.reversedAt === null) {
    await tx
      .update(invoiceAdjustment)
      .set({ reversedAt: now, reversedBy: actor.principalId, reverseReason: reason })
      .where(eq(invoiceAdjustment.id, adjustmentId));
    await refreshBalances(tx, actor, locked, now);
  }
  return findInvoice(tx, invoiceId);
}

// ---- the one-invoice shortcut (RC7): PUT and DELETE /v1/invoices/{id}/payment ----

// Paid in full on a day: a payment (method other) for what it still owes.
// An invoice already paid by shortcut payments on another day has those
// taken off first, so the day can be corrected; one paid by recorded
// payments is refused.
export async function payInFull(
  tx: Tx,
  actor: SignedIn,
  invoiceId: string,
  paidOn: string,
  now = new Date(),
): Promise<InvoiceRecord | undefined> {
  const locked = await lockInvoices(tx, [invoiceId]);
  const entry = locked.get(invoiceId);
  if (!entry) return undefined;
  live(entry.row);
  if (paidOn < entry.row.invoicedOn) {
    throw badInput(`paidOn is before the invoice's date (${entry.row.invoicedOn})`);
  }
  if (cents(entry.row.balance) === 0) {
    if (entry.row.paidOn === paidOn) return findInvoice(tx, invoiceId);
    const shortcutOnly = await onlyShortcuts(tx, invoiceId);
    if (!shortcutOnly) {
      throw invoicePaid("The invoice is paid by recorded payments; change those instead");
    }
    await takeOffApplications(tx, actor, invoiceId, "paid date corrected", now);
    await refreshBalances(tx, actor, locked, now);
  }
  const owed = cents(locked.get(invoiceId)?.row.balance ?? "0");
  const row = locked.get(invoiceId)?.row ?? entry.row;
  const [pay] = await tx
    .insert(payment)
    .values({
      customerId: row.customerId,
      method: "other",
      receivedOn: paidOn,
      amount: asMoney(owed),
      shortcut: true,
      createdBy: actor.principalId,
    })
    .returning();
  if (!pay) throw new Error("payment insert returned nothing");
  await insertRows(tx, actor, pay, [{ invoiceId, amount: owed / 100, appliedOn: paidOn }], [], locked);
  await refreshBalances(tx, actor, locked, now);
  paymentEvent(tx, actor, "created", await mustFind(tx, pay.id), { invoiceIds: [invoiceId] });
  return findInvoice(tx, invoiceId);
}

// The shortcut's payments taken off the invoice: their applications are
// reversed and, applying nothing now, they are voided. Adjustments stay. An
// invoice a recorded payment pays is refused: that is receivables work
// (revenue-settlements:write), not the shortcut's (loads:invoice).
export async function clearPayments(
  tx: Tx,
  actor: SignedIn,
  invoiceId: string,
  now = new Date(),
): Promise<InvoiceRecord | undefined> {
  const locked = await lockInvoices(tx, [invoiceId]);
  if (!locked.size) return undefined;
  const [recorded] = await tx
    .select({ id: paymentApplication.id })
    .from(paymentApplication)
    .innerJoin(payment, eq(payment.id, paymentApplication.paymentId))
    .where(
      and(
        eq(paymentApplication.invoiceId, invoiceId),
        isNull(paymentApplication.reversedAt),
        eq(payment.shortcut, false),
      ),
    )
    .limit(1);
  if (recorded) {
    throw invoicePaid(
      "A recorded payment is applied to the invoice; reverse its application in receivables instead",
    );
  }
  await takeOffApplications(tx, actor, invoiceId, "payment taken off the invoice", now);
  await refreshBalances(tx, actor, locked, now);
  return findInvoice(tx, invoiceId);
}

async function onlyShortcuts(tx: Tx, invoiceId: string): Promise<boolean> {
  const rows = await tx
    .select({ shortcut: payment.shortcut })
    .from(paymentApplication)
    .innerJoin(payment, eq(payment.id, paymentApplication.paymentId))
    .where(and(eq(paymentApplication.invoiceId, invoiceId), isNull(paymentApplication.reversedAt)));
  const [adj] = await tx
    .select({ id: invoiceAdjustment.id })
    .from(invoiceAdjustment)
    .where(and(eq(invoiceAdjustment.invoiceId, invoiceId), isNull(invoiceAdjustment.reversedAt)))
    .limit(1);
  return !adj && rows.length > 0 && rows.every((r) => r.shortcut);
}

async function takeOffApplications(tx: Tx, actor: SignedIn, invoiceId: string, reason: string, now: Date) {
  const apps = await tx
    .select()
    .from(paymentApplication)
    .where(and(eq(paymentApplication.invoiceId, invoiceId), isNull(paymentApplication.reversedAt)));
  // Payments after the invoice in the lock order.
  for (const payId of [...new Set(apps.map((a) => a.paymentId))].sort()) {
    const pay = await lockPayment(tx, payId);
    if (!pay) continue;
    await tx
      .update(paymentApplication)
      .set({ reversedAt: now, reversedBy: actor.principalId, reverseReason: reason })
      .where(
        and(
          eq(paymentApplication.paymentId, payId),
          eq(paymentApplication.invoiceId, invoiceId),
          isNull(paymentApplication.reversedAt),
        ),
      );
    const left = await unappliedOf(tx, payId, pay.amount);
    const [other] = await tx
      .select({ id: paymentApplication.id })
      .from(paymentApplication)
      .where(and(eq(paymentApplication.paymentId, payId), isNull(paymentApplication.reversedAt)))
      .limit(1);
    if (pay.shortcut && !other && left === cents(pay.amount)) {
      await tx
        .update(payment)
        .set({ voidedAt: now, voidedBy: actor.principalId, voidReason: reason })
        .where(eq(payment.id, payId));
      paymentEvent(tx, actor, "voided", await mustFind(tx, payId), { invoiceIds: [invoiceId], reason });
    } else {
      paymentEvent(tx, actor, "unapplied", await mustFind(tx, payId), { invoiceIds: [invoiceId], reason });
    }
  }
}

// ---- collection notes (RC11) ----

export async function addCollectionNote(
  tx: Tx,
  actor: SignedIn,
  invoiceId: string,
  input: {
    note: string;
    contact?: string | null | undefined;
    promisedOn?: string | null | undefined;
    followUpOn?: string | null | undefined;
  },
): Promise<CollectionNoteRow | undefined> {
  const [inv] = await tx.select({ id: invoice.id }).from(invoice).where(eq(invoice.id, invoiceId));
  if (!inv) return undefined;
  const [row] = await tx
    .insert(invoiceCollectionNote)
    .values({
      invoiceId,
      note: input.note,
      contact: input.contact ?? null,
      promisedOn: input.promisedOn ?? null,
      followUpOn: input.followUpOn ?? null,
      createdBy: actor.principalId,
    })
    .returning();
  if (!row) throw new Error("collection note insert returned nothing");
  writeEvent(tx, {
    type: `${COLLECTION_NOTE_KIND}.created`,
    entityKind: COLLECTION_NOTE_KIND,
    entityId: row.id,
    actor,
    payload: { invoiceId, promisedOn: row.promisedOn, followUpOn: row.followUpOn },
  });
  return row;
}

export async function listCollectionNotes(db: Pick<Tx, "select">, invoiceId: string) {
  return db
    .select()
    .from(invoiceCollectionNote)
    .where(eq(invoiceCollectionNote.invoiceId, invoiceId))
    .orderBy(desc(invoiceCollectionNote.createdAt), desc(invoiceCollectionNote.id));
}

// ---- reads ----

async function mustFind(tx: Pick<Tx, "select">, id: string): Promise<PaymentRecord> {
  const r = await findPayment(tx, id);
  if (!r) throw new Error("payment: the row is gone");
  return r;
}

async function withRows(db: Pick<Tx, "select">, rows: PaymentRow[]): Promise<PaymentRecord[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const apps = await db
    .select({ a: paymentApplication, invoiceNumber: invoice.invoiceNumber })
    .from(paymentApplication)
    .innerJoin(invoice, eq(invoice.id, paymentApplication.invoiceId))
    .where(inArray(paymentApplication.paymentId, ids))
    .orderBy(asc(paymentApplication.createdAt), asc(paymentApplication.id));
  const adjs = await db
    .select({ a: invoiceAdjustment, invoiceNumber: invoice.invoiceNumber })
    .from(invoiceAdjustment)
    .innerJoin(invoice, eq(invoice.id, invoiceAdjustment.invoiceId))
    .where(inArray(invoiceAdjustment.paymentId, ids))
    .orderBy(asc(invoiceAdjustment.createdAt), asc(invoiceAdjustment.id));
  const refunds = await db
    .select()
    .from(paymentRefund)
    .where(inArray(paymentRefund.paymentId, ids))
    .orderBy(asc(paymentRefund.createdAt), asc(paymentRefund.id));
  const names = await db
    .select({ id: customer.id, name: customer.name })
    .from(customer)
    .where(inArray(customer.id, [...new Set(rows.map((r) => r.customerId))]));
  return rows.map((row) => {
    const applications = apps
      .filter((a) => a.a.paymentId === row.id)
      .map((a) => ({ ...a.a, invoiceNumber: a.invoiceNumber }));
    const mine = refunds.filter((r) => r.paymentId === row.id);
    const used =
      applications.filter((a) => a.reversedAt === null).reduce((s, a) => s + cents(a.amount), 0) +
      mine.filter((r) => r.reversedAt === null).reduce((s, r) => s + cents(r.amount), 0);
    return {
      ...row,
      customerName: names.find((n) => n.id === row.customerId)?.name ?? "",
      applications,
      adjustments: adjs
        .filter((a) => a.a.paymentId === row.id)
        .map((a) => ({ ...a.a, invoiceNumber: a.invoiceNumber })),
      refunds: mine,
      unapplied: row.voidedAt === null ? cents(row.amount) - used : 0,
    };
  });
}

export async function findPayment(db: Pick<Tx, "select">, id: string): Promise<PaymentRecord | undefined> {
  const rows = await db.select().from(payment).where(eq(payment.id, id));
  return (await withRows(db, rows))[0];
}

const containing = (text: string) => `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

export async function listPayments(
  db: Pick<Tx, "select">,
  q: Paging & {
    after?: string | undefined;
    customerId?: string | undefined;
    receivedFrom?: string | undefined;
    receivedTo?: string | undefined;
    unapplied?: boolean | undefined;
    includeVoid?: boolean | undefined;
    q?: string | undefined;
  },
): Promise<Listed<PaymentRecord>> {
  const filters = and(
    q.customerId ? eq(payment.customerId, q.customerId) : undefined,
    q.receivedFrom ? sql`${payment.receivedOn} >= ${q.receivedFrom}` : undefined,
    q.receivedTo ? lte(payment.receivedOn, q.receivedTo) : undefined,
    q.includeVoid ? undefined : isNull(payment.voidedAt),
    q.unapplied
      ? sql`${payment.amount} > coalesce((select sum(a.amount) from ${paymentApplication} a where a.payment_id = ${payment}.id and a.reversed_at is null), 0)
              + coalesce((select sum(r.amount) from ${paymentRefund} r where r.payment_id = ${payment}.id and r.reversed_at is null), 0)`
      : undefined,
    q.q ? or(ilike(payment.reference, containing(q.q)), ilike(payment.notes, containing(q.q))) : undefined,
  );
  const rows = await db
    .select()
    .from(payment)
    .where(and(filters, q.after ? gt(payment.id, q.after) : undefined))
    .orderBy(asc(payment.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: await withRows(db, rows), total: await countOf(db, q, payment, filters) };
}

// An invoice's money: every application and adjustment on it, live or
// reversed, oldest first.
export async function invoiceMoney(db: Pick<Tx, "select">, invoiceId: string) {
  const applications = await db
    .select({
      a: paymentApplication,
      method: payment.method,
      reference: payment.reference,
      receivedOn: payment.receivedOn,
    })
    .from(paymentApplication)
    .innerJoin(payment, eq(payment.id, paymentApplication.paymentId))
    .where(eq(paymentApplication.invoiceId, invoiceId))
    .orderBy(asc(paymentApplication.createdAt), asc(paymentApplication.id));
  const adjustments = await db
    .select()
    .from(invoiceAdjustment)
    .where(eq(invoiceAdjustment.invoiceId, invoiceId))
    .orderBy(asc(invoiceAdjustment.createdAt), asc(invoiceAdjustment.id));
  return {
    applications: applications.map((r) => ({
      ...r.a,
      method: r.method,
      reference: r.reference,
      receivedOn: r.receivedOn,
    })),
    adjustments,
  };
}
