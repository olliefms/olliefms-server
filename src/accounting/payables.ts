import { and, asc, desc, eq, gte, ilike, inArray, isNull, lt, lte, or, type SQL, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  type BillPaymentMethod,
  bill,
  billLine,
  billPayment,
  billPaymentApplication,
  carrierStatementExpense,
  document,
  type ExpenseCategory,
  expense,
  type Form1099Box,
  ledgerAccount,
  load,
  trailer,
  trip,
  truck,
  vendor,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
import { accountingState, booksNotOpen, notFound } from "../http/problems.js";
import { cents } from "../loads/store.js";
import { prorate } from "./movements.js";
import { dayAfter, findBook } from "./post.js";
import { linkUnavailable } from "./store.js";

// Vendors, their bills and what was paid on them (decisions AP1 to AP4,
// docs/STATE_MACHINES.md section 49). These are money records like any other:
// they never write the ledger, a trigger marks them and the poster follows.
// Locks: the vendor, then its bills by id. None takes the ledger lock.

export const VENDOR_KIND = "vendor" as const;
export const BILL_KIND = "bill" as const;
export const BILL_PAYMENT_KIND = "bill_payment" as const;

export type VendorRow = typeof vendor.$inferSelect;
export type BillRow = typeof bill.$inferSelect;
export type BillLineRow = typeof billLine.$inferSelect;
export type BillPaymentRow = typeof billPayment.$inferSelect;
type Read = Pick<Tx, "select">;
type Loose<T> = { [K in keyof T]?: T[K] | undefined };

const emit = (
  tx: Tx,
  actor: SignedIn,
  kind: typeof VENDOR_KIND | typeof BILL_KIND | typeof BILL_PAYMENT_KIND,
  type: string,
  id: string,
  payload: Record<string, unknown>,
) => writeEvent(tx, { type: `${kind}.${type}`, entityKind: kind, entityId: id, actor, payload });

const dollars = (n: number) => (n / 100).toFixed(2);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const defined = <T extends object>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
const changedOf = <Row extends object>(given: object, before: Row, after: Row): string[] =>
  Object.keys(given).filter((k) => before[k as keyof Row] !== after[k as keyof Row]);

async function openBook(tx: Read) {
  const book = await findBook(tx);
  if (!book) throw booksNotOpen();
  return book;
}

// An account a person may name here: there, in use, and not one that follows
// other records.
async function namedAccounts(tx: Read, given: Array<{ path: string; id: string }>) {
  const ids = [...new Set(given.map((g) => g.id))];
  const rows = ids.length ? await tx.select().from(ledgerAccount).where(inArray(ledgerAccount.id, ids)) : [];
  for (const g of given) {
    const a = rows.find((r) => r.id === g.id);
    if (!a || a.archivedAt) throw linkUnavailable(g.path, "No such account, or it is archived");
    if (a.control)
      throw accountingState(`${a.number} ${a.name} follows other records; choose another account`);
  }
  return rows;
}

// ---- vendors ----

export type VendorInput = {
  name: string;
  accountNumber?: string | null | undefined;
  email?: string | null | undefined;
  phone?: string | null | undefined;
  remitTo?: string | null | undefined;
  termsDays?: number | undefined;
  defaultAccountId?: string | null | undefined;
  form1099?: Form1099Box | null | undefined;
  w9ReceivedOn?: string | null | undefined;
  notes?: string | null | undefined;
};

export async function findVendor(db: Read, id: string): Promise<VendorRow | undefined> {
  const [row] = await db.select().from(vendor).where(eq(vendor.id, id));
  return row;
}
async function lockedVendor(tx: Tx, id: string): Promise<VendorRow | undefined> {
  const [row] = await tx.select().from(vendor).where(eq(vendor.id, id)).for("update");
  return row;
}

const nameTaken = (err: unknown): never => {
  const pg = pgErrorOf(err);
  if (pg?.code === UNIQUE_VIOLATION && pg.constraint === "vendor_name_live") {
    throw accountingState("Another vendor has that name");
  }
  throw err;
};

export async function createVendor(tx: Tx, actor: SignedIn, input: VendorInput): Promise<VendorRow> {
  await openBook(tx);
  if (input.defaultAccountId) {
    await namedAccounts(tx, [{ path: "defaultAccountId", id: input.defaultAccountId }]);
  }
  const [row] = await tx
    .insert(vendor)
    .values({ ...(defined(input) as VendorInput), createdBy: actor.principalId })
    .returning()
    .catch(nameTaken);
  if (!row) throw new Error("vendor insert returned no row");
  await emit(tx, actor, VENDOR_KIND, "created", row.id, { name: row.name });
  return row;
}

export async function updateVendor(
  tx: Tx,
  actor: SignedIn,
  id: string,
  { archived, ...input }: Loose<VendorInput> & { archived?: boolean | undefined },
): Promise<VendorRow | undefined> {
  const before = await lockedVendor(tx, id);
  if (!before) return undefined;
  if (input.defaultAccountId && input.defaultAccountId !== before.defaultAccountId) {
    await namedAccounts(tx, [{ path: "defaultAccountId", id: input.defaultAccountId }]);
  }
  const [after] = await tx
    .update(vendor)
    .set({
      ...defined(input),
      ...(archived === undefined ? {} : { archivedAt: archived ? (before.archivedAt ?? new Date()) : null }),
      updatedAt: new Date(),
    })
    .where(eq(vendor.id, id))
    .returning()
    .catch(nameTaken);
  if (!after) throw new Error("vendor update returned no row");
  const changed = [
    ...changedOf(defined(input), before, after),
    ...((before.archivedAt === null) === (after.archivedAt === null) ? [] : ["archived"]),
  ];
  if (changed.length) {
    await emit(tx, actor, VENDOR_KIND, "updated", id, changePayload(VENDOR_KIND, before, after, changed));
  }
  return after;
}

const like = (q: string) => `%${q.replace(/[\\%_]/g, "\\$&")}%`;

export async function listVendors(
  db: Read,
  q: Paging & {
    after?: { name: string; id: string } | undefined;
    archived: "false" | "true" | "any";
    q?: string | undefined;
  },
) {
  const filters = and(
    q.archived === "any"
      ? undefined
      : q.archived === "true"
        ? sql`${vendor.archivedAt} is not null`
        : isNull(vendor.archivedAt),
    q.q ? ilike(vendor.name, like(q.q)) : undefined,
  );
  const rows = await db
    .select()
    .from(vendor)
    .where(
      and(
        filters,
        q.after
          ? sql`(lower(${vendor.name}), ${vendor.id}) > (lower(${q.after.name}), ${q.after.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(sql`lower(${vendor.name})`, asc(vendor.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows, total: await countOf(db, q, vendor, filters) };
}

// ---- bills ----

export type BillStatus = "open" | "partial" | "paid" | "void";
export const BILL_STATUSES = ["open", "partial", "paid", "void"] as const;

export type BillRecord = BillRow & {
  vendorName: string;
  // In cents.
  paid: number;
  lines: Array<
    BillLineRow & {
      // The expense as it is now: it may have changed since it was billed.
      expense: { id: string; amount: string; status: string; category: ExpenseCategory } | null;
    }
  >;
  payments: Array<{ paymentId: string; paidOn: string; method: BillPaymentMethod; amount: string }>;
};

const paidSql = sql<string>`coalesce((select sum(a.amount) from bill_payment_application a
  join bill_payment p on p.id = a.payment_id where a.bill_id = ${bill}.id and p.voided_at is null), 0)`;

async function whole(db: Read, rows: BillRow[]): Promise<BillRecord[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const lines = await db
    .select({
      l: billLine,
      amount: expense.amount,
      status: expense.status,
      category: expense.category,
    })
    .from(billLine)
    .leftJoin(expense, eq(expense.id, billLine.expenseId))
    .where(inArray(billLine.billId, ids))
    .orderBy(asc(billLine.billId), asc(billLine.position));
  const payments = await db
    .select({
      billId: billPaymentApplication.billId,
      amount: billPaymentApplication.amount,
      paymentId: billPayment.id,
      paidOn: billPayment.paidOn,
      method: billPayment.method,
    })
    .from(billPaymentApplication)
    .innerJoin(billPayment, eq(billPayment.id, billPaymentApplication.paymentId))
    .where(and(inArray(billPaymentApplication.billId, ids), isNull(billPayment.voidedAt)))
    .orderBy(asc(billPayment.paidOn), asc(billPayment.id));
  const vendors = await db
    .select({ id: vendor.id, name: vendor.name })
    .from(vendor)
    .where(inArray(vendor.id, [...new Set(rows.map((r) => r.vendorId))]));
  return rows.map((r) => {
    const mine = payments.filter((p) => p.billId === r.id);
    return {
      ...r,
      vendorName: vendors.find((v) => v.id === r.vendorId)?.name ?? "",
      paid: sum(mine.map((p) => cents(p.amount))),
      lines: lines
        .filter((x) => x.l.billId === r.id)
        .map((x) => ({
          ...x.l,
          expense:
            x.l.expenseId && x.amount && x.status && x.category
              ? { id: x.l.expenseId, amount: x.amount, status: x.status, category: x.category }
              : null,
        })),
      payments: mine.map(({ billId: _, ...p }) => p),
    };
  });
}

export const billStatus = (b: BillRecord): BillStatus =>
  b.voidedAt ? "void" : b.paid === 0 ? "open" : b.paid < cents(b.total) ? "partial" : "paid";

export async function findBill(db: Read, id: string): Promise<BillRecord | undefined> {
  return (await whole(db, await db.select().from(bill).where(eq(bill.id, id))))[0];
}

export type BillQuery = Paging & {
  before?: string | undefined;
  vendorId?: string | undefined;
  status?: BillStatus | undefined;
  dueBy?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  q?: string | undefined;
};

export async function listBills(db: Read, q: BillQuery): Promise<Listed<BillRecord>> {
  const status: Record<BillStatus, SQL> = {
    void: sql`${bill.voidedAt} is not null`,
    open: sql`${bill.voidedAt} is null and ${paidSql} = 0`,
    partial: sql`${bill.voidedAt} is null and ${paidSql} > 0 and ${paidSql} < ${bill.total}`,
    paid: sql`${bill.voidedAt} is null and ${paidSql} >= ${bill.total}`,
  };
  const filters = and(
    q.vendorId ? eq(bill.vendorId, q.vendorId) : undefined,
    q.status ? status[q.status] : undefined,
    q.dueBy
      ? sql`${bill.dueOn} <= ${q.dueBy}::date and ${bill.voidedAt} is null and ${paidSql} < ${bill.total}`
      : undefined,
    q.from ? gte(bill.billedOn, q.from) : undefined,
    q.to ? lte(bill.billedOn, q.to) : undefined,
    q.q ? or(ilike(bill.billNumber, like(q.q)), ilike(bill.memo, like(q.q))) : undefined,
  );
  const rows = await db
    .select()
    .from(bill)
    .where(and(filters, q.before ? lt(bill.id, q.before) : undefined))
    .orderBy(desc(bill.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: await whole(db, rows), total: await countOf(db, q, bill, filters) };
}

export type BillLineInput = {
  expenseId?: string | undefined;
  accountId?: string | undefined;
  amount?: number | undefined;
  description?: string | null | undefined;
  truckId?: string | null | undefined;
  trailerId?: string | null | undefined;
  tripId?: string | null | undefined;
  loadId?: string | null | undefined;
};
export type BillInput = {
  vendorId: string;
  billNumber: string;
  billedOn: string;
  dueOn?: string | undefined;
  memo?: string | null | undefined;
  documentId?: string | null | undefined;
  lines: BillLineInput[];
};

const ABOUT = { truckId: truck, trailerId: trailer, tripId: trip, loadId: load } as const;

// The lines as they are kept. An expense's line takes its amount and what it
// is about from the expense.
async function lineValues(tx: Tx, from: VendorRow, lines: BillLineInput[], billId?: string) {
  const accounts = lines.flatMap((l, i) => {
    if (l.expenseId) return [];
    const id = l.accountId ?? from.defaultAccountId;
    if (!id) {
      throw linkUnavailable(`lines.${i}.accountId`, "Name an account: the vendor has none of its own");
    }
    return [{ path: `lines.${i}.accountId`, id }];
  });
  await namedAccounts(tx, accounts);
  for (const key of Object.keys(ABOUT) as Array<keyof typeof ABOUT>) {
    const ids = [...new Set(lines.map((l) => l[key]).filter((v): v is string => !!v))];
    if (!ids.length) continue;
    const table = ABOUT[key];
    const found = await tx.select({ id: table.id }).from(table).where(inArray(table.id, ids));
    if (found.length !== ids.length) throw linkUnavailable(`lines.${key}`, `No such record: ${key}`);
  }
  const wanted = lines.map((l) => l.expenseId).filter((v): v is string => !!v);
  const expenses = wanted.length
    ? await tx
        .select()
        .from(expense)
        .where(inArray(expense.id, wanted))
        .orderBy(asc(expense.id))
        .for("update")
    : [];
  const billed = wanted.length
    ? await tx
        .select({ expenseId: billLine.expenseId, billId: billLine.billId })
        .from(billLine)
        .where(and(inArray(billLine.expenseId, wanted), eq(billLine.live, true)))
    : [];
  const onStatement = wanted.length
    ? await tx
        .select({ expenseId: carrierStatementExpense.expenseId })
        .from(carrierStatementExpense)
        .where(
          and(inArray(carrierStatementExpense.expenseId, wanted), eq(carrierStatementExpense.live, true)),
        )
    : [];
  return lines.map((l, i) => {
    if (!l.expenseId) {
      return {
        position: i + 1,
        accountId: (l.accountId ?? from.defaultAccountId) as string,
        amount: dollars(Math.round((l.amount ?? 0) * 100)),
        description: l.description ?? null,
        truckId: l.truckId ?? null,
        trailerId: l.trailerId ?? null,
        tripId: l.tripId ?? null,
        loadId: l.loadId ?? null,
      };
    }
    const e = expenses.find((x) => x.id === l.expenseId);
    const path = `lines.${i}.expenseId`;
    if (!e) throw linkUnavailable(path, "No such expense");
    if (e.paidBy !== "company") throw linkUnavailable(path, "A driver paid that expense, not the company");
    if (e.status !== "approved" && e.status !== "rejected") {
      throw linkUnavailable(path, `That expense is ${e.status}; review it first`);
    }
    if (onStatement.some((s) => s.expenseId === e.id)) {
      throw accountingState("A carrier's statement counts that expense already", { expenseId: e.id });
    }
    if (billed.some((b) => b.expenseId === e.id && b.billId !== billId)) {
      throw accountingState("That expense is on another bill already", { expenseId: e.id });
    }
    return {
      position: i + 1,
      expenseId: e.id,
      expenseOn: e.incurredOn,
      amount: e.amount,
      description: l.description ?? null,
      truckId: e.truckId,
      trailerId: e.trailerId,
      tripId: e.tripId,
      loadId: e.loadId,
    };
  });
}

const totalOf = (lines: Array<{ amount: string }>) => {
  const total = sum(lines.map((l) => cents(l.amount)));
  if (total <= 0)
    throw accountingState("A bill comes to more than zero; enter a credit as a vendor_credit payment");
  return dollars(total);
};

const billTaken = (err: unknown): never => {
  const pg = pgErrorOf(err);
  if (pg?.code === UNIQUE_VIOLATION && pg.constraint === "bill_number_live") {
    throw accountingState("This vendor has a bill with that number already");
  }
  if (pg?.code === UNIQUE_VIOLATION && pg.constraint === "bill_line_expense_live") {
    throw accountingState("One of those expenses is on another bill already");
  }
  throw err;
};

async function refuseUnknownDocument(tx: Tx, id: string | null | undefined) {
  if (!id) return;
  const [d] = await tx.select({ id: document.id }).from(document).where(eq(document.id, id));
  if (!d) throw linkUnavailable("documentId", "No such document");
}

const dueBefore = () => linkUnavailable("dueOn", "A bill is not due before its date");

export async function createBill(tx: Tx, actor: SignedIn, input: BillInput): Promise<BillRecord> {
  await openBook(tx);
  const from = await lockedVendor(tx, input.vendorId);
  if (!from || from.archivedAt) throw linkUnavailable("vendorId", "No such vendor, or it is archived");
  await refuseUnknownDocument(tx, input.documentId);
  const lines = await lineValues(tx, from, input.lines);
  const dueOn = input.dueOn ?? dayAfter(input.billedOn, from.termsDays);
  if (dueOn < input.billedOn) throw dueBefore();
  const [row] = await tx
    .insert(bill)
    .values({
      vendorId: from.id,
      billNumber: input.billNumber,
      billedOn: input.billedOn,
      dueOn,
      total: totalOf(lines),
      memo: input.memo ?? null,
      documentId: input.documentId ?? null,
      createdBy: actor.principalId,
    })
    .returning()
    .catch(billTaken);
  if (!row) throw new Error("bill insert returned no row");
  await tx
    .insert(billLine)
    .values(lines.map((l) => ({ ...l, billId: row.id })))
    .catch(billTaken);
  await emit(tx, actor, BILL_KIND, "created", row.id, {
    vendorId: from.id,
    billNumber: row.billNumber,
    total: Number(row.total),
  });
  return (await findBill(tx, row.id)) as BillRecord;
}

// The bill and its vendor, locked in the order every write here takes them.
async function lockedBill(tx: Tx, id: string): Promise<{ record: BillRecord; from: VendorRow } | undefined> {
  const [found] = await tx.select({ vendorId: bill.vendorId }).from(bill).where(eq(bill.id, id));
  if (!found) return undefined;
  const from = (await lockedVendor(tx, found.vendorId)) as VendorRow;
  await tx.select({ id: bill.id }).from(bill).where(eq(bill.id, id)).for("update");
  return { record: (await findBill(tx, id)) as BillRecord, from };
}

// Its lines are fixed then: each payment, void or not, says what of it paid each.
async function everPaid(tx: Read, id: string): Promise<boolean> {
  const [row] = await tx
    .select({ one: sql`1` })
    .from(billPaymentApplication)
    .where(eq(billPaymentApplication.billId, id))
    .limit(1);
  return row !== undefined;
}

export type BillPatch = Loose<Omit<BillInput, "vendorId">>;

export async function updateBill(
  tx: Tx,
  actor: SignedIn,
  id: string,
  { lines, ...input }: BillPatch,
): Promise<BillRecord | undefined> {
  const locked = await lockedBill(tx, id);
  if (!locked) return undefined;
  const { record: before, from } = locked;
  if (before.voidedAt) throw accountingState("The bill is void; enter it again");
  if (lines && (await everPaid(tx, id))) {
    throw accountingState(
      "A payment was made on this bill; void both and enter the bill again to change its lines",
    );
  }
  if (before.payments.some((p) => p.paidOn < (input.billedOn ?? before.billedOn))) {
    throw accountingState("A bill is not dated after a payment of it");
  }
  await refuseUnknownDocument(tx, input.documentId);
  if ((input.dueOn ?? before.dueOn) < (input.billedOn ?? before.billedOn)) throw dueBefore();
  const values = lines ? await lineValues(tx, from, lines, id) : undefined;
  await tx
    .update(bill)
    .set({ ...defined(input), ...(values ? { total: totalOf(values) } : {}), updatedAt: new Date() })
    .where(eq(bill.id, id))
    .catch(billTaken);
  if (values) {
    await tx.delete(billLine).where(eq(billLine.billId, id));
    await tx
      .insert(billLine)
      .values(values.map((l) => ({ ...l, billId: id })))
      .catch(billTaken);
  }
  const after = (await findBill(tx, id)) as BillRecord;
  const changed = [...changedOf(defined(input), before, after), ...(values ? ["lines"] : [])];
  if (changed.length) {
    await emit(tx, actor, BILL_KIND, "updated", id, changePayload(BILL_KIND, before, after, changed));
  }
  return after;
}

export async function voidBill(
  tx: Tx,
  actor: SignedIn,
  id: string,
  reason: string,
): Promise<BillRecord | undefined> {
  const locked = await lockedBill(tx, id);
  if (!locked) return undefined;
  if (locked.record.voidedAt) throw accountingState("The bill is void already");
  if (locked.record.paid > 0) {
    throw accountingState("Something was paid on this bill; void the payment first");
  }
  await tx
    .update(bill)
    .set({ voidedAt: new Date(), voidedBy: actor.principalId, voidReason: reason, updatedAt: new Date() })
    .where(eq(bill.id, id));
  await tx.update(billLine).set({ live: false }).where(eq(billLine.billId, id));
  await emit(tx, actor, BILL_KIND, "voided", id, { billNumber: locked.record.billNumber, reason });
  return findBill(tx, id);
}

// ---- what the company bought and no bill counts yet ----

export async function unbilledExpenses(
  db: Read,
  q: Paging & { before?: string | undefined; vendor?: string | undefined; to?: string | undefined },
) {
  const filters = and(
    eq(expense.paidBy, "company"),
    inArray(expense.status, ["approved", "rejected"]),
    q.vendor ? ilike(expense.vendor, like(q.vendor)) : undefined,
    q.to ? lte(expense.incurredOn, q.to) : undefined,
    sql`not exists (select 1 from bill_line l where l.expense_id = ${expense}.id and l.live)`,
    sql`not exists (select 1 from carrier_statement_expense c where c.expense_id = ${expense}.id and c.live)`,
  );
  const rows = await db
    .select({
      id: expense.id,
      category: expense.category,
      amount: expense.amount,
      incurredOn: expense.incurredOn,
      vendor: expense.vendor,
      paymentRef: expense.paymentRef,
      truckId: expense.truckId,
    })
    .from(expense)
    .where(and(filters, q.before ? lt(expense.id, q.before) : undefined))
    .orderBy(desc(expense.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows, total: await countOf(db, q, expense, filters) };
}

// ---- payments ----

export type BillPaymentRecord = BillPaymentRow & {
  vendorName: string;
  applications: Array<{ billId: string; billNumber: string; amount: string }>;
};

async function wholePayments(db: Read, rows: BillPaymentRow[]): Promise<BillPaymentRecord[]> {
  if (!rows.length) return [];
  const applications = await db
    .select({
      paymentId: billPaymentApplication.paymentId,
      billId: bill.id,
      billNumber: bill.billNumber,
      amount: billPaymentApplication.amount,
    })
    .from(billPaymentApplication)
    .innerJoin(bill, eq(bill.id, billPaymentApplication.billId))
    .where(
      inArray(
        billPaymentApplication.paymentId,
        rows.map((r) => r.id),
      ),
    )
    .orderBy(asc(billPaymentApplication.id));
  const vendors = await db
    .select({ id: vendor.id, name: vendor.name })
    .from(vendor)
    .where(inArray(vendor.id, [...new Set(rows.map((r) => r.vendorId))]));
  return rows.map((r) => ({
    ...r,
    vendorName: vendors.find((v) => v.id === r.vendorId)?.name ?? "",
    applications: applications.filter((a) => a.paymentId === r.id).map(({ paymentId: _, ...a }) => a),
  }));
}

export async function findBillPayment(db: Read, id: string): Promise<BillPaymentRecord | undefined> {
  return (await wholePayments(db, await db.select().from(billPayment).where(eq(billPayment.id, id))))[0];
}

export async function listBillPayments(
  db: Read,
  q: Paging & {
    before?: string | undefined;
    vendorId?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
  },
): Promise<Listed<BillPaymentRecord>> {
  const filters = and(
    q.vendorId ? eq(billPayment.vendorId, q.vendorId) : undefined,
    q.from ? gte(billPayment.paidOn, q.from) : undefined,
    q.to ? lte(billPayment.paidOn, q.to) : undefined,
  );
  const rows = await db
    .select()
    .from(billPayment)
    .where(and(filters, q.before ? lt(billPayment.id, q.before) : undefined))
    .orderBy(desc(billPayment.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: await wholePayments(db, rows), total: await countOf(db, q, billPayment, filters) };
}

export type BillPaymentInput = {
  vendorId: string;
  paidOn: string;
  method: BillPaymentMethod;
  accountId?: string | undefined;
  reference?: string | null | undefined;
  notes?: string | null | undefined;
  applications: Array<{ billId: string; amount?: number | undefined }>;
};

// Pays one or more bills of a vendor. An application with no amount pays what
// is left of its bill.
export async function createBillPayment(
  tx: Tx,
  actor: SignedIn,
  input: BillPaymentInput,
): Promise<BillPaymentRecord> {
  await openBook(tx);
  const to = await lockedVendor(tx, input.vendorId);
  if (!to) throw linkUnavailable("vendorId", "No such vendor");
  if (input.accountId) {
    const [account] = await namedAccounts(tx, [{ path: "accountId", id: input.accountId }]);
    if (input.method !== "vendor_credit" && account?.type !== "asset" && account?.type !== "liability") {
      throw accountingState("A payment comes from a bank or card account (an asset or a liability)");
    }
  } else if (input.method === "vendor_credit") {
    throw linkUnavailable("accountId", "Name the account the credit takes back, such as Parts");
  }
  const ids = input.applications.map((a) => a.billId);
  await tx
    .select({ id: bill.id })
    .from(bill)
    .where(inArray(bill.id, ids))
    .orderBy(asc(bill.id))
    .for("update");
  const bills = await whole(tx, await tx.select().from(bill).where(inArray(bill.id, ids)));
  const live = await tx
    .select({ billId: billPaymentApplication.billId, shares: billPaymentApplication.shares })
    .from(billPaymentApplication)
    .innerJoin(billPayment, eq(billPayment.id, billPaymentApplication.paymentId))
    .where(and(inArray(billPaymentApplication.billId, ids), isNull(billPayment.voidedAt)));
  const applications = input.applications.map((a, i) => {
    const b = bills.find((x) => x.id === a.billId);
    if (!b || b.vendorId !== to.id) {
      throw linkUnavailable(`applications.${i}.billId`, "This vendor has no such bill");
    }
    if (b.voidedAt) throw accountingState(`Bill ${b.billNumber} is void`);
    if (input.paidOn < b.billedOn) {
      throw accountingState(
        `Bill ${b.billNumber} is dated ${b.billedOn}; a payment of it is not dated before that`,
      );
    }
    const left = cents(b.total) - b.paid;
    const n = a.amount === undefined ? left : Math.round(a.amount * 100);
    if (left <= 0) throw accountingState(`Bill ${b.billNumber} is paid already`);
    if (n > left) {
      throw accountingState(`Bill ${b.billNumber} has $${dollars(left)} left to pay`, {
        billId: b.id,
        left: left / 100,
      });
    }
    // Up to the cent, so that a bill paid in full has every line paid in full.
    const before = live.filter((x) => x.billId === b.id);
    const shares = prorate(
      b.paid + n,
      b.lines.map((l) => cents(l.amount)),
    ).map((c, j) => c - sum(before.map((x) => x.shares[j] ?? 0)));
    return { billId: b.id, amount: n, shares };
  });
  const [row] = await tx
    .insert(billPayment)
    .values({
      vendorId: to.id,
      paidOn: input.paidOn,
      method: input.method,
      accountId: input.accountId ?? null,
      reference: input.reference ?? null,
      amount: dollars(sum(applications.map((a) => a.amount))),
      notes: input.notes ?? null,
      createdBy: actor.principalId,
    })
    .returning();
  if (!row) throw new Error("bill_payment insert returned no row");
  await tx
    .insert(billPaymentApplication)
    .values(applications.map((a) => ({ ...a, paymentId: row.id, amount: dollars(a.amount) })));
  await emit(tx, actor, BILL_PAYMENT_KIND, "created", row.id, {
    vendorId: to.id,
    amount: Number(row.amount),
    billIds: applications.map((a) => a.billId),
  });
  return (await findBillPayment(tx, row.id)) as BillPaymentRecord;
}

export async function voidBillPayment(
  tx: Tx,
  actor: SignedIn,
  id: string,
  reason: string,
): Promise<BillPaymentRecord> {
  const found = await findBillPayment(tx, id);
  if (!found) throw notFound("Bill payment not found");
  await lockedVendor(tx, found.vendorId);
  const [row] = await tx
    .update(billPayment)
    .set({ voidedAt: new Date(), voidedBy: actor.principalId, voidReason: reason, updatedAt: new Date() })
    .where(and(eq(billPayment.id, id), isNull(billPayment.voidedAt)))
    .returning();
  if (!row) throw accountingState("The payment is void already");
  await emit(tx, actor, BILL_PAYMENT_KIND, "voided", id, { amount: Number(row.amount), reason });
  return (await findBillPayment(tx, id)) as BillPaymentRecord;
}
