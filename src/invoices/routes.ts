import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { INVOICE_STATUSES, RATE_ITEM_TYPES } from "../db/schema/index.js";
import { fleetToday } from "../fleet/common.js";
import {
  authorityFor,
  caller,
  IDEMPOTENT,
  idField,
  idOf,
  keyResponses,
  optionalLine,
} from "../fleet/http.js";
import { address } from "../http/address.js";
import { multiLine, problemResponse, singleLine } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page } from "../http/pagination.js";
import { notFound } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { canReadInvoice, canReadInvoices, presentInvoice } from "../policy/invoices.js";
import {
  clearPayment,
  findInvoice,
  type InvoiceRecord,
  issueInvoice,
  listInvoices,
  recordPayment,
  updateInvoice,
  voidInvoice,
} from "./store.js";

// Invoices over HTTP: list and read; issue one for a load; correct its number,
// dates or notes; void it; record and take off its payment. There is no
// delete: a voided invoice stays, under its number.

const day = (description: string) =>
  z
    .string()
    .date()
    .openapi({ description: `${description}, YYYY-MM-DD` });

const Invoice = z
  .object({
    id: z.string(),
    invoiceNumber: z.string().openapi({ description: "Unique among all invoices, voided ones included" }),
    status: z.enum(INVOICE_STATUSES),
    overdue: z
      .boolean()
      .openapi({ description: "Issued, and its due date is before today where the fleet is" }),
    load: z.object({ id: z.string(), loadNumber: z.string() }),
    customerId: z.string(),
    invoicedOn: z.string().openapi({ description: "The invoice date, YYYY-MM-DD" }),
    dueOn: z.string().openapi({ description: "YYYY-MM-DD" }),
    paymentTermsDays: z
      .number()
      .int()
      .nullable()
      .openapi({ description: "The customer's terms when it was issued; null: due on receipt" }),
    billTo: z
      .object({
        name: z.string(),
        address: address().nullable(),
        emails: z.array(z.string()),
        mcNumber: z.string().nullable(),
      })
      .openapi({ description: "The customer's billing details when the invoice was issued" }),
    lines: z
      .array(
        z.object({
          id: z.string(),
          type: z.enum(RATE_ITEM_TYPES),
          description: z.string().nullable(),
          amount: z.number(),
        }),
      )
      .optional()
      .openapi({ description: "The load's revenue lines when it was issued. Answered only with rates:read" }),
    total: z.number().optional().openapi({ description: "Answered only with rates:read" }),
    notes: z.string().nullable(),
    payment: z
      .object({ paidOn: z.string(), recordedAt: z.string().datetime(), recordedBy: z.string() })
      .nullable(),
    voided: z
      .object({ reason: z.string(), voidedAt: z.string().datetime(), voidedBy: z.string() })
      .nullable(),
    documentsWaived: z
      .object({ reason: z.string() })
      .nullable()
      .openapi({ description: "Issued without the customer's required documents, and why" }),
    createdBy: z.string().openapi({ description: "The principal that issued it" }),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("Invoice");

const invoiceNumber = singleLine(64).openapi({
  description: "Unique among all invoices, ignoring case. Left out: INV-<year>-<n>",
});

const CreateBody = z
  .object({
    loadId: idField,
    invoiceNumber: invoiceNumber.optional(),
    invoicedOn: day("The invoice date. Left out: today in the default terminal's time zone").optional(),
    dueOn: day("Left out: the invoice date plus the customer's payment terms").optional(),
    notes: multiLine(10_000).nullable().optional(),
    waiveDocuments: z
      .object({ reason: singleLine(500).min(1) })
      .strict()
      .optional()
      .openapi({
        description:
          "Issue even though the customer's required documents are not all on the load, saying why. Recorded on " +
          "the invoice and in its event; ignored when nothing is missing",
      }),
  })
  .strict()
  .openapi("InvoiceCreate");

const PatchBody = z
  .object({
    invoiceNumber: invoiceNumber.optional(),
    invoicedOn: day("The invoice date. The due date does not move with it").optional(),
    dueOn: day("The due date").optional(),
    notes: multiLine(10_000).nullable().optional(),
  })
  .strict()
  .openapi("InvoicePatch");

const VoidBody = z
  .object({ reason: optionalLine(500).pipe(z.string({ message: "a void needs a reason" })) })
  .strict()
  .openapi("InvoiceVoid");

const PaymentBody = z
  .object({ paidOn: day("The day it was paid in full") })
  .strict()
  .openapi("InvoicePayment");

const ListQuery = listParamsSchema.extend({
  status: z.enum(INVOICE_STATUSES).optional(),
  overdue: z
    .enum(["true"])
    .optional()
    .openapi({ description: "true: only issued invoices past their due date" }),
  customerId: idField.optional(),
  loadId: idField.optional(),
  q: singleLine(64).optional().openapi({ description: "Text found anywhere in the number, ignoring case" }),
});
const InvoiceId = z.object({ id: z.string() });

const read = { kind: "scoped", scopes: [SCOPE.loadsRead] } as const;
const write = { kind: "scoped", scopes: [SCOPE.loadsInvoice] } as const;
const missing = problemResponse("No such invoice (not-found)");
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const answer = (description: string) => ({ description, content: json(Invoice) });

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/invoices",
    tags: ["invoices"],
    operationId: "invoices.list",
    summary: "List invoices, oldest first",
    middleware: [requireScope(SCOPE.loadsRead)],
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Invoices",
        content: json(z.object({ items: z.array(Invoice), nextCursor: z.string().nullable() })),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  }),
  read,
);

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/invoices/{id}",
    tags: ["invoices"],
    operationId: "invoices.get",
    summary: "Read one invoice",
    middleware: [requireScope(SCOPE.loadsRead)],
    request: { params: InvoiceId },
    responses: { 200: answer("The invoice"), 404: missing },
  }),
  read,
);

