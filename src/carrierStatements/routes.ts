import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import {
  ADJUSTMENT_REASONS,
  CARRIER_CATEGORY_SOURCES,
  CARRIER_LINE_CATEGORIES,
  CARRIER_LINE_KINDS,
  CARRIER_LOAD_TREATMENTS,
  CARRIER_STATEMENT_STATUSES,
  customer,
} from "../db/schema/index.js";
import {
  authorityFor,
  caller,
  IDEMPOTENT,
  idField,
  idOf,
  keyResponses,
  optionalLine,
} from "../fleet/http.js";
import { multiLine, problemResponse, singleLine } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { statusesParam } from "../http/listFilters.js";
import { listParamsSchema, nothingListed, page } from "../http/pagination.js";
import { notFound } from "../http/problems.js";
import { placeOf, sortedPageSchema, sortParam } from "../http/sorting.js";
import {
  canReadStatements,
  presentReadLine,
  presentStatement,
  presentStatementLoad,
  presentStatementRow,
} from "../policy/carrierStatements.js";
import { classifyRoute } from "../policy/credentials.js";
import { LOAD_SORTS, LOAD_STATES, listLoads, PAID_WITHIN_DAYS } from "./loads.js";
import { CHECKS, type StatementRecord } from "./plan.js";
import { readLines, readTable } from "./read.js";
import {
  createStatement,
  deleteStatement,
  detailOf,
  findStatement,
  listStatements,
  recordStatement,
  STATEMENT_SORTS,
  updateStatement,
  voidStatement,
} from "./store.js";

// Carriers' statements over HTTP (docs/operations/carrier-statements.md):
// kept as drafts, recorded, voided; pasted lines read without keeping them;
// and what each load was to pay beside what it paid.

const day = (description: string) =>
  z
    .string()
    .date()
    .openapi({ description: `${description}, YYYY-MM-DD` });
// 500 lines of it still fit the columns that hold their sum.
const MAX = 9_999_999.99;
const signed = (description: string) =>
  z.number().min(-MAX).max(MAX).multipleOf(0.01).openapi({ description });
const amount = (description: string) => signed(description).min(0);
const MAX_LINES = 500;

const LineIn = z
  .object({
    kind: z.enum(CARRIER_LINE_KINDS).optional().openapi({
      description: "Left out: from the category, the carrier's last such line, or the amount's sign",
    }),
    category: z
      .enum(CARRIER_LINE_CATEGORIES)
      .nullable()
      .optional()
      .openapi({
        description:
          "An earning's is a revenue line type; a deduction's an expense category, or escrow, advance or loan. " +
          "Left out: as the carrier's last recorded line with this description, else a guess",
      }),
    description: singleLine(200),
    amount: signed("What it does to the net pay: below zero is taken off"),
    occurredOn: day("The day printed on the line").nullable().optional(),
    freightBill: optionalLine(100).optional().openapi({ description: "The carrier's number for the load" }),
    loadId: idField.nullable().optional().openapi({
      description: "Left out: the load the freight bill names. Null: no load",
    }),
    truckId: idField.nullable().optional(),
    gross: signed("The load's rate, when printed").nullable().optional(),
    percent: z
      .number()
      .min(0)
      .max(100)
      .nullable()
      .optional()
      .openapi({ description: "Your share of gross, when printed" }),
    originalBalance: signed("What it was at first, of something taken off over time").nullable().optional(),
    remainingBalance: signed("What is left of it after this line").nullable().optional(),
    expenseIds: z.array(idField).max(100).optional().openapi({
      description: "Expenses entered already that this deduction paid. Recording makes one for the rest",
    }),
  })
  .strict()
  .openapi("CarrierStatementLineInput");

const ChoiceIn = z
  .object({
    loadId: idField,
    treatment: z.enum(CARRIER_LOAD_TREATMENTS).openapi({
      description:
        "apply: pays the load's invoice; what is short stays owed. settle: the same, and what is short is " +
        "written off as a short pay. extra: income of its own. counted: this payment is recorded already",
    }),
    reason: z
      .enum(ADJUSTMENT_REASONS)
      .nullable()
      .optional()
      .openapi({ description: "Of a short pay (settle). Left out: rate_dispute" }),
    note: optionalLine(1000).optional(),
  })
  .strict();

