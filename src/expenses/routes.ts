import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { currentAuthority } from "../core/auth/authority.js";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { covers, SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import {
  EXPENSE_CATEGORIES,
  EXPENSE_CHARGE_TO,
  EXPENSE_PAYERS,
  EXPENSE_SOURCES,
  EXPENSE_STATUSES,
  FUEL_TYPES,
  FUEL_UNITS,
  SETTLEMENT_PAY_METHODS,
} from "../db/schema/index.js";
import { findDocument } from "../documents/store.js";
import { caller, IDEMPOTENT, idField, idOf, keyResponses, optionalLine, regionCode } from "../fleet/http.js";
import { multiLine, problemResponse, singleLine } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page, pageSchema } from "../http/pagination.js";
import { forbidden, insufficientScope, notFound } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { canReadDocument } from "../policy/documents.js";
import {
  canReadExpense,
  canWriteExpense,
  expenseListFilter,
  mayAskOwed,
  mayDeleteExpense,
  mayReview,
  OFFICE_FIELDS,
  ownDriverOf,
  presentExpense,
  presentWrittenExpense,
} from "../policy/expenses.js";
import {
  createExpense,
  deleteExpense,
  type ExpenseFields,
  type ExpenseRecord,
  type ExpenseWriter,
  expenseTotals,
  findExpense,
  listExpenses,
  resubmitExpense,
  reviewExpense,
  TOTAL_GROUPS,
  updateExpense,
  voidExpense,
} from "./store.js";

// Expenses over HTTP (decisions E1-E13): record, list, total, edit, review,
// resubmit, void, delete. Receipts are R24 documents named by id.

const MAX_AMOUNT = 1_000_000;
const twoPlaces = (n: number) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6;
const amount = z
  .number()
  .positive()
  .max(MAX_AMOUNT)
  .refine(twoPlaces, "at most two decimal places")
  .openapi({ description: "US dollars", example: 412.37 });
const day = (description: string) =>
  z
    .string()
    .date()
    .openapi({ description: `${description}, YYYY-MM-DD` });

const PayEffect = z
  .object({ kind: z.enum(["reimburse", "deduct"]), amount: z.number() })
  .nullable()
  .openapi("ExpensePayEffect");

const WRITE_ONLY =
  "Left out only in the answer to a write, for a caller who may write the expense but not read it";