const earnedConflicts =
  "an open freight load not delivered yet (load-not-delivered), a load cancelled not as a TONU (load-cancelled), no revenue " +
  "(load-no-revenue), a TONU without its fee or with linehaul (load-tonu-lines)";

const createInvoiceRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/invoices",
    tags: ["invoices"],
    operationId: "invoices.create",
    summary: "Invoice a load",
    description:
      "Bills the load's revenue lines as they are now to its customer's billing details as they are now; both " +
      "are copied onto the invoice, so later changes to the customer do not change it. The load is then " +
      "invoiced, and closed: only its notes and tags change until the invoice is voided. What can be invoiced " +
      "is what was earned: an administrative load at any time, a load cancelled as a TONU (for the TONU fee: a " +
      "tonu line, no linehaul or fuel_surcharge), and a freight load once every delivery stop has been departed " +
      "on a trip that is not cancelled. Any invoice needs at least one line and a total " +
      `above zero. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.loadsInvoice)],
    request: { body: { content: json(CreateBody), required: true } },
    responses: {
      201: answer("The new invoice"),
      400: problemResponse("An invalid field, or a due date before the invoice date (validation)"),
      404: problemResponse("No such load (not-found)"),
      409: problemResponse(
        `The load is already invoiced (load-invoiced), the number is taken (invoice-number-taken), ${earnedConflicts}, the customer's required documents are not all on the load (documents-missing, naming them in missing), or idempotency-in-progress`,
      ),
      ...keyResponses,
    },
  }),
  write,
);

const updateRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/invoices/{id}",
    tags: ["invoices"],
    operationId: "invoices.update",
    summary: "Correct an invoice's number, dates or notes",
    description:
      "Only the fields given change: a new invoice date does not move the due date. The lines and bill-to are " +
      "never changed; void the invoice and issue another for that. A void invoice takes notes only " +
      `(409 invoice-void). ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.loadsInvoice)],
    request: { params: InvoiceId, body: { content: json(PatchBody), required: true } },
    responses: {
      200: answer("The invoice as it is now"),
      400: problemResponse("An invalid field, or a due date before the invoice date (validation)"),
      404: missing,
      409: problemResponse("invoice-void, invoice-number-taken, or idempotency-in-progress"),
      ...keyResponses,
    },
  }),
  write,
);

const voidRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/invoices/{id}/void",
    tags: ["invoices"],
    operationId: "invoices.void",
    summary: "Void an invoice",
    description:
      "The invoice stays, void, under its number, which is never given out again. Its load is open again, or " +
      "cancelled again if it was a TONU, and can be corrected and invoiced anew. A void invoice is left as it " +
      `is; a paid one is refused (409 invoice-paid). ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.loadsInvoice)],
    request: { params: InvoiceId, body: { content: json(VoidBody), required: true } },
    responses: {
      200: answer("The invoice as it is now"),
      400: problemResponse("No reason (validation)"),
      404: missing,
      409: problemResponse("invoice-paid, or idempotency-in-progress"),
      ...keyResponses,
    },
  }),
  write,
);

