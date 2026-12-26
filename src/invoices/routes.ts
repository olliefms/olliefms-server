import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { assertStillHolds } from "../core/auth/authority.js";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { customer, INVOICE_KINDS, INVOICE_STATUSES, RATE_ITEM_TYPES } from "../db/schema/index.js";
import { contentDisposition } from "../documents/routes.js";
import { emailAvailable, emailDomain } from "../email/send.js";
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
import { listParamsSchema, nothingListed, page } from "../http/pagination.js";
import { notFound, Problem } from "../http/problems.js";
import { placeOf, sortedPageSchema, sortParam } from "../http/sorting.js";
import { classifyRoute } from "../policy/credentials.js";
import { canReadInvoice, canReadInvoicePdf, canReadInvoices, presentInvoice } from "../policy/invoices.js";
import { clearPayments, payInFull } from "../receivables/store.js";
import {
  type DeliveryRow,
  deliveryMethodOf,
  findRendition,
  listDeliveries,
  recordFailedSend,
  renderInvoice,
  type SendContext,
  sendInvoice,
} from "./delivery.js";
import {
  findInvoice,
  type InvoiceRecord,
  issueInvoice,
  listInvoices,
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
    kind: z.enum(INVOICE_KINDS).openapi({
      description:
        "standard: one load. summary: several loads of one customer. supplemental: lines added to an invoice's " +
        "loads after it was issued (supplements names it)",
    }),
    overdue: z.boolean().openapi({
      description: "Still owed (issued or partial), and its due date is before today where the fleet is",
    }),
    load: z
      .object({ id: z.string(), loadNumber: z.string() })
      .openapi({ description: "The first load it bills (the only one, but for a summary invoice)" }),
    loads: z
      .array(z.object({ id: z.string(), loadNumber: z.string() }))
      .openapi({ description: "Every load it bills, in the order given" }),
    supplements: z
      .object({ id: z.string(), invoiceNumber: z.string() })
      .nullable()
      .openapi({ description: "The invoice a supplemental one adds to; null for any other kind" }),
    customerId: z.string(),
    factorId: z.string().nullable().openapi({
      description:
        "The factor it is assigned to, whose remit-to it prints (GET /v1/invoices/{id}/factoring); null: paid to the fleet",
    }),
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
          loadId: z.string().openapi({ description: "The load whose revenue line it bills" }),
          rateItemId: z.string().nullable().openapi({
            description: "The load's revenue line it bills; null once that line is gone (after a void)",
          }),
          type: z.enum(RATE_ITEM_TYPES),
          description: z.string().nullable(),
          amount: z.number(),
        }),
      )
      .optional()
      .openapi({ description: "The load's revenue lines when it was issued. Answered only with rates:read" }),
    total: z.number().optional().openapi({ description: "Answered only with rates:read" }),
    balance: z.number().optional().openapi({
      description:
        "What is still owed: the total less live payments applied and adjustments. Answered only with rates:read",
    }),
    amountPaid: z
      .number()
      .optional()
      .openapi({ description: "Live payments applied to it. Answered only with rates:read" }),
    amountAdjusted: z.number().optional().openapi({
      description: "Live short pays, discounts, write-offs and bad debt. Answered only with rates:read",
    }),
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
    pdf: z.object({ version: z.number().int(), url: z.string() }).nullable().optional().openapi({
      description: "The latest PDF of the invoice and where to get it. Answered only with rates:read",
    }),
    lastSentAt: z
      .string()
      .datetime()
      .nullable()
      .openapi({ description: "When it was last sent by email, or recorded as sent by portal or mail" }),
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
    loadId: idField.optional().openapi({ description: "A standard invoice for this load" }),
    loadIds: z.array(idField).min(1).max(100).optional().openapi({
      description:
        "A summary invoice for these loads of one customer, in this order (one load: a standard invoice)",
    }),
    supplementsId: idField.optional().openapi({
      description:
        "A supplemental invoice adding to this live invoice: bills the revenue lines its loads gained since and no " +
        "live invoice bills. Left-out number: the original's with -S1, -S2 and so on",
    }),
    invoiceNumber: invoiceNumber.optional(),
    invoicedOn: day("The invoice date. Left out: today in the company's time zone").optional(),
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
    send: z
      .boolean()
      .optional()
      .openapi({
        description:
          "Issue and send in one call, by email to the customer's invoice addresses. Left out: sent only when the " +
          "customer is set to send automatically (invoiceDelivery.autoSend) and its method is email",
      }),
  })
  .strict()
  .refine(
    (b) => [b.loadId, b.loadIds, b.supplementsId].filter((v) => v !== undefined).length === 1,
    "Name exactly one of loadId, loadIds or supplementsId",
  )
  .openapi("InvoiceCreate");