const Expense = z
  .object({
    id: z.string(),
    category: z.enum(EXPENSE_CATEGORIES),
    status: z.enum(EXPENSE_STATUSES),
    disposition: z
      .enum(["approved", "partial", "rejected"])
      .nullable()
      .openapi({ description: "partial: approved for less than the amount. Null until reviewed, or voided" }),
    amount: z.number(),
    approvedAmount: z.number().nullable(),
    incurredOn: z.string(),
    incurredAt: z.string().datetime().nullable(),
    vendor: z.string().nullable(),
    notes: z.string().nullable(),
    paidBy: z.enum(EXPENSE_PAYERS),
    paymentRef: z.string().nullable(),
    // What the server may fill in is left out for who writes and may not read (policy/expenses.ts).
    chargeTo: z.enum(EXPENSE_CHARGE_TO).optional().openapi({ description: WRITE_ONLY }),
    billable: z.boolean(),
    driverId: z.string().nullable(),
    truckId: z.string().nullable().optional().openapi({ description: WRITE_ONLY }),
    trailerId: z.string().nullable().optional().openapi({ description: WRITE_ONLY }),
    tripId: z.string().nullable().optional().openapi({ description: WRITE_ONLY }),
    loadId: z.string().nullable(),
    maintenanceId: z.string().nullable().openapi({ description: "The maintenance record it pays for" }),
    jurisdiction: z.string().nullable(),
    fuelType: z.enum(FUEL_TYPES).nullable(),
    quantity: z.number().nullable(),
    unit: z.enum(FUEL_UNITS).nullable(),
    unitPrice: z.number().nullable(),
    odometer: z.number().int().nullable(),
    source: z.enum(EXPENSE_SOURCES),
    externalRef: z.string().nullable(),
    documentIds: z.array(z.string()).openapi({ description: "The receipts: documents linked to it" }),
    review: z
      .object({ reviewedAt: z.string().datetime(), reviewedBy: z.string(), note: z.string().nullable() })
      .nullable(),
    resubmission: z
      .object({
        resubmittedAt: z.string().datetime(),
        resubmittedBy: z.string(),
        note: z.string().nullable().openapi({ description: "What they told the reviewer" }),
        rejectionNote: z.string().nullable().openapi({ description: "Why it had been rejected" }),
      })
      .nullable()
      .openapi({
        description:
          "The last time it was sent back for review after a rejection, by the resubmit call or by an edit. " +
          "Stays through later reviews. Null: never resubmitted, or moved to another driver since",
      }),
    documentsWaived: z
      .object({ reason: z.string() })
      .nullable()
      .openapi({ description: "Reviewed with a pay effect but no receipt, and why" }),
    voided: z
      .object({ reason: z.string(), voidedAt: z.string().datetime(), voidedBy: z.string() })
      .nullable(),
    payEffect: PayEffect.optional().openapi({
      description:
        "What it does to the driver's pay: reimburse or deduct, and how much. With pay:read, or the driver's own",
    }),
    reimbursement: z
      .object({
        id: z.string().openapi({ description: "The payment, which may cover other expenses too" }),
        paidOn: z.string(),
        method: z.enum(SETTLEMENT_PAY_METHODS),
        reference: z.string().nullable(),
        amount: z.number().openapi({ description: "What of the payment was for this expense" }),
      })
      .nullable()
      .optional()
      .openapi({
        description:
          "How the driver was paid back outside a settlement statement; no statement counts the expense while " +
          "this stands. Null: not paid that way. With pay:read or driver-settlements:read, or the driver's own",
      }),
    submittedBy: z.string(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("Expense");

const nullableId = idField.nullable();
const fieldShapes = {
  category: z.enum(EXPENSE_CATEGORIES),
  amount,
  incurredOn: day("The day it was spent. Left out: the day of incurredAt, or today where the fleet is"),
  incurredAt: z
    .string()
    .datetime({ offset: true })
    .nullable()
    .openapi({ description: "When it was spent; picks the trip and truck when those are left out" }),
  vendor: optionalLine(200),
  notes: multiLine(10_000).nullable(),
  paidBy: z
    .enum(EXPENSE_PAYERS)
    .openapi({ description: "company: fleet card, comcheck, check; driver: own money" }),
  paymentRef: optionalLine(64).openapi({ description: "Card last four, comcheck or check number" }),
  chargeTo: z.enum(EXPENSE_CHARGE_TO).openapi({
    description:
      "Who carries the cost. Left out: the driver for an owner-operator or lease-purchase driver (not lumpers or scales), else the fleet. expenses:write only",
  }),
  billable: z
    .boolean()
    .openapi({ description: "To be billed back to the load's customer. expenses:write only" }),
  driverId: nullableId.openapi({
    description: "expenses:write only; a driver writing their own is its driver",
  }),
  truckId: nullableId,
  trailerId: nullableId,
  tripId: nullableId,
  loadId: nullableId.openapi({ description: "expenses:write only" }),
  maintenanceId: nullableId.openapi({
    description:
      "The maintenance record it pays for; the expense must be on its truck or trailer, which fill in when left out. expenses:write only",
  }),
  jurisdiction: regionCode,
  fuelType: z.enum(FUEL_TYPES).nullable(),
  quantity: z.number().positive().max(100_000).nullable(),
  unit: z.enum(FUEL_UNITS).nullable(),
  unitPrice: z.number().positive().max(10_000).nullable(),
  odometer: z.number().int().min(0).max(10_000_000).nullable(),
  externalRef: optionalLine(200).openapi({ description: "An import's transaction id. expenses:write only" }),
  documentIds: z
    .array(idField)
    .max(20)
    .openapi({ description: "The receipts (R24 documents the caller can read); replaces the list" }),
};

const Waive = z
  .object({ reason: singleLine(500) })
  .strict()
  .openapi({ description: "Review with a pay effect but no receipt linked, saying why" });

const ReviewFields = {
  approvedAmount: amount.optional().openapi({
    description: "Approve: the part approved. Left out: all of it. Less than the amount needs a note",
  }),
  note: optionalLine(1000).optional(),
  chargeTo: fieldShapes.chargeTo.optional(),
  billable: fieldShapes.billable.optional(),
  waiveDocuments: Waive.optional(),
};

const CreateBody = z
  .object({
    category: fieldShapes.category,
    amount: fieldShapes.amount,
    paidBy: fieldShapes.paidBy,
    incurredOn: fieldShapes.incurredOn.optional(),
    incurredAt: fieldShapes.incurredAt.optional(),
    vendor: fieldShapes.vendor.optional(),
    notes: fieldShapes.notes.optional(),
    paymentRef: fieldShapes.paymentRef.optional(),
    chargeTo: fieldShapes.chargeTo.optional(),
    billable: fieldShapes.billable.optional(),
    driverId: fieldShapes.driverId.optional(),
    truckId: fieldShapes.truckId.optional(),
    trailerId: fieldShapes.trailerId.optional(),
    tripId: fieldShapes.tripId.optional(),
    loadId: fieldShapes.loadId.optional(),
    maintenanceId: fieldShapes.maintenanceId.optional(),
    jurisdiction: fieldShapes.jurisdiction.optional(),
    fuelType: fieldShapes.fuelType.optional(),
    quantity: fieldShapes.quantity.optional(),
    unit: fieldShapes.unit.optional(),
    unitPrice: fieldShapes.unitPrice.optional(),
    odometer: fieldShapes.odometer.optional(),
    externalRef: fieldShapes.externalRef.optional(),
    documentIds: fieldShapes.documentIds.optional(),
    approve: z.object(ReviewFields).omit({ chargeTo: true, billable: true }).strict().optional().openapi({
      description: "Record it approved at once (a shop invoice the office enters). expenses:review",
    }),
  })
  .strict()
  .openapi("ExpenseCreate");

const PatchBody = z
  .object(
    Object.fromEntries(Object.entries(fieldShapes).map(([k, v]) => [k, v.optional()])) as {
      [K in keyof typeof fieldShapes]: z.ZodOptional<(typeof fieldShapes)[K]>;
    },
  )
  .strict()
  .openapi("ExpensePatch");

const ReviewBody = z
  .object({ decision: z.enum(["approve", "reject"]), ...ReviewFields })
  .strict()
  .openapi("ExpenseReview");

const ResubmitBody = z
  .object({
    note: optionalLine(1000)
      .optional()
      .openapi({ description: "For the reviewer: what was fixed, or why it should stand" }),
  })
  .strict()
  .openapi("ExpenseResubmit");

const VoidBody = z
  .object({ reason: optionalLine(500).pipe(z.string({ message: "a void needs a reason" })) })
  .strict()
  .openapi("ExpenseVoid");

const bool = z
  .enum(["true", "false"])
  .transform((v) => v === "true")
  .optional();
const ListQuery = listParamsSchema.extend({
  status: z.enum(EXPENSE_STATUSES).optional().openapi({ description: "submitted: the review queue" }),
  category: z.enum(EXPENSE_CATEGORIES).optional(),
  driverId: idField.optional(),
  truckId: idField.optional(),
  trailerId: idField.optional(),
  tripId: idField.optional(),
  loadId: idField.optional(),
  maintenanceId: idField.optional(),
  paidBy: z.enum(EXPENSE_PAYERS).optional(),
  chargeTo: z.enum(EXPENSE_CHARGE_TO).optional(),
  billable: bool,
  owedToDriver: z
    .enum(["true"])
    .optional()
    .openapi({
      description:
        "true: what drivers spent for the fleet and are still owed: approved, on no approved statement and not paid " +
        "back outside one. Needs pay:read or driver-settlements:read, except for a driver's own",
    }),
  from: day("Incurred on or after").optional(),
  to: day("Incurred on or before").optional(),
});

const TotalsQuery = z.object({
  from: day("Incurred on or after"),
  to: day("Incurred on or before"),
  groupBy: z.enum(TOTAL_GROUPS).default("category"),
});

const Totals = z
  .object({
    from: z.string(),
    to: z.string(),
    groupBy: z.enum(TOTAL_GROUPS),
    groups: z.array(
      z.object({
        key: z
          .string()
          .nullable()
          .openapi({ description: "The category, or the record's id; null: none named" }),
        count: z.number().int().openapi({ description: "Reviewed expenses (approved or rejected)" }),
        approved: z.number().openapi({ description: "The approved amounts" }),
        byCategory: z.record(z.string(), z.number()),
        reimbursements: z.number().optional().openapi({ description: "Owed to drivers. With pay:read" }),
        deductions: z.number().optional().openapi({ description: "Owed by drivers. With pay:read" }),
      }),
    ),
  })
  .openapi("ExpenseTotals");

const ExpenseId = z.object({ id: z.string() });

const readScopes = [SCOPE.expensesRead, SCOPE.expensesReadSelf] as const;
const writeScopes = [SCOPE.expensesWrite, SCOPE.expensesWriteSelf] as const;
const deleteScopes = [SCOPE.expensesDelete, SCOPE.expensesWrite, SCOPE.expensesWriteSelf] as const;
const scoped = (...scopes: Scope[]) => ({ kind: "scoped", scopes }) as const;
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const answer = (description: string) => ({ description, content: json(Expense) });
const missing = problemResponse("No such expense, or not one the caller may see (not-found)");
const linkProblem = problemResponse(
  "A record or document that does not exist or is not the caller's (link-unavailable), or idempotency-mismatch",
);

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/expenses",
    tags: ["expenses"],
    operationId: "expenses.list",
    summary: "List expenses, oldest first",
    description: "With expenses:read:self, only the caller's own. status=submitted is the review queue.",
    middleware: [requireScope(...readScopes)],
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Expenses",
        content: json(pageSchema(Expense)),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
      403: problemResponse("owedToDriver without a scope for it (insufficient_scope)"),
    },
  }),
  scoped(...readScopes),
);

const totalsRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/expenses/totals",
    tags: ["expenses"],
    operationId: "expenses.totals",
    summary: "Total reviewed expenses over a period, grouped",
    description:
      "Approved amounts by category for each group (category, truck, trailer, trip, driver or load), over " +
      "expenses incurred from `from` to `to` inclusive that are approved or rejected. With pay:read, also " +
      "what drivers are owed (reimbursements) and owe (deductions): until settlements exist, the driver " +
      "grouping is what to pay or take. expenses:read:self totals the caller's own, with its pay effects.",
    middleware: [requireScope(...readScopes)],
    request: { query: TotalsQuery },
    responses: {
      200: { description: "Totals", content: json(Totals) },
      400: problemResponse("A bad period or grouping (validation)"),
    },
  }),
  scoped(...readScopes),
);

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/expenses/{id}",
    tags: ["expenses"],
    operationId: "expenses.get",
    summary: "Read one expense",
    middleware: [requireScope(...readScopes)],
    request: { params: ExpenseId },
    responses: { 200: answer("The expense"), 404: missing },
  }),
  scoped(...readScopes),
);

const createExpenseRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/expenses",
    tags: ["expenses"],
    operationId: "expenses.create",
    summary: "Record an expense",
    description:
      "Submitted for review. A driver (expenses:write:self) records their own: they are its driver, and the " +
      "trip they were on and the truck they sat in fill in when left out and the moment is known (incurredAt, " +
      "or now for an expense dated today); a trip, truck or trailer they name must be theirs around that day. " +
      "driverId, chargeTo, billable, loadId and externalRef need expenses:write. With `approve` and " +
      `expenses:review it is recorded approved. ${IDEMPOTENT}`,
    middleware: [requireScope(...writeScopes)],
    request: { body: { content: json(CreateBody), required: true } },
    responses: {
      201: answer("The new expense"),
      400: problemResponse("An invalid field, a date ahead, or fuel detail on another category (validation)"),
      403: problemResponse("A field or approval the caller may not set (insufficient_scope)"),
      409: problemResponse(
        "externalRef already used (expense-external-ref-taken), approved without a receipt (documents-missing), or idempotency-in-progress",
      ),
      ...keyResponses,
      422: linkProblem,
    },
  }),
  scoped(...writeScopes),
);

const updateRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/expenses/{id}",
    tags: ["expenses"],
    operationId: "expenses.update",
    summary: "Change an expense",
    description:
      "Only the fields given change. Changing anything but notes or documentIds on an approved or rejected " +
      "expense sends it back to submitted and clears the review. A rejected expense that needed only a note " +
      "or a receipt is sent back with POST /v1/expenses/{id}/resubmit. An approved one is changed that way " +
      "only with expenses:review; a driver adds notes and receipts to it. A voided expense is not changed (409 expense-state). " +
      IDEMPOTENT,
    middleware: [requireScope(...writeScopes)],
    request: { params: ExpenseId, body: { content: json(PatchBody), required: true } },
    responses: {
      200: answer("The expense as it is now"),
      400: problemResponse("An invalid field (validation)"),
      403: problemResponse("A field the caller may not set (insufficient_scope)"),
      404: missing,
      409: problemResponse("expense-state, or idempotency-in-progress"),
      ...keyResponses,
      422: linkProblem,
    },
  }),
  scoped(...writeScopes),
);

const reviewRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/expenses/{id}/review",
    tags: ["expenses"],
    operationId: "expenses.review",
    summary: "Approve or reject an expense",
    description:
      "approve: all of it, or approvedAmount of it (a partial approval needs a note). reject: needs a note. " +
      "A reviewed expense can be reviewed again. chargeTo and billable can be set at the same time. A review " +
      "that changes the driver's pay (a reimbursement or a deduction) needs a receipt linked, or " +
      "waiveDocuments with a reason (409 documents-missing). The submitter is notified (expense.reviewed) " +
      `when someone else reviews. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.expensesReview)],
    request: { params: ExpenseId, body: { content: json(ReviewBody), required: true } },
    responses: {
      200: answer("The expense as it is now"),
      400: problemResponse(
        "No note where one is needed, or an approved amount above the amount (validation)",
      ),
      404: missing,
      409: problemResponse("expense-state (voided), documents-missing, or idempotency-in-progress"),
      ...keyResponses,
    },
  }),
  scoped(SCOPE.expensesReview),
);

const resubmitRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/expenses/{id}/resubmit",
    tags: ["expenses"],
    operationId: "expenses.resubmit",
    summary: "Send a rejected expense back for review",
    description:
      "For whoever may change the expense: a driver their own (expenses:write:self), the office any. It is " +
      "submitted again as it stands and its review is cleared; `resubmission` keeps the note given here and " +
      "why it was rejected, for the reviewer. Add the missing receipt first (documentIds on PATCH, or a " +
      `document link). Only a rejected expense (409 expense-state). ${IDEMPOTENT}`,
    middleware: [requireScope(...writeScopes)],
    request: { params: ExpenseId, body: { content: json(ResubmitBody), required: false } },
    responses: {
      200: answer("The expense, submitted again"),
      400: problemResponse("An invalid note (validation)"),
      404: missing,
      409: problemResponse(
        "expense-state (not rejected), settled (an approved statement counts it), accounting-state (a bill names it), or idempotency-in-progress",
      ),
      ...keyResponses,
    },
  }),
  scoped(...writeScopes),
);

const voidRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/expenses/{id}/void",
    tags: ["expenses"],
    operationId: "expenses.void",
    summary: "Void an expense",
    description: `It stays, voided, with no pay effect. A voided expense is left as it is. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.expensesReview)],
    request: { params: ExpenseId, body: { content: json(VoidBody), required: true } },
    responses: {
      200: answer("The expense as it is now"),
      400: problemResponse("No reason (validation)"),
      404: missing,
      409: problemResponse(
        "expense-state (paid back outside a statement), settled, accounting-state, or idempotency-in-progress",
      ),
      ...keyResponses,
    },
  }),
  scoped(SCOPE.expensesReview),
);

