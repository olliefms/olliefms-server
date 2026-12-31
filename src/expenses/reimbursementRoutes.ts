import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { type PrincipalEnv, requireScope } from "../core/auth/principal.js";
import { SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { EXPENSE_CATEGORIES, SETTLEMENT_PAY_METHODS } from "../db/schema/index.js";
import {
  authorityFor,
  caller,
  IDEMPOTENT,
  idField,
  idOf,
  keyResponses,
  optionalLine,
} from "../fleet/http.js";
import { problemResponse, singleLine } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page, pageSchema } from "../http/pagination.js";
import { notFound } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import {
  findReimbursement,
  listReimbursements,
  type ReimbursementRecord,
  recordReimbursement,
  undoReimbursement,
} from "./reimbursements.js";

// Reimbursements paid outside a settlement statement, over HTTP
// (docs/design/paid-outside.md): record, list, read, undo. They are about a
// driver's pay, so the settlements' scopes guard them.

const READ = [SCOPE.driverSettlementsRead] as const;
const WRITE = [SCOPE.driverSettlementsWrite] as const;
const PATH = "/v1/driver-reimbursements";
const MOST = 200;

const Reimbursement = z
  .object({
    id: z.string(),
    driverId: z.string(),
    paidOn: z.string(),
    method: z.enum(SETTLEMENT_PAY_METHODS),
    reference: z.string().nullable(),
    amount: z.number().openapi({ description: "What its expenses come to, US dollars" }),
    inBooks: z.boolean().openapi({ description: "The books post it. False: it posts nothing" }),
    expenses: z.array(
      z.object({
        id: z.string(),
        category: z.enum(EXPENSE_CATEGORIES),
        vendor: z.string().nullable(),
        incurredOn: z.string(),
        amount: z.number().openapi({ description: "The approved amount, paid back in full" }),
      }),
    ),
    recordedBy: z.string(),
    createdAt: z.string().datetime(),
    undone: z
      .object({ reason: z.string(), undoneAt: z.string().datetime(), undoneBy: z.string() })
      .nullable()
      .openapi({ description: "Taken back: its expenses are owed again" }),
  })
  .openapi("DriverReimbursement");
type Body = z.infer<typeof Reimbursement>;

const present = (r: ReimbursementRecord): Body => ({
  id: r.id,
  driverId: r.driverId,
  paidOn: r.paidOn,
  method: r.method,
  reference: r.reference,
  amount: Number(r.amount),
  inBooks: r.inBooks,
  expenses: r.expenses.map((e) => ({ ...e, amount: Number(e.amount) })),
  recordedBy: r.recordedBy,
  createdAt: r.createdAt.toISOString(),
  undone:
    r.undoneAt && r.undoneBy && r.undoReason
      ? { reason: r.undoReason, undoneAt: r.undoneAt.toISOString(), undoneBy: r.undoneBy }
      : null,
});

const CreateBody = z
  .object({
    expenseIds: z.array(idField).min(1).max(MOST).openapi({
      description: "The expenses the payment covered: one driver's, each paid back in full",
    }),
    paidOn: z.string().date().openapi({ description: "The day it was paid, YYYY-MM-DD" }),
    method: z.enum(SETTLEMENT_PAY_METHODS),
    reference: optionalLine(500).optional().openapi({
      description: "A check or trace number, or a link to the bank's transaction. The driver sees it",
    }),
    amount: z.number().positive().max(100_000_000).optional().openapi({
      description: "What was paid. Checked against what the expenses come to; left out: not checked",
    }),
    inBooks: z
      .boolean()
      .default(false)
      .openapi({
        description:
          "true: post the payment to the books, out of the bank account their rules name, clearing what the driver " +
          "was owed. false: post nothing, for books kept elsewhere; the built-in books then go on showing the " +
          "expenses as owed to the driver. Entered in the built-in books by hand already: reverse that entry and " +
          "send true, or the cost counts twice",
      }),
  })
  .strict()
  .openapi("DriverReimbursementCreate");

const UndoBody = z
  .object({ reason: singleLine(500) })
  .strict()
  .openapi("DriverReimbursementUndo");