const header = {
  statementNumber: optionalLine(100).optional(),
  accountRef: optionalLine(100).optional().openapi({
    description: "The contractor or unit number of the account. Give it when a carrier keeps several for you",
  }),
  truckId: idField.nullable().optional().openapi({ description: "Its costs go to this truck" }),
  openingBalance: signed("Carried from the last statement; below zero: you owed the carrier").optional(),
  closingBalance: signed("Carried to the next statement").optional(),
  paidOn: day("The day the money came").nullable().optional(),
  paymentReference: optionalLine(100).optional(),
  escrowBalance: signed("As printed").nullable().optional(),
  ytdEarnings: signed("As printed").nullable().optional(),
  notes: multiLine(10_000).nullable().optional(),
  documentId: idField.nullable().optional().openapi({ description: "The statement itself, uploaded" }),
  historyOnly: z.boolean().optional().openapi({
    description: "Only to compare: recording it makes no payment, expense or entry in the books",
  }),
  lines: z.array(LineIn).max(MAX_LINES).optional().openapi({ description: "All of them, in order" }),
  loads: z.array(ChoiceIn).max(MAX_LINES).optional().openapi({
    description: "What to do with a load's money, where it isn't what the server would do. All choices",
  }),
};
const periodEnd = day("The last day it covers");
const netPay = amount("What the carrier sent: opening balance + lines - closing balance");
const Create = z
  .object({ customerId: idField.openapi({ description: "The carrier" }), periodEnd, netPay, ...header })
  .strict()
  .openapi("CarrierStatementCreate");
const Update = z
  .object({ periodEnd: periodEnd.optional(), netPay: netPay.optional(), ...header })
  .strict()
  .openapi("CarrierStatementUpdate");

const Check = z
  .object({
    code: z.enum(CHECKS).openapi({
      description:
        "does_not_add_up: opening balance + lines is not net pay + closing balance, by amount. category_missing. " +
        "not_over_yet: its last day is ahead. treatment_needed: the load's invoice took money that no earlier " +
        "statement accounts for, maybe this same payment; choose counted, extra or, if it still owes, apply. " +
        "settle_unclear: what the load is short can't be told from money on account or on a shared invoice; choose " +
        "apply and write it off on the invoice. load_of_another: the load is another customer's now. expenses_exceed_line: the expenses named come to more, by amount. " +
        "expense_unavailable: one of them is void, undecided or counted elsewhere. opening_balance_differs: from " +
        "what the last statement closed with. remaining_balance_differs: from the last statement's less this " +
        "line. share_differs: the amount is not percent of gross. load_not_found: no load has the freight bill. " +
        "paid_short, paid_over: than the load's revenue, over all statements. not_invoiced: the money waits on " +
        "account. payment_maybe_counted: a payment of just this much, entered apart, is on no invoice. expense_maybe_counted: expenses not named look like this line. line_repeated: on an earlier " +
        "statement too",
    }),
    blocks: z.boolean().openapi({ description: "It can't be recorded until this is put right" }),
    lineId: z.string().nullable(),
    loadId: z.string().nullable(),
    amount: z.number().nullable(),
    expenseIds: z.array(z.string()),
  })
  .openapi("CarrierStatementCheck");