const deleteRoute = classifyRoute(
  createRoute({
    method: "delete",
    path: "/v1/expenses/{id}",
    tags: ["expenses"],
    operationId: "expenses.delete",
    summary: "Delete a submitted expense",
    description:
      "expenses:delete deletes any submitted expense; whoever submitted one may withdraw it while it is " +
      "submitted. A reviewed expense is voided instead, also once it was submitted again (409 expense-state). Its receipts stay as documents.",
    middleware: [requireScope(...deleteScopes)],
    request: { params: ExpenseId },
    responses: {
      204: { description: "Deleted" },
      403: problemResponse("Not the caller's to delete (forbidden)"),
      404: missing,
      409: problemResponse("expense-state"),
    },
  }),
  scoped(...deleteScopes),
);

type ExpenseBody = z.infer<typeof Expense>;
const noSuchExpense = () => notFound("Expense not found");

// The caller's authority now, judged first in the write's transaction, needing
// any one of the scopes.
const authorityFor = (deps: AppDeps, c: Context<PrincipalEnv>, p: SignedIn, scopes: readonly Scope[]) => ({
  config: { isolationLevel: "read committed" } as const,
  current: async (tx: Tx) => {
    const current = await currentAuthority(tx, deps.builtin, p);
    if (!scopes.some((s) => covers(current.scopes, s))) {
      throw insufficientScope(scopes[0] as Scope, c.get("scopePrefix"), scopes.slice(1));
    }
    return current;
  },
});