const Id = z.object({ id: z.string() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const answer = (description: string) => ({ description, content: json(Reimbursement) });
const missing = problemResponse("No such reimbursement (not-found)");
const scoped = (scopes: readonly Scope[]) => ({ kind: "scoped", scopes: [...scopes] }) as const;

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: PATH,
    tags: ["expenses"],
    operationId: "driverReimbursements.list",
    summary: "List payments to drivers for expenses outside their statements, newest first",
    middleware: [requireScope(...READ)],
    request: {
      query: listParamsSchema.extend({
        driverId: idField.optional(),
        undone: z
          .enum(["true", "false"])
          .transform((v) => v === "true")
          .optional()
          .openapi({ description: "false: only those that stand; true: only those taken back" }),
      }),
    },
    responses: {
      200: { description: "Reimbursements", content: json(pageSchema(Reimbursement)) },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  }),
  scoped(READ),
);

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: `${PATH}/{id}`,
    tags: ["expenses"],
    operationId: "driverReimbursements.get",
    summary: "Read one payment to a driver outside their statements",
    middleware: [requireScope(...READ)],
    request: { params: Id },
    responses: { 200: answer("The reimbursement"), 404: missing },
  }),
  scoped(READ),
);

const recordRoute = classifyRoute(
  createRoute({
    method: "post",
    path: PATH,
    tags: ["expenses"],
    operationId: "driverReimbursements.record",
    summary: "Record that expenses were paid back to the driver outside a statement",
    description:
      "For money the driver already has. It moves no money and changes no pay. Each expense stays approved, " +
      "reimbursable and paid by the driver, and shows the payment in `reimbursement`; settlement drafts no longer " +
      "count it, and it doesn't change until the payment is undone. Each must be owed to the driver: " +
      "GET /v1/expenses?owedToDriver=true lists them. All of them are recorded, or none. " +
      IDEMPOTENT,
    middleware: [requireScope(...WRITE)],
    request: { body: { content: json(CreateBody), required: true } },
    responses: {
      201: answer("The payment recorded"),
      400: problemResponse(
        "An invalid field, a day ahead or before an expense, or expenses of several drivers (validation)",
      ),
      409: problemResponse(
        "An expense not owed to a driver or paid back already, or an amount that doesn't match (expense-state), one an approved statement counts (settled), or idempotency-in-progress",
      ),
      ...keyResponses,
      422: problemResponse("An expense that does not exist (link-unavailable), or idempotency-mismatch"),
    },
  }),
  scoped(WRITE),
);

const undoRoute = classifyRoute(
  createRoute({
    method: "post",
    path: `${PATH}/{id}/undo`,
    tags: ["expenses"],
    operationId: "driverReimbursements.undo",
    summary: "Take back a payment recorded outside a statement",
    description:
      "Its expenses are owed again, and the driver's next statement counts them. The payment stays, marked undone, " +
      `and what it posted to the books is reversed. One undone already is left as it is. ${IDEMPOTENT}`,
    middleware: [requireScope(...WRITE)],
    request: { params: Id, body: { content: json(UndoBody), required: true } },
    responses: {
      200: answer("The payment, undone"),
      400: problemResponse("No reason (validation)"),
      404: missing,
      409: problemResponse("idempotency-in-progress"),
      ...keyResponses,
    },
  }),
  scoped(WRITE),
);

const noSuch = () => notFound("Reimbursement not found");

export function mountReimbursementRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(listRoute, async (c) => {
    const q = c.req.valid("query");
    const rows = await listReimbursements(deps.db, {
      limit: q.limit,
      offset: q.offset,
      total: q.total,
      driverId: q.driverId,
      undone: q.undone,
      ...(q.cursor ? { after: decodeIdCursor(q.cursor).id } : {}),
    });
    const { items, ...more } = page(rows, q.limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map(present), ...more }, 200);
  });

  app.openapi(getRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findReimbursement(deps.db, id) : undefined;
    if (!row) throw noSuch();
    return c.json(present(row), 200);
  });

  app.openapi(recordRoute, async (c) => {
    const p = caller(c);
    const input = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.driverSettlementsWrite);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      PATH,
      async (tx, current) => ({ status: 201, body: present(await recordReimbursement(tx, current, input)) }),
      authority.config,
      authority.current,
    );
    return c.json(body as Body, 201);
  });

  app.openapi(undoRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    if (id === null) throw noSuch();
    const { reason } = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.driverSettlementsWrite);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      `${PATH}/${id}/undo`,
      async (tx, current) => {
        const row = await undoReimbursement(tx, current, id, reason);
        if (!row) throw noSuch();
        return { status: 200, body: present(row) };
      },
      authority.config,
      authority.current,
    );
    return c.json(body as Body, 200);
  });
}