const SendBody = z
  .object({
    method: z.enum(["email", "portal", "mail"]).optional().openapi({
      description: "Left out: the customer's method. portal and mail record a sending done by hand",
    }),
    to: z
      .array(z.string().email().max(254))
      .min(1)
      .max(20)
      .optional()
      .openapi({ description: "Email: these addresses instead of the invoice's" }),
    reference: singleLine(200).nullable().optional().openapi({
      description: "Portal or mail: the confirmation or tracking number",
    }),
    sentOn: day("Portal or mail: the day it went. Left out: today").optional(),
    note: multiLine(2_000).nullable().optional().openapi({
      description: "Email: a line added to the message. Portal or mail: a note on the record",
    }),
  })
  .strict()
  .openapi("InvoiceSend");

const Delivery = z
  .object({
    id: z.string(),
    method: z.enum(["email", "portal", "mail", "none", "factoring", "edi"]),
    status: z.enum(["queued", "sent", "failed", "recorded"]).openapi({
      description:
        "Email: queued, then sent once every message is, or failed (with failure). portal and mail: recorded",
    }),
    failure: z.string().nullable(),
    recipients: z.array(z.string()),
    packaging: z.enum(["combined", "separate"]),
    files: z.array(z.string()).openapi({ description: "What went: the invoice first, then each document" }),
    documentIds: z.array(z.string()),
    pdfVersion: z.number().int().openapi({ description: "The invoice PDF's version that went" }),
    reference: z.string().nullable(),
    sentOn: z.string().nullable(),
    note: z.string().nullable(),
    createdBy: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("InvoiceDelivery");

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
  sort: sortParam(["invoiceNumber", "customerName", "invoicedOn", "dueOn", "balance"]),
  status: z.enum(INVOICE_STATUSES).optional(),
  kind: z.enum(INVOICE_KINDS).optional(),
  supplementsId: idField
    .optional()
    .openapi({ description: "Only the supplemental invoices adding to this one" }),
  overdue: z
    .enum(["true"])
    .optional()
    .openapi({ description: "true: only invoices still owed (issued or partial) past their due date" }),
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
    description: "sort by balance needs rates:read (403 insufficient_scope).",
    middleware: [requireScope(SCOPE.loadsRead)],
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Invoices",
        content: json(sortedPageSchema(Invoice)),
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
    summary: "Invoice a load, several loads, or charges added after billing",
    description:
      "Give loadId (a standard invoice), loadIds (a summary invoice for several loads of one customer) or " +
      "supplementsId (a supplemental invoice for revenue lines added to an invoice's loads after it was issued). " +
      "Bills the loads' revenue lines as they are now to the customer's billing details as they are now; both " +
      "are copied onto the invoice, so later changes to the customer do not change it. A standard or summary " +
      "invoice closes its loads: only their notes, tags and new revenue lines change until it is voided; a " +
      "billed line never changes while its invoice is live. What can be invoiced " +
      "is what was earned: an administrative load at any time, a load cancelled as a TONU (for the TONU fee: a " +
      "tonu line, no linehaul or fuel_surcharge), and a freight load once every delivery stop has been departed " +
      "on a trip that is not cancelled. Any invoice needs at least one line and a total " +
      `above zero. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.loadsInvoice)],
    request: { body: { content: json(CreateBody), required: true } },
    responses: {
      201: answer("The new invoice"),
      400: problemResponse("An invalid field, or a due date before the invoice date (validation)"),
      404: problemResponse("No such load, or no such invoice to supplement (not-found)"),
      409: problemResponse(
        `A load is already invoiced (load-invoiced), loads of different customers (loads-mixed-customers), the number is taken (invoice-number-taken), ${earnedConflicts}, the customer's required documents are not all on the loads (documents-missing, naming them in missing and per load in loads), a supplemental invoice for a void invoice (invoice-void) or for a supplemental one (invoice-supplemental) or with nothing new to bill (no-unbilled-lines), or idempotency-in-progress`,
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
      `is; a paid one is refused (409 invoice-paid), and so is one a live supplemental invoice adds to (409 invoice-has-supplementals), and so is one offered or sold to a factor (409 invoice-on-schedule). A void supplemental invoice leaves its lines unbilled, for another. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.loadsInvoice)],
    request: { params: InvoiceId, body: { content: json(VoidBody), required: true } },
    responses: {
      200: answer("The invoice as it is now"),
      400: problemResponse("No reason (validation)"),
      404: missing,
      409: problemResponse(
        "invoice-paid, invoice-has-supplementals, invoice-on-schedule, or idempotency-in-progress",
      ),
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
    description:
      "A shortcut for one invoice paid in full: records a payment (method other) for what it still owes, " +
      "received on the date given, and applies it. An invoice paid by such a shortcut on another date has " +
      "it taken off first, so the date can be corrected; one paid by recorded payments (POST /v1/payments) " +
      "is refused (409 invoice-paid). A date before the invoice's is 400. A void invoice is refused (409 " +
      `invoice-void). ${IDEMPOTENT}`,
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
    description:
      "Takes off what the shortcut (PUT) recorded: its payments' applications are reversed and the payments " +
      "voided. An invoice a recorded payment (POST /v1/payments) pays is refused (409 invoice-paid): reverse " +
      `that application in receivables. Adjustments stay. An invoice with nothing applied is left as it is. ${IDEMPOTENT}`,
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

const PdfQuery = z.object({
  version: z.coerce.number().int().min(1).optional().openapi({ description: "Left out: the latest" }),
});

const pdfRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/invoices/{id}/pdf",
    tags: ["invoices"],
    operationId: "invoices.pdf",
    summary: "Download the invoice as a PDF",
    description:
      "The PDF rendered when the invoice was issued, or again after its number, dates or notes changed; every " +
      "version is kept, so what a customer was sent can be shown. Needs rates:read as well, since it prints " +
      "the charges.",
    middleware: [requireScope(SCOPE.loadsRead)],
    request: { params: InvoiceId, query: PdfQuery },
    responses: { 200: { description: "The PDF" }, 404: missing },
  }),
  read,
);

const sendRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/invoices/{id}/send",
    tags: ["invoices"],
    operationId: "invoices.send",
    summary: "Send an invoice, or record that it was sent",
    description:
      "By email: queued to the invoice's addresses (or `to`) with the PDF and the customer's required " +
      "documents, as one combined PDF or separate files as the customer is set; the delivery is sent once " +
      "every message is, and a failure raises invoice.delivery_failed. By portal or mail: records the upload " +
      "or mailing done by hand, with its confirmation or tracking number. Refused while a required document " +
      `is missing and was not waived at issue, the same gate as issue. Can be sent again at any time. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.loadsInvoice)],
    request: { params: InvoiceId, body: { content: json(SendBody), required: true } },
    responses: {
      201: { description: "The delivery", content: json(Delivery) },
      400: problemResponse("An invalid field (validation)"),
      404: missing,
      409: problemResponse(
        "invoice-void; delivery-none (the customer's invoices are a record only: give a method); delivery-unavailable (factoring, edi); documents-missing; no-recipients; email-off; attachments-too-large (over 20 MB); idempotency-in-progress",
      ),
      ...keyResponses,
    },
  }),
  write,
);

const deliveriesRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/invoices/{id}/deliveries",
    tags: ["invoices"],
    operationId: "invoices.deliveries",
    summary: "Every sending of an invoice, newest first",
    middleware: [requireScope(SCOPE.loadsRead)],
    request: { params: InvoiceId },
    responses: {
      200: { description: "Deliveries", content: json(z.object({ items: z.array(Delivery) })) },
      404: missing,
    },
  }),
  read,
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
  const sendContext = async (tx: Tx): Promise<SendContext> => ({
    emailOn: await emailAvailable(tx, deps.config),
    messageIdDomain: emailDomain(deps.config),
    today: await fleetToday(tx, new Date()),
  });

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const {
      limit,
      offset,
      total,
      cursor,
      sort,
      status,
      kind,
      supplementsId,
      overdue,
      customerId,
      loadId,
      q,
    } = c.req.valid("query");
    if (sort?.endsWith("balance")) assertStillHolds(p, SCOPE.ratesRead, c.get("scopePrefix"));
    const today = await fleetToday(deps.db, new Date());
    const rows = canReadInvoices(p)
      ? await listInvoices(deps.db, {
          limit,
          offset,
          total,
          status,
          kind,
          supplementsId,
          customerId,
          loadId,
          q,
          ...(overdue ? { overdueOn: today } : {}),
          ...placeOf({ cursor, sort }),
        })
      : nothingListed({ limit, total, sort: sort && { name: sort } });
    const { items, ...more } = page(rows, limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((row) => presentInvoice(p, row, today) as InvoiceBody), ...more }, 200);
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
      async (tx, current) => {
        const { send, ...issue } = input;
        const row = await issueInvoice(tx, current, issue);
        if (!row) return row;
        await renderInvoice(tx, current, row.id);
        const [c] = await tx.select().from(customer).where(eq(customer.id, row.customerId));
        const method = c ? deliveryMethodOf(c) : "none";
        if (send === true && method !== "email") {
          throw new Problem(
            409,
            "delivery-not-email",
            "Conflict",
            `This customer's invoices go by ${method}: issue it, then record the sending (POST /v1/invoices/{id}/send)`,
          );
        }
        if (send === true) {
          await sendInvoice(tx, current, row.id, { method: "email" }, await sendContext(tx));
        } else if (send === undefined && c?.invoiceAutoSend && method === "email" && !row.factorId) {
          // A factored invoice goes to the factor on a schedule instead.
          // An automatic send that can't go stays a failed sending: the
          // invoice is issued all the same. sendInvoice refuses before it
          // writes anything.
          try {
            await sendInvoice(tx, current, row.id, { method: "email" }, await sendContext(tx));
          } catch (err) {
            if (!(err instanceof Problem)) throw err;
            await recordFailedSend(tx, current, row.id, "email", err.detail ?? err.slug);
          }
        }
        return findInvoice(tx, row.id);
      },
      () => notFound(input.supplementsId ? "Invoice not found" : "Load not found"),
    );
    deps.jobs?.wake();
    return c.json(body, 201);
  });

  app.openapi(updateRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const patch = c.req.valid("json");
    const body = await write(c, "PATCH", invoicePath(c, id), 200, (tx, current) =>
      id === null
        ? Promise.resolve(undefined)
        : updateInvoice(tx, current, id, patch).then(async (row) => {
            // A new version only when what it prints changed.
            if (row) await renderInvoice(tx, current, row.id);
            return row && findInvoice(tx, row.id);
          }),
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
      id === null ? Promise.resolve(undefined) : payInFull(tx, current, id, paidOn),
    );
    return c.json(body, 200);
  });

  app.openapi(unpayRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const body = await write(c, "DELETE", invoicePath(c, id, "/payment"), 200, (tx, current) =>
      id === null ? Promise.resolve(undefined) : clearPayments(tx, current, id),
    );
    return c.json(body, 200);
  });

  app.openapi(pdfRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const { version } = c.req.valid("query");
    const inv = id && canReadInvoicePdf(p) ? await findInvoice(deps.db, id) : undefined;
    let pdf = inv ? await findRendition(deps.db, inv.id, version) : undefined;
    // An invoice issued before PDFs were kept gets its first on first download.
    if (inv && !pdf && version === undefined && inv.voidedAt === null) {
      pdf = await deps.db.transaction((tx) => renderInvoice(tx, null, inv.id));
    }
    if (!inv || !pdf) throw notFound("Invoice PDF not found");
    const etag = `"${pdf.sha256}"`;
    const headers = {
      etag,
      "cache-control": "private, no-cache",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "x-pdf-version": String(pdf.version),
    };
    if (
      c.req
        .header("if-none-match")
        ?.split(/\s*,\s*/)
        .includes(etag)
    )
      return c.body(null, 304, headers);
    return c.body(new Uint8Array(pdf.pdf) as Uint8Array<ArrayBuffer>, 200, {
      ...headers,
      "content-type": "application/pdf",
      "content-length": String(pdf.pdf.length),
      "content-disposition": contentDisposition(`Invoice-${inv.invoiceNumber}-v${pdf.version}.pdf`),
    });
  });

  app.openapi(sendRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.loadsInvoice);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      invoicePath(c, id, "/send"),
      async (tx, current) => {
        const row =
          id === null ? undefined : await sendInvoice(tx, current, id, input, await sendContext(tx));
        if (!row) throw noSuchInvoice();
        const [full] = (await listDeliveries(tx, row.invoiceId)).filter((d) => d.id === row.id);
        return { status: 201, body: presentDelivery(full ?? { ...row, version: 0 }) };
      },
      authority.config,
      authority.current,
    );
    deps.jobs?.wake();
    return c.json(body as z.infer<typeof Delivery>, 201);
  });

  app.openapi(deliveriesRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const inv = id && canReadInvoice(p) ? await findInvoice(deps.db, id) : undefined;
    if (!inv) throw noSuchInvoice();
    return c.json({ items: (await listDeliveries(deps.db, inv.id)).map(presentDelivery) }, 200);
  });
}

function presentDelivery(d: DeliveryRow & { version: number }): z.infer<typeof Delivery> {
  return {
    id: d.id,
    method: d.method,
    status: d.status,
    failure: d.failure,
    recipients: d.recipients,
    packaging: d.packaging,
    files: d.files,
    documentIds: d.documentIds,
    pdfVersion: d.version,
    reference: d.reference,
    sentOn: d.sentOn,
    note: d.note,
    createdBy: d.createdBy,
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
  };
}