// A writer for the store: who writes, as which driver, and which documents
// they may attach.
function writerOf(c: Context<PrincipalEnv>, current: SignedIn): ExpenseWriter {
  const own = ownDriverOf(current);
  if (own === undefined) throw insufficientScope(SCOPE.expensesWrite, c.get("scopePrefix"));
  return {
    actor: current,
    ownDriverId: own,
    mayAttach: async (tx, documentId) => {
      const doc = await findDocument(tx, documentId);
      return doc !== undefined && (await canReadDocument(tx, current, doc));
    },
  };
}

// A driver writing their own may not set the office's fields.
function refuseOfficeFields(c: Context<PrincipalEnv>, w: ExpenseWriter, input: Record<string, unknown>) {
  if (w.ownDriverId === null) return;
  if (OFFICE_FIELDS.some((f) => input[f] !== undefined)) {
    throw insufficientScope(SCOPE.expensesWrite, c.get("scopePrefix"));
  }
}

const toFields = (input: Record<string, unknown>): ExpenseFields => {
  const { incurredAt, approve: _approve, ...rest } = input;
  return {
    ...(rest as ExpenseFields),
    ...(incurredAt === undefined
      ? {}
      : { incurredAt: incurredAt === null ? null : new Date(incurredAt as string) }),
  };
};

