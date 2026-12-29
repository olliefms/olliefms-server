import { and, asc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import {
  type AdjustmentReason,
  type CarrierLoadTreatment,
  type CarrierStatementStatus,
  carrierStatement,
  carrierStatementExpense,
  carrierStatementLine,
  carrierStatementLoad,
  customer,
  document,
  type ExpenseCategory,
  expense,
  load,
  payment,
  truck,
} from "../db/schema/index.js";
import { writeEvent } from "../events/journal.js";
import { createExpense, reviewExpense, voidExpense } from "../expenses/store.js";
import { fleetToday } from "../fleet/common.js";
import { pgErrorOf } from "../http/fields.js";
import { containing } from "../http/listFilters.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
import { notFound, Problem } from "../http/problems.js";
import { byDay, naturally, type Place, type SortFields, sortedBy, sorting } from "../http/sorting.js";
import { loadIdsOf as loadsOnInvoice, lockLoads } from "../invoices/store.js";
import { cents } from "../loads/store.js";
import { createPayment, lockInvoices, voidPayment } from "../receivables/store.js";
import {
  invoicesOf,
  type LineRow,
  loadIdsOf,
  type Plan,
  planOf,
  type StatementCheck,
  type StatementRecord,
  type StatementRow,
  sameAccount,
} from "./plan.js";
import { badInput, type LineInput, type ReadLine, readLines } from "./read.js";

// Every write to a carrier's statement (docs/design/carrier-statements.md,
// docs/STATE_MACHINES.md). A draft changes nothing else. Recording it makes
// one payment (for the invoices it pays and the credit it leaves) and an
// approved expense for each cost not entered already, all in one transaction;
// voiding takes the same back. A recorded one's figures never change.
//
// Lock order: STATEMENT_LOCK (recording and voiding only, one at a time in a
// company, for either may rewrite another statement's opening), the statement,
// then as receivables: loads, invoices, payment; then expenses.

export const CARRIER_STATEMENT_KIND = "carrier_statement" as const;
const UNIQUE_VIOLATION = "23505";

const dollars = (n: number) => (n / 100).toFixed(2);
const amount = (v: number) => dollars(cents(v));
const optionalAmount = (v: number | null | undefined) => (v === null || v === undefined ? null : amount(v));

export const statementState = (detail: string) =>
  new Problem(409, "carrier-statement-state", "Conflict", detail);
const unavailable = (path: string, detail: string) =>
  new Problem(422, "link-unavailable", "Unprocessable Content", detail, {
    errors: [{ path, message: detail }],
  });

export type LoadChoice = {
  loadId: string;
  treatment: CarrierLoadTreatment;
  reason?: AdjustmentReason | null | undefined;
  note?: string | null | undefined;
};
export type StatementFields = {
  statementNumber?: string | null | undefined;
  accountRef?: string | null | undefined;
  truckId?: string | null | undefined;
  periodEnd?: string | undefined;
  openingBalance?: number | undefined;
  netPay?: number | undefined;
  closingBalance?: number | undefined;
  paidOn?: string | null | undefined;
  paymentReference?: string | null | undefined;
  escrowBalance?: number | null | undefined;
  ytdEarnings?: number | null | undefined;
  notes?: string | null | undefined;
  documentId?: string | null | undefined;
  historyOnly?: boolean | undefined;
  lines?: LineInput[] | undefined;
  loads?: LoadChoice[] | undefined;
};
export type StatementInput = StatementFields & { customerId: string; periodEnd: string; netPay: number };

// What may still change once it is recorded: how the money came, and papers.
const STILL_OPEN: ReadonlySet<string> = new Set([
  "paidOn",
  "paymentReference",
  "escrowBalance",
  "ytdEarnings",
  "notes",
  "documentId",
]);

const statementEvent = (
  tx: Tx,
  actor: SignedIn,
  type: "created" | "updated" | "recorded" | "voided" | "deleted",
  s: StatementRow,
  extra: Record<string, unknown> = {},
) =>
  writeEvent(tx, {
    type: `${CARRIER_STATEMENT_KIND}.${type}`,
    entityKind: CARRIER_STATEMENT_KIND,
    entityId: s.id,
    actor,
    payload: {
      customerId: s.customerId,
      statementNumber: s.statementNumber,
      periodEnd: s.periodEnd,
      netPay: Number(s.netPay),
      ...extra,
    },
  });

// ---- reads ----

async function whole(db: Pick<Tx, "select">, rows: Array<StatementRow & { customerName: string }>) {
  const ids = rows.map((r) => r.id);
  if (!ids.length) return [];
  const lines = await db
    .select({ l: carrierStatementLine, loadNumber: load.loadNumber })
    .from(carrierStatementLine)
    .leftJoin(load, eq(load.id, carrierStatementLine.loadId))
    .where(inArray(carrierStatementLine.statementId, ids))
    .orderBy(asc(carrierStatementLine.statementId), asc(carrierStatementLine.position));
  const loads = await db
    .select()
    .from(carrierStatementLoad)
    .where(inArray(carrierStatementLoad.statementId, ids))
    .orderBy(asc(carrierStatementLoad.loadId));
  const costs = await db
    .select()
    .from(carrierStatementExpense)
    .where(inArray(carrierStatementExpense.statementId, ids))
    .orderBy(asc(carrierStatementExpense.id));
  const payments = await db
    .select({ id: payment.id, statementId: payment.carrierStatementId })
    .from(payment)
    .where(inArray(payment.carrierStatementId, ids));
  return rows.map(
    (r): StatementRecord => ({
      ...r,
      lines: lines.filter((x) => x.l.statementId === r.id).map((x) => ({ ...x.l, loadNumber: x.loadNumber })),
      loads: loads.filter((x) => x.statementId === r.id),
      costs: costs.filter((x) => x.statementId === r.id),
      paymentId: payments.find((p) => p.statementId === r.id)?.id ?? null,
    }),
  );
}

export async function findStatement(
  db: Pick<Tx, "select">,
  id: string,
): Promise<StatementRecord | undefined> {
  const [row] = await db
    .select({ s: carrierStatement, customerName: customer.name })
    .from(carrierStatement)
    .innerJoin(customer, eq(customer.id, carrierStatement.customerId))
    .where(eq(carrierStatement.id, id));
  return row && (await whole(db, [{ ...row.s, customerName: row.customerName }]))[0];
}
const mustFind = async (tx: Tx, id: string) => (await findStatement(tx, id)) as StatementRecord;

export type StatementDetail = { record: StatementRecord; plan: Plan };
export async function detailOf(db: Pick<Tx, "select" | "execute">, record: StatementRecord) {
  return { record, plan: await planOf(db, record, await fleetToday(db, new Date())) };
}

export const STATEMENT_SORTS = ["periodEnd", "customerName", "netPay"] as const;
const SORTS: SortFields<(typeof STATEMENT_SORTS)[number]> = {
  periodEnd: [byDay(carrierStatement.periodEnd)],
  customerName: [naturally(customer.name)],
  netPay: [{ kind: "number", by: sql`${carrierStatement.netPay}` }],
};

export async function listStatements(
  db: Pick<Tx, "select">,
  q: Paging &
    Place & {
      customerId?: string | undefined;
      truckId?: string | undefined;
      loadId?: string | undefined;
      status?: CarrierStatementStatus[] | undefined;
      periodFrom?: string | undefined;
      periodTo?: string | undefined;
      unpaid?: boolean | undefined;
      q?: string | undefined;
    },
): Promise<Listed<StatementRecord>> {
  const filters = and(
    q.customerId ? eq(carrierStatement.customerId, q.customerId) : undefined,
    q.truckId ? eq(carrierStatement.truckId, q.truckId) : undefined,
    q.status?.length ? inArray(carrierStatement.status, q.status) : undefined,
    q.periodFrom ? gte(carrierStatement.periodEnd, q.periodFrom) : undefined,
    q.periodTo ? lte(carrierStatement.periodEnd, q.periodTo) : undefined,
    q.unpaid
      ? sql`${carrierStatement.paidOn} is null and ${carrierStatement.netPay} > 0 and ${carrierStatement.status} = 'recorded'
          and not ${carrierStatement.historyOnly}`
      : undefined,
    q.loadId
      ? sql`exists (select 1 from carrier_statement_line l where l.statement_id = ${carrierStatement}.id and l.load_id = ${q.loadId})`
      : undefined,
    q.q
      ? sql`(${carrierStatement.statementNumber} ilike ${containing(q.q)} or ${carrierStatement.paymentReference} ilike ${containing(q.q)}
          or exists (select 1 from carrier_statement_line l where l.statement_id = ${carrierStatement}.id
            and (l.freight_bill ilike ${containing(q.q)} or l.description ilike ${containing(q.q)})))`
      : undefined,
  );
  const { after, by, key } = sorting(carrierStatement.id, SORTS, q);
  const rows = await db
    .select({ s: carrierStatement, customerName: customer.name, key })
    .from(carrierStatement)
    .innerJoin(customer, eq(customer.id, carrierStatement.customerId))
    .where(and(filters, after))
    .orderBy(...by)
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return {
    rows: await whole(
      db,
      rows.map((r) => ({ ...r.s, customerName: r.customerName })),
    ),
    total: await countOf(db, q, carrierStatement, filters),
    ...sortedBy(q, rows),
  };
}

// ---- drafts ----

async function refuseUnknown(tx: Tx, input: StatementFields, today: string) {
  if (input.documentId) {
    const [d] = await tx.select({ id: document.id }).from(document).where(eq(document.id, input.documentId));
    if (!d) throw unavailable("documentId", "No such document");
  }
  const trucks = [
    ...new Set([input.truckId, ...(input.lines ?? []).map((l) => l.truckId)].filter((v): v is string => !!v)),
  ];
  if (trucks.length) {
    const found = await tx.select({ id: truck.id }).from(truck).where(inArray(truck.id, trucks));
    if (found.length !== trucks.length) throw unavailable("truckId", "No such truck");
  }
  if (input.paidOn && input.paidOn > today) throw badInput("paidOn", "a payment is not dated in the future");
}

const headerOf = (input: StatementFields) => ({
  ...(input.statementNumber === undefined ? {} : { statementNumber: input.statementNumber }),
  ...(input.accountRef === undefined ? {} : { accountRef: input.accountRef }),
  ...(input.truckId === undefined ? {} : { truckId: input.truckId }),
  ...(input.periodEnd === undefined ? {} : { periodEnd: input.periodEnd }),
  ...(input.openingBalance === undefined ? {} : { openingBalance: amount(input.openingBalance) }),
  ...(input.netPay === undefined ? {} : { netPay: amount(input.netPay) }),
  ...(input.closingBalance === undefined ? {} : { closingBalance: amount(input.closingBalance) }),
  ...(input.paidOn === undefined ? {} : { paidOn: input.paidOn }),
  ...(input.paymentReference === undefined ? {} : { paymentReference: input.paymentReference }),
  ...(input.escrowBalance === undefined ? {} : { escrowBalance: optionalAmount(input.escrowBalance) }),
  ...(input.ytdEarnings === undefined ? {} : { ytdEarnings: optionalAmount(input.ytdEarnings) }),
  ...(input.notes === undefined ? {} : { notes: input.notes }),
  ...(input.documentId === undefined ? {} : { documentId: input.documentId }),
  ...(input.historyOnly === undefined ? {} : { historyOnly: input.historyOnly }),
});

async function writeLines(tx: Tx, statementId: string, lines: ReadLine[]) {
  await tx.delete(carrierStatementLine).where(eq(carrierStatementLine.statementId, statementId));
  if (!lines.length) return;
  const kept = await tx
    .insert(carrierStatementLine)
    .values(
      lines.map((l, i) => ({
        statementId,
        position: i + 1,
        kind: l.kind,
        category: l.category,
        categorySource: l.categorySource,
        description: l.description,
        amount: amount(l.amount),
        occurredOn: l.occurredOn,
        freightBill: l.freightBill,
        loadId: l.loadId,
        truckId: l.truckId,
        gross: optionalAmount(l.gross),
        percent: l.percent === null ? null : l.percent.toFixed(3),
        originalBalance: optionalAmount(l.originalBalance),
        remainingBalance: optionalAmount(l.remainingBalance),
      })),
    )
    .returning({ id: carrierStatementLine.id, position: carrierStatementLine.position });
  const named = lines.flatMap((l, i) => l.expenseIds.map((expenseId) => ({ expenseId, i })));
  if (!named.length) return;
  const ids = named.map((n) => n.expenseId);
  const twice = named.find((n, k) => ids.indexOf(n.expenseId) !== k);
  if (twice) throw badInput(`lines.${twice.i}.expenseIds`, "an expense goes on one line only");
  const found = await tx.select().from(expense).where(inArray(expense.id, ids));
  await tx.insert(carrierStatementExpense).values(
    named.map(({ expenseId, i }) => {
      const e = found.find((x) => x.id === expenseId);
      const path = `lines.${i}.expenseIds`;
      if (!e) throw unavailable(path, "No such expense");
      if (e.paidBy !== "company") throw unavailable(path, "A driver paid that expense, not the company");
      if (e.status !== "approved" && e.status !== "rejected") {
        throw unavailable(path, `That expense is ${e.status}; review it first`);
      }
      if (lines[i]?.kind !== "deduction" || (lines[i]?.amount ?? 0) > 0) {
        throw badInput(path, "only money taken off is for an expense");
      }
      return {
        statementId,
        lineId: kept.find((k) => k.position === i + 1)?.id as string,
        expenseId,
        amount: e.amount,
        expenseOn: e.incurredOn,
      };
    }),
  );
}

async function writeChoices(tx: Tx, statementId: string, choices: LoadChoice[], onLines: Set<string>) {
  await tx.delete(carrierStatementLoad).where(eq(carrierStatementLoad.statementId, statementId));
  if (!choices.length) return;
  for (const [i, c] of choices.entries()) {
    if (!onLines.has(c.loadId)) throw badInput(`loads.${i}.loadId`, "no earning on the statement names it");
    if (choices.findIndex((x) => x.loadId === c.loadId) !== i) {
      throw badInput(`loads.${i}.loadId`, "chosen twice");
    }
    if (c.treatment === "settle" && c.reason === "other" && !c.note) {
      throw badInput(`loads.${i}.note`, "reason other needs a note");
    }
  }
  await tx.insert(carrierStatementLoad).values(
    choices.map((c) => ({
      statementId,
      loadId: c.loadId,
      treatment: c.treatment,
      reason: c.reason ?? null,
      note: c.note ?? null,
    })),
  );
}

const once = (err: unknown): never => {
  const pg = pgErrorOf(err);
  if (pg.code === UNIQUE_VIOLATION && pg.constraint === "carrier_statement_once") {
    throw new Problem(
      409,
      "carrier-statement-exists",
      "Conflict",
      "This carrier's statement for that day, account and number is here already",
    );
  }
  throw err;
};

export async function createStatement(
  tx: Tx,
  actor: SignedIn,
  input: StatementInput,
): Promise<StatementRecord> {
  const [c] = await tx.select({ id: customer.id }).from(customer).where(eq(customer.id, input.customerId));
  if (!c) throw notFound("Customer not found");
  await refuseUnknown(tx, input, await fleetToday(tx, new Date()));
  const lines = await readLines(tx, input.customerId, input.lines ?? []);
  const [row] = await tx
    .insert(carrierStatement)
    .values({
      ...headerOf(input),
      customerId: input.customerId,
      periodEnd: input.periodEnd,
      netPay: amount(input.netPay),
      createdBy: actor.principalId,
    })
    .returning()
    .catch(once);
  if (!row) throw new Error("carrier_statement insert returned nothing");
  await writeLines(tx, row.id, lines);
  await writeChoices(tx, row.id, input.loads ?? [], earningLoads(lines));
  statementEvent(tx, actor, "created", row);
  return mustFind(tx, row.id);
}

const earningLoads = (lines: Array<Pick<ReadLine, "kind" | "loadId">>) =>
  new Set(lines.flatMap((l) => (l.kind === "earning" && l.loadId ? [l.loadId] : [])));

async function lockStatement(tx: Tx, id: string) {
  const [row] = await tx.select().from(carrierStatement).where(eq(carrierStatement.id, id)).for("update");
  return row;
}

export async function updateStatement(
  tx: Tx,
  actor: SignedIn,
  id: string,
  input: StatementFields,
): Promise<StatementRecord | undefined> {
  const before = await lockStatement(tx, id);
  if (!before) return undefined;
  const given = Object.keys(input).filter((k) => input[k as keyof StatementFields] !== undefined);
  if (before.status === "void") throw statementState("A voided statement doesn't change");
  if (before.status === "recorded") {
    const fixed = given.filter((k) => !STILL_OPEN.has(k));
    if (fixed.length) {
      throw statementState(`The statement is recorded: void it to change ${fixed.join(", ")}`);
    }
  }
  await refuseUnknown(tx, input, await fleetToday(tx, new Date()));
  if (given.length) {
    await tx
      .update(carrierStatement)
      .set({ ...headerOf(input), updatedAt: new Date() })
      .where(eq(carrierStatement.id, id))
      .catch(once);
  }
  if (input.paidOn !== undefined && before.status === "recorded") {
    // On the cash basis its payment and the expenses it made count from that
    // day too: the triggers have them posted again.
    await tx.execute(sql`update payment set received_on = received_on where carrier_statement_id = ${id}`);
    await tx.execute(sql`update expense e set amount = e.amount from carrier_statement_expense c
      where c.expense_id = e.id and c.statement_id = ${id} and c.made and c.live`);
  }
  if (input.lines) {
    const lines = await readLines(tx, before.customerId, input.lines);
    await writeLines(tx, id, lines);
    if (!input.loads) {
      // A choice for a load no longer on it goes with the load.
      const on = [...earningLoads(lines)];
      await tx
        .delete(carrierStatementLoad)
        .where(
          and(
            eq(carrierStatementLoad.statementId, id),
            sql`not (${carrierStatementLoad.loadId} = any(${sql.param(on)}::uuid[]))`,
          ),
        );
    }
  }
  if (input.loads) {
    const now = await mustFind(tx, id);
    await writeChoices(tx, id, input.loads, new Set(loadIdsOf(now.lines)));
  }
  const after = await mustFind(tx, id);
  if (given.length) statementEvent(tx, actor, "updated", after, { changed: given });
  return after;
}

// Only a draft is deleted: nothing came of it.
export async function deleteStatement(tx: Tx, actor: SignedIn, id: string): Promise<boolean> {
  const row = await lockStatement(tx, id);
  if (!row) return false;
  if (row.status !== "draft") throw statementState("Only a draft is deleted; void a recorded statement");
  await tx.delete(carrierStatement).where(eq(carrierStatement.id, id));
  statementEvent(tx, actor, "deleted", row);
  return true;
}

// ---- recording ----

const STATEMENT_LOCK = 0x6f6c6c6373;

const blocked = (checks: StatementCheck[]) =>
  new Problem(
    409,
    "carrier-statement-blocked",
    "Conflict",
    `The statement can't be recorded yet: ${[...new Set(checks.map((c) => c.code))].join(", ")}`,
    { checks: checks.map((c) => ({ ...c, amount: c.amount === null ? null : c.amount / 100 })) },
  );

export async function recordStatement(
  tx: Tx,
  actor: SignedIn,
  id: string,
  now = new Date(),
): Promise<StatementRecord | undefined> {
  await lockForTenant(tx, STATEMENT_LOCK);
  const row = await lockStatement(tx, id);
  if (!row) return undefined;
  if (row.status !== "draft") throw statementState(`The statement is ${row.status} already`);
  const record = await mustFind(tx, id);
  const loadIds = loadIdsOf(record.lines);
  if (!row.historyOnly) {
    // Every load of every invoice touched, before any invoice.
    const invoiceIds = [...new Set((await invoicesOf(tx, loadIds)).map((i) => i.id))];
    const all = new Set(loadIds);
    for (const i of invoiceIds) for (const l of await loadsOnInvoice(tx, i)) all.add(l);
    await lockLoads(tx, [...all]);
    await lockInvoices(tx, invoiceIds);
    const named = record.costs.flatMap((c) => (c.expenseId ? [c.expenseId] : []));
    if (named.length) {
      await tx
        .select({ id: expense.id })
        .from(expense)
        .where(inArray(expense.id, named))
        .orderBy(asc(expense.id))
        .for("update");
    }
  }
  const today = await fleetToday(tx, now);
  const plan = await planOf(tx, record, today);
  const stops = plan.checks.filter((c) => c.blocks);
  if (stops.length) throw blocked(stops);
  if (!row.historyOnly) {
    await payInvoices(tx, actor, record, plan);
    await countCosts(tx, actor, record, plan, now);
  }
  await tx
    .update(carrierStatement)
    .set({ recordedAt: now, recordedBy: actor.principalId, updatedAt: now })
    .where(eq(carrierStatement.id, id));
  await relinkOpenings(tx, row);
  const after = await mustFind(tx, id);
  statementEvent(tx, actor, "recorded", after, { historyOnly: row.historyOnly });
  return after;
}

const nameOf = (s: StatementRow) =>
  `${s.statementNumber ? `statement ${s.statementNumber}` : "statement"} of ${s.periodEnd}`;

// The part of the statement that pays invoices, or waits for one on account,
// as one payment; and what became of each load's money.
async function payInvoices(tx: Tx, actor: SignedIn, d: StatementRecord, plan: Plan) {
  const applied = new Map<string, number>();
  for (const l of plan.loads) {
    for (const i of l.invoices) {
      if (i.applied) applied.set(i.invoiceId, (applied.get(i.invoiceId) ?? 0) + i.applied);
    }
  }
  const total = plan.loads.reduce((n, l) => n + l.applied + l.onAccount, 0);
  const adjustments = plan.loads.flatMap((l) =>
    l.invoices
      .filter((i) => i.shortPaid > 0)
      .map((i) => ({
        invoiceId: i.invoiceId,
        kind: "short_pay" as const,
        reason: l.reason ?? ("rate_dispute" as const),
        note: l.note,
        amount: i.shortPaid / 100,
      })),
  );
  if (total > 0) {
    await createPayment(
      tx,
      actor,
      {
        customerId: d.customerId,
        method: "other",
        reference: d.statementNumber ?? nameOf(d),
        receivedOn: d.periodEnd,
        amount: total / 100,
        documentId: d.documentId,
        applications: [...applied].map(([invoiceId, n]) => ({ invoiceId, amount: n / 100 })),
        adjustments,
      },
      { carrierStatementId: d.id },
    );
  }
  if (!plan.loads.length) return;
  const values = plan.loads.map((l) => ({
    statementId: d.id,
    loadId: l.loadId,
    treatment: l.treatment as CarrierLoadTreatment,
    reason: l.reason,
    note: l.note,
    applied: dollars(l.applied),
    onAccount: dollars(l.onAccount),
    shortPaid: dollars(l.shortPaid),
    extra: dollars(l.extra),
    counted: dollars(l.counted),
  }));
  await tx.delete(carrierStatementLoad).where(eq(carrierStatementLoad.statementId, d.id));
  await tx.insert(carrierStatementLoad).values(values);
}

// Each cost not entered already becomes an approved expense of the company's;
// those named are counted by this statement from now on.
async function countCosts(tx: Tx, actor: SignedIn, d: StatementRecord, plan: Plan, now: Date) {
  const expenseOn = (l: LineRow) => (l.occurredOn && l.occurredOn < d.periodEnd ? l.occurredOn : d.periodEnd);
  for (const { line, amount: n } of plan.toMake) {
    const made = await createExpense(
      tx,
      { actor, ownDriverId: null, mayAttach: async () => false },
      {
        category: line.category as ExpenseCategory,
        amount: n / 100,
        incurredOn: expenseOn(line),
        vendor: d.customerName,
        notes: `${line.description} (${nameOf(d)})`,
        paidBy: "company",
        chargeTo: "fleet",
        truckId: line.truckId ?? d.truckId,
        loadId: line.loadId,
        externalRef: `carrier-statement:${line.id}`,
      },
      now,
    );
    await reviewExpense(tx, actor, made.id, { decision: "approve" }, now);
    await tx.insert(carrierStatementExpense).values({
      statementId: d.id,
      lineId: line.id,
      expenseId: made.id,
      made: true,
      amount: made.amount,
      expenseOn: made.incurredOn,
    });
  }
  // As they are now: one named on a draft may have been corrected since.
  await tx.execute(sql`update carrier_statement_expense c
    set live = true, amount = e.amount, expense_on = e.incurred_on
    from expense e where e.id = c.expense_id and c.statement_id = ${d.id}`);
}

// What each recorded statement of this account opened with that the one before
// it didn't carry over: for the books, money from before them. Recording or
// voiding one changes it for the next.
async function relinkOpenings(tx: Tx, of: Pick<StatementRow, "customerId" | "accountRef">) {
  await tx.execute(sql`
    with chain as (
      select s.id, s.opening_balance - coalesce(lag(s.closing_balance)
        over (order by s.period_end, s.statement_number nulls first, s.id), 0) as adjustment
      from carrier_statement s
      where ${sameAccount(of)} and s.status = 'recorded' and not s.history_only
    )
    update carrier_statement s set opening_adjustment = c.adjustment, updated_at = now()
    from chain c where c.id = s.id and s.opening_adjustment <> c.adjustment`);
}

// Take back all a recorded statement did: its payment, and the expenses it
// made. Those it only named are free to go on another.
export async function voidStatement(
  tx: Tx,
  actor: SignedIn,
  id: string,
  reason: string,
  now = new Date(),
): Promise<StatementRecord | undefined> {
  await lockForTenant(tx, STATEMENT_LOCK);
  const row = await lockStatement(tx, id);
  if (!row) return undefined;
  if (row.status === "void") return mustFind(tx, id);
  if (row.status === "draft") throw statementState("A draft is deleted, not voided");
  const record = await mustFind(tx, id);
  await tx
    .update(carrierStatement)
    .set({ voidedAt: now, voidedBy: actor.principalId, voidReason: reason, updatedAt: now })
    .where(eq(carrierStatement.id, id));
  const why = `Carrier ${nameOf(row)} voided: ${reason}`.slice(0, 500);
  if (record.paymentId) await voidPayment(tx, actor, record.paymentId, why, now, { withStatement: true });
  await tx
    .update(carrierStatementExpense)
    .set({ live: false })
    .where(eq(carrierStatementExpense.statementId, id));
  const made = record.costs.flatMap((c) => (c.made && c.expenseId ? [c.expenseId] : [])).sort();
  for (const expenseId of made) await voidExpense(tx, actor, expenseId, why, now);
  await relinkOpenings(tx, row);
  const after = await mustFind(tx, id);
  statementEvent(tx, actor, "voided", after, { reason });
  return after;
}