const Row = z
  .object({
    id: z.string(),
    status: z.enum(CARRIER_STATEMENT_STATUSES),
    customerId: z.string(),
    customerName: z.string(),
    statementNumber: z.string().nullable(),
    accountRef: z.string().nullable(),
    truckId: z.string().nullable(),
    periodEnd: z.string(),
    openingBalance: z.number(),
    earnings: z.number(),
    deductions: z.number().openapi({ description: "Below zero, but for more given back than taken off" }),
    netPay: z.number(),
    closingBalance: z.number(),
    paidOn: z.string().nullable(),
    paymentReference: z.string().nullable(),
    escrowBalance: z.number().nullable(),
    ytdEarnings: z.number().nullable(),
    notes: z.string().nullable(),
    documentId: z.string().nullable(),
    historyOnly: z.boolean(),
    paymentId: z.string().nullable().openapi({ description: "The payment recording it made" }),
    recorded: z.object({ at: z.string().datetime(), by: z.string() }).nullable(),
    voided: z.object({ at: z.string().datetime(), by: z.string(), reason: z.string() }).nullable(),
    createdBy: z.string(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("CarrierStatementRow");

const lineFields = {
  kind: z.enum(CARRIER_LINE_KINDS),
  category: z.enum(CARRIER_LINE_CATEGORIES).nullable(),
  categorySource: z.enum(CARRIER_CATEGORY_SOURCES).nullable().openapi({
    description: "given; remembered: as this carrier's last such line; guessed: from the description",
  }),
  description: z.string(),
  amount: z.number(),
  occurredOn: z.string().nullable(),
  freightBill: z.string().nullable(),
  loadId: z.string().nullable(),
  loadNumber: z.string().nullable(),
  truckId: z.string().nullable(),
  gross: z.number().nullable(),
  percent: z.number().nullable(),
  originalBalance: z.number().nullable(),
  remainingBalance: z.number().nullable(),
};
const Statement = Row.extend({
  lines: z.array(
    z.object({
      id: z.string(),
      ...lineFields,
      expenses: z
        .array(z.object({ expenseId: z.string(), amount: z.number(), made: z.boolean() }))
        .openapi({ description: "Behind a deduction; made: by recording the statement" }),
    }),
  ),
  loads: z.array(
    z.object({
      loadId: z.string(),
      loadNumber: z.string(),
      treatment: z.enum(CARRIER_LOAD_TREATMENTS).nullable().openapi({
        description:
          "What is done with its money; null: someone must choose (treatment_needed), or history only",
      }),
      chosen: z.boolean(),
      choice: z
        .enum(CARRIER_LOAD_TREATMENTS)
        .nullable()
        .openapi({
          description:
            "On a draft, what was chosen in loads, also where treatment differs. Send it back to keep it. " +
            "Null: nothing chosen, or no draft",
        }),
      reason: z.enum(ADJUSTMENT_REASONS).nullable(),
      note: z.string().nullable(),
      quoted: z.number().openapi({ description: "The load's revenue lines" }),
      paid: z.number().openapi({ description: "By this statement" }),
      paidInAll: z.number().openapi({ description: "With every other recorded statement" }),
      difference: z.number().openapi({ description: "paidInAll - quoted" }),
      applied: z.number(),
      onAccount: z.number(),
      shortPaid: z.number(),
      extra: z.number(),
      counted: z.number(),
    }),
  ),
  effects: z
    .object({
      applied: z.number().openapi({ description: "Pays invoices" }),
      onAccount: z.number().openapi({ description: "Waits for an invoice, as the carrier's credit" }),
      shortPaid: z.number().openapi({ description: "Written off as short pays" }),
      otherIncome: z.number(),
      counted: z.number().openapi({ description: "In payments recorded before" }),
      expensesNamed: z.number(),
      expensesMade: z.number(),
      costsRefunded: z.number(),
      escrow: z.number(),
      advances: z.number(),
      loans: z.number(),
    })
    .openapi({ description: "What recording it does, or did. Each is 0 for history only" }),
  checks: z.array(Check),
}).openapi("CarrierStatement");

const PreviewIn = z
  .object({
    customerId: idField,
    text: z
      .string()
      .max(500_000)
      .optional()
      .openapi({
        description:
          "Copied from a spreadsheet, or CSV. The first row names the columns: amount or net, and any of " +
          "description, freight bill, date, category, kind, gross, percent, original balance, remaining balance",
      }),
    lines: z.array(LineIn).max(MAX_LINES).optional(),
  })
  .strict()
  .refine((v) => (v.text === undefined) !== (v.lines === undefined), "give text or lines, not both")
  .openapi("CarrierStatementPreview");
const Preview = z.object({
  lines: z.array(
    z.object({
      ...lineFields,
      candidates: z
        .array(z.object({ loadId: z.string(), loadNumber: z.string() }))
        .openapi({ description: "Several loads the freight bill fits; loadId is then null" }),
      expenseIds: z.array(z.string()),
    }),
  ),
  skipped: z
    .array(z.object({ row: z.number().int(), reason: z.string() }))
    .openapi({ description: "Rows of text that could not be read" }),
  total: z.number(),
});

const LoadRow = z
  .object({
    loadId: z.string(),
    loadNumber: z.string(),
    customerRef: z.string().nullable(),
    customerId: z.string(),
    customerName: z.string(),
    deliveredAt: z.string().datetime().nullable().openapi({
      description: "Of a TONU, when it was cancelled; of an administrative load, when it was entered",
    }),
    quoted: z.number(),
    paid: z.number().nullable(),
    difference: z.number().nullable(),
    state: z.enum(LOAD_STATES),
    expectedBy: z
      .string()
      .datetime()
      .nullable()
      .openapi({ description: `Of one missing: ${PAID_WITHIN_DAYS} days after delivery` }),
    statementIds: z.array(z.string()),
  })
  .openapi("CarrierStatementLoad");

const tags = ["carrier statements"];
const read = { kind: "scoped", scopes: [SCOPE.revenueSettlementsRead] } as const;
const write = { kind: "scoped", scopes: [SCOPE.revenueSettlementsWrite] } as const;
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const Id = z.object({ id: z.string() });
const none = problemResponse("No such statement (not-found)");
const linkResponse = problemResponse(
  "A record named can't be used (link-unavailable), or the Idempotency-Key was used for another request (idempotency-mismatch)",
);
const answer = (description: string) => ({ description, content: json(Statement) });
const base = "/v1/carrier-statements";

const r = <T extends Parameters<typeof createRoute>[0]>(def: T, scope: "read" | "write") =>
  classifyRoute(
    createRoute({
      ...def,
      tags,
      middleware: [
        requireScope(scope === "read" ? SCOPE.revenueSettlementsRead : SCOPE.revenueSettlementsWrite),
      ],
    } as T),
    scope === "read" ? read : write,
  );

const listRoute = r(
  {
    method: "get",
    path: base,
    operationId: "carrierStatements.list",
    summary: "List statements from carriers, oldest first",
    request: {
      query: listParamsSchema.safeExtend({
        sort: sortParam(STATEMENT_SORTS),
        customerId: idField.optional(),
        truckId: idField.optional(),
        loadId: idField.optional().openapi({ description: "Statements with a line for this load" }),
        status: statusesParam(CARRIER_STATEMENT_STATUSES),
        periodFrom: day("Last day on or after").optional(),
        periodTo: day("Last day on or before").optional(),
        unpaid: z
          .enum(["true"])
          .optional()
          .openapi({ description: "Recorded, with net pay whose day is not entered; history only left out" }),
        q: z.string().max(200).optional().openapi({
          description: "In the statement number, payment reference, freight bills or descriptions",
        }),
      }),
    },
    responses: { 200: { description: "A page of statements", content: json(sortedPageSchema(Row)) } },
  },
  "read",
);

const loadsRoute = r(
  {
    method: "get",
    path: `${base}/loads`,
    operationId: "carrierStatements.loads",
    summary: "What each load was to pay, and what statements paid",
    description:
      "Loads of carriers that have a recorded statement: those on one, and those delivered since that no " +
      "statement, nor any other payment, has paid (missing).",
    request: {
      query: listParamsSchema.safeExtend({
        sort: sortParam(LOAD_SORTS),
        customerId: idField.optional(),
        state: statusesParam(LOAD_STATES),
        deliveredFrom: day("Delivered on or after").optional(),
        deliveredTo: day("Delivered on or before").optional(),
        q: z.string().max(200).optional().openapi({ description: "In the load or customer number" }),
      }),
    },
    responses: { 200: { description: "A page of loads", content: json(sortedPageSchema(LoadRow)) } },
  },
  "read",
);

const getRoute = r(
  {
    method: "get",
    path: `${base}/{id}`,
    operationId: "carrierStatements.get",
    summary: "One statement, with its checks and what recording it does",
    request: { params: Id },
    responses: { 200: answer("The statement"), 404: none },
  },
  "read",
);

const previewRoute = r(
  {
    method: "post",
    path: `${base}/preview`,
    operationId: "carrierStatements.preview",
    summary: "Read a statement's lines without keeping them",
    description:
      "Each line as it would be kept: its load found by the freight bill, its category remembered or guessed. " +
      "Send them, corrected, as a statement's lines.",
    request: { body: { required: true, content: json(PreviewIn) } },
    responses: {
      200: { description: "The lines", content: json(Preview) },
      404: problemResponse("No such customer (not-found)"),
      422: problemResponse("A load named is not this carrier's (link-unavailable)"),
    },
  },
  "read",
);

const createRoute_ = r(
  {
    method: "post",
    path: base,
    operationId: "carrierStatements.create",
    summary: "Enter a carrier's statement, as a draft",
    description: `Nothing comes of it until it is recorded. ${IDEMPOTENT}`,
    request: { body: { required: true, content: json(Create) } },
    responses: {
      ...keyResponses,
      201: answer("The draft"),
      404: problemResponse("No such customer (not-found)"),
      409: problemResponse("It is here already (carrier-statement-exists)"),
      422: linkResponse,
    },
  },
  "write",
);

const updateRoute = r(
  {
    method: "patch",
    path: `${base}/{id}`,
    operationId: "carrierStatements.update",
    summary: "Change a statement",
    description:
      "A draft: anything; lines and loads replace all of them. A recorded one: only paidOn, paymentReference, " +
      `escrowBalance, ytdEarnings, notes and documentId. ${IDEMPOTENT}`,
    request: { params: Id, body: { required: true, content: json(Update) } },
    responses: {
      ...keyResponses,
      200: answer("The statement"),
      404: none,
      409: problemResponse(
        "It is recorded or void (carrier-statement-state), or another is the same (carrier-statement-exists)",
      ),
      422: linkResponse,
    },
  },
  "write",
);

const deleteRoute = r(
  {
    method: "delete",
    path: `${base}/{id}`,
    operationId: "carrierStatements.delete",
    summary: "Delete a draft",
    request: { params: Id },
    responses: {
      204: { description: "Deleted" },
      404: none,
      409: problemResponse("It is recorded: void it instead (carrier-statement-state)"),
    },
  },
  "write",
);

const recordRoute = r(
  {
    method: "post",
    path: `${base}/{id}/record`,
    operationId: "carrierStatements.record",
    summary: "Record a draft",
    description:
      "Does what its effects say, at once: one payment for the invoices it pays and the credit it leaves, and " +
      "an approved expense for each cost not entered already. A statement for history only does none of it. " +
      `Void it to take all of it back. ${IDEMPOTENT}`,
    request: { params: Id },
    responses: {
      ...keyResponses,
      200: answer("The recorded statement"),
      404: none,
      409: problemResponse(
        "It is not a draft (carrier-statement-state), or something must be put right first " +
          "(carrier-statement-blocked, with the checks)",
      ),
    },
  },
  "write",
);

const voidRoute = r(
  {
    method: "post",
    path: `${base}/{id}/void`,
    operationId: "carrierStatements.void",
    summary: "Void a recorded statement",
    description: `Its payment and the expenses it made are voided with it; those it named stay. ${IDEMPOTENT}`,
    request: {
      params: Id,
      body: {
        required: true,
        content: json(
          z.object({ reason: optionalLine(400).pipe(z.string({ message: "a reason is needed" })) }).strict(),
        ),
      },
    },
    responses: {
      ...keyResponses,
      200: answer("The voided statement"),
      404: none,
      409: problemResponse(
        "It is a draft (carrier-statement-state), or part of its payment was refunded (payment-refunded)",
      ),
    },
  },
  "write",
);

const noSuch = () => notFound("Carrier statement not found");
type Body = z.infer<typeof Statement>;

export function mountCarrierStatementRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  // One write under its Idempotency-Key, as the caller is now.
  const run = async (
    c: Context<PrincipalEnv>,
    method: string,
    status: 200 | 201,
    write: (tx: Tx, current: SignedIn) => Promise<StatementRecord | undefined>,
  ): Promise<Body> => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, SCOPE.revenueSettlementsWrite);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      method,
      c.req.path,
      async (tx, current) => {
        const record = await write(tx, current);
        if (!record) throw noSuch();
        return { status, body: presentStatement(await detailOf(tx, record)) };
      },
      authority.config,
      authority.current,
    );
    return body as Body;
  };

  app.openapi(listRoute, async (c) => {
    const { cursor, sort, unpaid, ...q } = c.req.valid("query");
    const found = canReadStatements(caller(c))
      ? await listStatements(deps.db, { ...q, ...placeOf({ cursor, sort }), unpaid: unpaid === "true" })
      : nothingListed({ ...q, ...placeOf({ cursor, sort }) });
    const { items, ...more } = page(found, q.limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map(presentStatementRow), ...more }, 200);
  });

  // Before /{id}, which would take "loads" for one.
  app.openapi(loadsRoute, async (c) => {
    const { cursor, sort, deliveredFrom, deliveredTo, ...q } = c.req.valid("query");
    const at = placeOf({ cursor, sort });
    const found = canReadStatements(caller(c))
      ? await listLoads(deps.db, { ...q, ...at, doneFrom: deliveredFrom, doneTo: deliveredTo })
      : nothingListed({ ...q, ...at });
    const { items, ...more } = page(found, q.limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map(presentStatementLoad), ...more }, 200);
  });

  app.openapi(getRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const record = id && canReadStatements(caller(c)) ? await findStatement(deps.db, id) : undefined;
    if (!record) throw noSuch();
    return c.json(presentStatement(await detailOf(deps.db, record)) as Body, 200);
  });

  app.openapi(previewRoute, async (c) => {
    const { customerId, text, lines } = c.req.valid("json");
    const [known] = await deps.db
      .select({ id: customer.id })
      .from(customer)
      .where(eq(customer.id, customerId));
    if (!known) throw notFound("Customer not found");
    const given = text === undefined ? { lines: lines ?? [], skipped: [] } : readTable(text, MAX_LINES);
    const found = await readLines(deps.db, customerId, given.lines);
    return c.json(
      {
        lines: found.map(presentReadLine),
        skipped: given.skipped,
        total: found.reduce((n, l) => n + Math.round(l.amount * 100), 0) / 100,
      },
      200,
    );
  });

  app.openapi(createRoute_, async (c) => {
    const input = c.req.valid("json");
    return c.json(await run(c, "POST", 201, (tx, cur) => createStatement(tx, cur, input)), 201);
  });

  app.openapi(updateRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const body = await run(c, "PATCH", 200, async (tx, cur) =>
      id === null ? undefined : updateStatement(tx, cur, id, input),
    );
    return c.json(body, 200);
  });

  app.openapi(deleteRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const authority = authorityFor(deps, c, caller(c), SCOPE.revenueSettlementsWrite);
    await deps.db.transaction(async (tx) => {
      const current = await authority.current(tx);
      if (id === null || !(await deleteStatement(tx, current, id))) throw noSuch();
    }, authority.config);
    return c.body(null, 204);
  });

  app.openapi(recordRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const body = await run(c, "POST", 200, async (tx, cur) =>
      id === null ? undefined : recordStatement(tx, cur, id),
    );
    return c.json(body, 200);
  });

  app.openapi(voidRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const { reason } = c.req.valid("json");
    const body = await run(c, "POST", 200, async (tx, cur) =>
      id === null ? undefined : voidStatement(tx, cur, id, reason),
    );
    return c.json(body, 200);
  });
}