const payRoute = classifyRoute(
  createRoute({
    method: "put",
    path: "/v1/invoices/{id}/payment",
    tags: ["invoices"],
    operationId: "invoices.recordPayment",
    summary: "Record that an invoice was paid, or correct the date",
    description: `Paid in full on the date given. A void invoice is refused (409 invoice-void). ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.loadsInvoice)],
    request: { params: InvoiceId, body: { content: json(PaymentBody), required: true } },
    responses: {
      200: answer("The invoice as it is now"),
      400: problemResponse("An invalid date (validation)"),
      404: missing,
      409: problemResponse("invoice-void, or idempotency-in-progress"),
      ...keyResponses,
    },
  }),
  write,
);

const unpayRoute = classifyRoute(
  createRoute({
    method: "delete",
    path: "/v1/invoices/{id}/payment",
    tags: ["invoices"],
    operationId: "invoices.clearPayment",
    summary: "Take a recorded payment off an invoice",
    description: `The invoice is issued (owed) again. An invoice not paid is left as it is. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.loadsInvoice)],
    request: { params: InvoiceId },
    responses: {
      200: answer("The invoice as it is now"),
      404: missing,
      409: problemResponse("idempotency-in-progress"),
      ...keyResponses,
    },
  }),
  write,
);

const noSuchInvoice = () => notFound("Invoice not found");
type InvoiceBody = z.infer<typeof Invoice>;

export function mountInvoiceRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  // One write under its Idempotency-Key, as the caller is now.
  const write = async (
    c: Context<PrincipalEnv>,
    method: string,
    path: string,
    status: 200 | 201,
    run: (tx: Tx, current: SignedIn) => Promise<InvoiceRecord | undefined>,
    missingAs = noSuchInvoice,
  ) => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, SCOPE.loadsInvoice);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      method,
      path,
      async (tx, current) => {
        const row = await run(tx, current);
        if (!row) throw missingAs();
        return { status, body: presentInvoice(current, row, await fleetToday(tx, new Date())) };
      },
      authority.config,
      authority.current,
    );
    return body as InvoiceBody;
  };
  const invoicePath = (c: Context<PrincipalEnv>, id: string | null, suffix = "") =>
    id === null ? c.req.path : `/v1/invoices/${id}${suffix}`;

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const { limit, cursor, status, overdue, customerId, loadId, q } = c.req.valid("query");
    const today = await fleetToday(deps.db, new Date());
    const rows = canReadInvoices(p)
      ? await listInvoices(deps.db, {
          limit,
          status,
          customerId,
          loadId,
          q,
          ...(overdue ? { overdueOn: today } : {}),
          ...(cursor ? { after: decodeIdCursor(cursor).id } : {}),
        })
      : [];
    const { items, nextCursor } = page(rows, limit, (row) => ({ id: row.id }));
    return c.json(
      { items: items.map((row) => presentInvoice(p, row, today) as InvoiceBody), nextCursor },
      200,
    );
  });

  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id && canReadInvoice(p) ? await findInvoice(deps.db, id) : undefined;
    if (!row) throw noSuchInvoice();
    return c.json(presentInvoice(p, row, await fleetToday(deps.db, new Date())) as InvoiceBody, 200);
  });

  app.openapi(createInvoiceRoute, async (c) => {
    const input = c.req.valid("json");
    const body = await write(
      c,
      "POST",
      "/v1/invoices",
      201,
      (tx, current) => issueInvoice(tx, current, input),
      () => notFound("Load not found"),
    );
    return c.json(body, 201);
  });

  app.openapi(updateRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const patch = c.req.valid("json");
    const body = await write(c, "PATCH", invoicePath(c, id), 200, (tx, current) =>
      id === null ? Promise.resolve(undefined) : updateInvoice(tx, current, id, patch),
    );
    return c.json(body, 200);
  });

  app.openapi(voidRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const { reason } = c.req.valid("json");
    const body = await write(c, "POST", invoicePath(c, id, "/void"), 200, (tx, current) =>
      id === null ? Promise.resolve(undefined) : voidInvoice(tx, current, id, reason),
    );
    return c.json(body, 200);
  });

  app.openapi(payRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const { paidOn } = c.req.valid("json");
    const body = await write(c, "PUT", invoicePath(c, id, "/payment"), 200, (tx, current) =>
      id === null ? Promise.resolve(undefined) : recordPayment(tx, current, id, paidOn),
    );
    return c.json(body, 200);
  });

  app.openapi(unpayRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const body = await write(c, "DELETE", invoicePath(c, id, "/payment"), 200, (tx, current) =>
      id === null ? Promise.resolve(undefined) : clearPayment(tx, current, id),
    );
    return c.json(body, 200);
  });
}