export function mountExpenseRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const run = async (
    c: Context<PrincipalEnv>,
    scopes: readonly Scope[],
    method: string,
    path: string,
    status: 200 | 201,
    work: (tx: Tx, current: SignedIn) => Promise<ExpenseRecord | undefined>,
  ) => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, scopes);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      method,
      path,
      async (tx, current) => {
        const row = await work(tx, current);
        if (!row) throw noSuchExpense();
        return { status, body: presentWrittenExpense(current, row) };
      },
      authority.config,
      authority.current,
    );
    return body as ExpenseBody;
  };
  const pathOf = (c: Context<PrincipalEnv>, id: string | null, suffix = "") =>
    id === null ? c.req.path : `/v1/expenses/${id}${suffix}`;

  // The expense locked by the store, read first to judge reach: one outside
  // it is not there.
  const reachable = async (tx: Tx, current: SignedIn, id: string | null, write: boolean) => {
    if (id === null) return undefined;
    const row = await findExpense(tx, id);
    if (!row || !canReadExpense(current, row)) return undefined;
    if (write && !canWriteExpense(current, row)) return undefined;
    return row;
  };

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const q = c.req.valid("query");
    if (q.owedToDriver && !mayAskOwed(p)) {
      throw insufficientScope(SCOPE.payRead, c.get("scopePrefix"), [SCOPE.driverSettlementsRead]);
    }
    const rows = await listExpenses(deps.db, {
      limit: q.limit,
      offset: q.offset,
      total: q.total,
      ownDriverId: expenseListFilter(p),
      status: q.status,
      category: q.category,
      driverId: q.driverId,
      truckId: q.truckId,
      trailerId: q.trailerId,
      tripId: q.tripId,
      loadId: q.loadId,
      maintenanceId: q.maintenanceId,
      paidBy: q.paidBy,
      chargeTo: q.chargeTo,
      billable: q.billable,
      owedToDriver: q.owedToDriver === "true",
      from: q.from,
      to: q.to,
      ...(q.cursor ? { after: decodeIdCursor(q.cursor).id } : {}),
    });
    const { items, ...more } = page(rows, q.limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((row) => presentExpense(p, row) as ExpenseBody), ...more }, 200);
  });

  app.openapi(totalsRoute, async (c) => {
    const p = caller(c);
    const q = c.req.valid("query");
    const filter = expenseListFilter(p);
    const groups =
      filter === "none"
        ? []
        : await expenseTotals(deps.db, {
            from: q.from,
            to: q.to,
            groupBy: q.groupBy,
            ...(filter ? { ownDriverId: filter } : {}),
          });
    const showPay = filter !== undefined || covers(p.scopes, SCOPE.payRead);
    const dollars = (n: number) => n / 100;
    return c.json(
      {
        from: q.from,
        to: q.to,
        groupBy: q.groupBy,
        groups: groups.map((g) => ({
          key: g.key,
          count: g.count,
          approved: dollars(g.approved),
          byCategory: Object.fromEntries(Object.entries(g.byCategory).map(([k, v]) => [k, dollars(v)])),
          ...(showPay
            ? { reimbursements: dollars(g.reimbursements), deductions: dollars(g.deductions) }
            : {}),
        })),
      },
      200,
    );
  });

  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findExpense(deps.db, id) : undefined;
    if (!row || !canReadExpense(p, row)) throw noSuchExpense();
    return c.json(presentExpense(p, row) as ExpenseBody, 200);
  });

  app.openapi(createExpenseRoute, async (c) => {
    const input = c.req.valid("json");
    const body = await run(c, writeScopes, "POST", "/v1/expenses", 201, async (tx, current) => {
      const w = writerOf(c, current);
      refuseOfficeFields(c, w, input);
      if (input.approve && !mayReview(current))
        throw insufficientScope(SCOPE.expensesReview, c.get("scopePrefix"));
      const created = await createExpense(tx, w, {
        ...toFields(input),
        category: input.category,
        amount: input.amount,
        paidBy: input.paidBy,
      });
      if (!input.approve) return created;
      return reviewExpense(tx, current, created.id, { decision: "approve", ...input.approve });
    });
    return c.json(body, 201);
  });

  app.openapi(updateRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const patch = c.req.valid("json");
    const body = await run(c, writeScopes, "PATCH", pathOf(c, id), 200, async (tx, current) => {
      const before = await reachable(tx, current, id, true);
      if (!before || id === null) return undefined;
      const w = writerOf(c, current);
      refuseOfficeFields(c, w, patch);
      const fields = toFields(patch);
      const reopens = Object.keys(fields).some((k) => k !== "notes" && k !== "documentIds");
      // An approved expense goes back for review only by a reviewer.
      if (before.status === "approved" && reopens && !mayReview(current)) {
        throw insufficientScope(SCOPE.expensesReview, c.get("scopePrefix"));
      }
      const out = await updateExpense(tx, w, id, fields);
      return out?.record;
    });
    return c.json(body, 200);
  });

  app.openapi(reviewRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const body = await run(
      c,
      [SCOPE.expensesReview],
      "POST",
      pathOf(c, id, "/review"),
      200,
      async (tx, current) =>
        (await reachable(tx, current, id, false)) && id !== null
          ? reviewExpense(tx, current, id, input)
          : undefined,
    );
    return c.json(body, 200);
  });

  app.openapi(resubmitRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const { note } = c.req.valid("json") ?? {};
    const body = await run(c, writeScopes, "POST", pathOf(c, id, "/resubmit"), 200, async (tx, current) =>
      (await reachable(tx, current, id, true)) && id !== null
        ? resubmitExpense(tx, current, id, note ?? null)
        : undefined,
    );
    return c.json(body, 200);
  });

  app.openapi(voidRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const { reason } = c.req.valid("json");
    const body = await run(
      c,
      [SCOPE.expensesReview],
      "POST",
      pathOf(c, id, "/void"),
      200,
      async (tx, current) =>
        (await reachable(tx, current, id, false)) && id !== null
          ? voidExpense(tx, current, id, reason)
          : undefined,
    );
    return c.json(body, 200);
  });

  app.openapi(deleteRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const authority = authorityFor(deps, c, p, deleteScopes);
    await deps.db.transaction(async (tx) => {
      const current = await authority.current(tx);
      const row = await reachable(tx, current, id, false);
      if (!row || id === null) throw noSuchExpense();
      if (!mayDeleteExpense(current, row)) {
        throw forbidden("Only expenses:delete, or whoever submitted it, deletes an expense");
      }
      if (!(await deleteExpense(tx, current, id))) throw noSuchExpense();
    }, authority.config);
    return c.body(null, 204);
  });
}
