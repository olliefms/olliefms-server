import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import {
  ADJUSTMENT_KINDS,
  ADJUSTMENT_REASONS,
  customer,
  invoice,
  PAYMENT_METHODS,
} from "../db/schema/index.js";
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
import { multiLine, problemResponse, singleLine } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, nothingListed, page, pageSchema } from "../http/pagination.js";
import { notFound, Problem } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import {
  canReadReceivables,
  presentAdjustment,
  presentCollectionNote,
  presentPayment,
} from "../policy/receivables.js";
import {
  AGING_BUCKETS,
  account,
  aging,
  matchRemittance,
  parseRemittanceCsv,
  type RemittanceLine,
  shortPays,
} from "./reports.js";
import { createStatement, findStatement, listStatements } from "./statement.js";
import {
  addAdjustment,
  addCollectionNote,
  applyPayment,
  createPayment,
  findPayment,
  invoiceMoney,
  listCollectionNotes,
  listPayments,
  type PaymentRecord,
  refundPayment,
  reverseAdjustment,
  reverseRefund,
  unapply,
  voidPayment,
} from "./store.js";

// Receivables over HTTP (decisions RC4 to RC13, docs/operations/receivables.md):
// payments received and what they pay, adjustments, refunds, collection
// notes, remittance matching, aging, a customer's account and statements.
// Reads need revenue-settlements:read; writes revenue-settlements:write.
// Nothing here deletes: a mistake is reversed or voided, and stays.

const day = (description: string) =>
  z
    .string()
    .date()
    .openapi({ description: `${description}, YYYY-MM-DD` });
const amount = (description: string) =>
  z.number().positive().max(9_999_999_999.99).multipleOf(0.01).openapi({ description });

const Reversed = z
  .object({ at: z.string().datetime(), by: z.string(), reason: z.string().nullable() })
  .nullable()
  .openapi({ description: "When, by whom and why it was reversed; null while it counts" });

const Adjustment = z
  .object({
    id: z.string(),
    invoiceId: z.string(),
    invoiceNumber: z.string().optional(),
    paymentId: z.string().nullable().openapi({ description: "The payment it was recorded with, if any" }),
    kind: z.enum(ADJUSTMENT_KINDS),
    reason: z.enum(ADJUSTMENT_REASONS),
    note: z.string().nullable(),
    amount: z.number(),
    adjustedOn: z.string(),
    createdBy: z.string(),
    createdAt: z.string().datetime(),
    reversed: Reversed,
  })
  .openapi("InvoiceAdjustment");

const Payment = z
  .object({
    id: z.string(),
    customerId: z.string(),
    customerName: z.string(),
    method: z.enum(PAYMENT_METHODS),
    reference: z.string().nullable().openapi({ description: "Check number, ACH trace or wire reference" }),
    receivedOn: z.string(),
    amount: z.number(),
    unapplied: z.number().openapi({
      description: "What it has not paid and was not refunded: the customer's credit on account. 0 once void",
    }),
    notes: z.string().nullable(),
    documentId: z.string().nullable().openapi({ description: "The remittance advice, if uploaded" }),
    shortcut: z.boolean().openapi({
      description: "Made by PUT /v1/invoices/{id}/payment; voided on its own once it pays nothing",
    }),
    carrierStatementId: z.string().nullable().openapi({
      description: "The carrier's statement it came with, and is voided with",
    }),
    applications: z.array(
      z.object({
        id: z.string(),
        invoiceId: z.string(),
        invoiceNumber: z.string(),
        amount: z.number(),
        appliedOn: z.string(),
        createdBy: z.string(),
        createdAt: z.string().datetime(),
        reversed: Reversed,
      }),
    ),
    adjustments: z.array(Adjustment),
    refunds: z.array(
      z.object({
        id: z.string(),
        amount: z.number(),
        refundedOn: z.string(),
        reference: z.string().nullable(),
        note: z.string().nullable(),
        createdBy: z.string(),
        createdAt: z.string().datetime(),
        reversed: Reversed,
      }),
    ),
    voided: z.object({ at: z.string().datetime(), by: z.string(), reason: z.string() }).nullable(),
    createdBy: z.string(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("Payment");

const ApplicationIn = z
  .object({
    invoiceId: idField,
    amount: amount("What it pays of the invoice"),
    appliedOn: day("The day it counts from for aging. Left out: the payment's date").optional(),
  })
  .strict();
const AdjustmentIn = z
  .object({
    invoiceId: idField,
    kind: z.enum(ADJUSTMENT_KINDS),
    reason: z.enum(ADJUSTMENT_REASONS),
    note: optionalLine(1000).optional().openapi({ description: "Needed for reason other" }),
    amount: amount("What it takes off the invoice's balance"),
    adjustedOn: day("Left out: the payment's date, or today").optional(),
  })
  .strict();

const PaymentCreate = z
  .object({
    customerId: idField,
    method: z.enum(PAYMENT_METHODS),
    reference: optionalLine(100).optional(),
    receivedOn: day("The day it was received"),
    amount: amount("The whole amount received"),
    notes: multiLine(10_000).nullable().optional(),
    documentId: idField.nullable().optional().openapi({ description: "An uploaded remittance advice" }),
    applications: z.array(ApplicationIn).max(500).optional(),
    adjustments: z.array(AdjustmentIn).max(500).optional(),
  })
  .strict()
  .openapi("PaymentCreate");

const PaymentApply = z
  .object({
    applications: z.array(ApplicationIn).max(500).optional(),
    adjustments: z.array(AdjustmentIn).max(500).optional(),
  })
  .strict()
  .openapi("PaymentApply");

const Reason = z
  .object({ reason: optionalLine(500).pipe(z.string({ message: "a reason is needed" })) })
  .strict();

const RefundIn = z
  .object({
    amount: amount("Paid back from what is on account"),
    refundedOn: day("The day it was paid back"),
    reference: optionalLine(100).optional(),
    note: optionalLine(1000).optional(),
  })
  .strict()
  .openapi("PaymentRefund");

const MatchIn = z
  .object({
    customerId: idField.optional().openapi({ description: "Only this customer's invoices" }),
    lines: z
      .array(z.object({ reference: singleLine(200), amount: z.number().min(0).optional() }).strict())
      .max(2000)
      .optional(),
    csv: z.string().max(500_000).optional().openapi({
      description: "The remittance as CSV: reference, then amount (optional); a header line is skipped",
    }),
  })
  .strict()
  .refine((v) => (v.lines === undefined) !== (v.csv === undefined), "give lines or csv, not both")
  .openapi("RemittanceMatch");

const Match = z.object({
  reference: z.string(),
  amount: z.number().optional(),
  matches: z.array(
    z.object({
      invoiceId: z.string(),
      invoiceNumber: z.string(),
      customerId: z.string(),
      customerName: z.string(),
      balance: z.number(),
      matchedOn: z.enum(["invoiceNumber", "loadNumber", "customerRef", "stopReference"]),
    }),
  ),
  suggestion: z
    .object({
      kind: z.enum(["pay", "short_pay", "overpay", "ambiguous", "none"]),
      invoiceId: z.string().optional(),
      amount: z.number().optional(),
      shortBy: z.number().optional(),
      overBy: z.number().optional(),
    })
    .openapi({
      description:
        "pay: the amount pays the invoice's balance. short_pay: less than it owes (record the rest as a " +
        "short_pay adjustment, or leave it owed). overpay: more (the rest stays on account). ambiguous: " +
        "several invoices fit equally. none: no invoice still owed fits",
    }),
});

const CollectionNote = z
  .object({
    id: z.string(),
    invoiceId: z.string(),
    note: z.string(),
    contact: z.string().nullable(),
    promisedOn: z.string().nullable(),
    followUpOn: z.string().nullable(),
    createdBy: z.string(),
    createdAt: z.string().datetime(),
  })
  .openapi("CollectionNote");
const CollectionNoteIn = z
  .object({
    note: multiLine(10_000).pipe(z.string().min(1)),
    contact: optionalLine(200).optional(),
    promisedOn: day("The day the customer said it would pay").nullable().optional(),
    followUpOn: day("The day to chase it again").nullable().optional(),
  })
  .strict()
  .openapi("CollectionNoteCreate");

const Buckets = z.object(
  Object.fromEntries(AGING_BUCKETS.map((b) => [b, z.number()])) as Record<
    (typeof AGING_BUCKETS)[number],
    z.ZodNumber
  >,
);
const OpenInvoice = z.object({
  id: z.string(),
  invoiceNumber: z.string(),
  customerId: z.string(),
  invoicedOn: z.string(),
  dueOn: z.string(),
  total: z.number(),
  balance: z.number().openapi({ description: "What it owed as of the day" }),
  daysPast: z.number().int().openapi({ description: "Days past its due date (or its date, basis invoice)" }),
  bucket: z.enum(AGING_BUCKETS),
});
const Aging = z
  .object({
    asOf: z.string(),
    basis: z.enum(["due", "invoice"]),
    customers: z.array(
      z.object({
        customerId: z.string(),
        customerName: z.string(),
        buckets: Buckets,
        total: z.number(),
        credit: z.number().openapi({ description: "Money on account as of the day, not counted in total" }),
        invoices: z.array(OpenInvoice).optional(),
      }),
    ),
    totals: Buckets.extend({ total: z.number(), credit: z.number() }),
  })
  .openapi("Aging");

const Account = z
  .object({
    customerId: z.string(),
    asOf: z.string(),
    openBalance: z.number(),
    overdue: z.number(),
    credit: z.number(),
    buckets: Buckets,
    exposure: z.object({ overdue: z.number(), invoiced: z.number(), uninvoiced: z.number() }),
    payHistory: z.object({
      days: z.number().int(),
      invoicesPaid: z.number().int(),
      averageDaysToPay: z.number().nullable(),
      averageDaysLate: z.number().nullable(),
      shortPays: z.number().int(),
      shortPaid: z.number(),
    }),
    openInvoices: z.array(OpenInvoice),
  })
  .openapi("CustomerAccount");

const ShortPays = z
  .object({
    from: z.string(),
    to: z.string(),
    byReason: z.array(z.object({ reason: z.string(), count: z.number().int(), amount: z.number() })),
    byCustomer: z.array(
      z.object({
        customerId: z.string(),
        customerName: z.string(),
        count: z.number().int(),
        amount: z.number(),
      }),
    ),
    total: z.object({ count: z.number().int(), amount: z.number() }),
  })
  .openapi("ShortPayReport");

const Statement = z
  .object({
    id: z.string(),
    customerId: z.string(),
    asOf: z.string(),
    recipients: z.array(z.string()),
    pdf: z.string().openapi({ description: "Where to get the PDF" }),
    createdBy: z.string().nullable(),
    createdAt: z.string().datetime(),
  })
  .openapi("CustomerStatement");
const StatementIn = z
  .object({
    asOf: day("Left out: today where the fleet is").optional(),
    send: z
      .boolean()
      .optional()
      .openapi({ description: "true: email it. Left out or false: keep it to download" }),
    to: z.array(z.string().email()).max(20).optional().openapi({
      description: "Who to email. Left out: the customer's invoice addresses",
    }),
  })
  .strict()
  .openapi("CustomerStatementCreate");

const InvoiceMoney = z
  .object({
    applications: z.array(
      z.object({
        id: z.string(),
        paymentId: z.string(),
        method: z.enum(PAYMENT_METHODS),
        reference: z.string().nullable(),
        receivedOn: z.string(),
        amount: z.number(),
        appliedOn: z.string(),
        createdBy: z.string(),
        createdAt: z.string().datetime(),
        reversed: Reversed,
      }),
    ),
    adjustments: z.array(Adjustment),
  })
  .openapi("InvoicePayments");

const read = { kind: "scoped", scopes: [SCOPE.revenueSettlementsRead] } as const;
const write = { kind: "scoped", scopes: [SCOPE.revenueSettlementsWrite] } as const;
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const Id = z.object({ id: z.string() });
const noPayment = problemResponse("No such payment (not-found)");
const noInvoice = problemResponse("No such invoice (not-found)");
const noCustomer = problemResponse("No such customer (not-found)");
const tags = ["receivables"];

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

const paymentAnswer = (description: string) => ({ description, content: json(Payment) });
const conflicts = problemResponse(
  "invoice-void, invoice-overpaid (more than the invoice owes), payment-overapplied (more than the payment " +
    "has left), payment-customer-mismatch (an invoice of another customer), payment-void, payment-refunded, " +
    "payment-on-statement (it came with a carrier's statement: void that)",
);

const listPaymentsRoute = r(
  {
    method: "get",
    path: "/v1/payments",
    operationId: "payments.list",
    summary: "List payments received, oldest first",
    request: {
      query: listParamsSchema.extend({
        customerId: idField.optional(),
        receivedFrom: day("Received on or after").optional(),
        receivedTo: day("Received on or before").optional(),
        unapplied: z.enum(["true"]).optional().openapi({ description: "true: only those with credit left" }),
        includeVoid: z.enum(["true"]).optional(),
        q: singleLine(100).optional().openapi({ description: "Text in the reference or notes" }),
      }),
    },
    responses: {
      200: {
        description: "Payments",
        content: json(pageSchema(Payment)),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  },
  "read",
);

const getPaymentRoute = r(
  {
    method: "get",
    path: "/v1/payments/{id}",
    operationId: "payments.get",
    summary: "Read a payment, with what it paid",
    request: { params: Id },
    responses: { 200: paymentAnswer("The payment"), 404: noPayment },
  },
  "read",
);

const createPaymentRoute = r(
  {
    method: "post",
    path: "/v1/payments",
    operationId: "payments.create",
    summary: "Record a payment received",
    description:
      "Records one check, ACH or wire, and in the same write puts it against invoices of its customer " +
      "(applications) with any short pay or other adjustment the remittance shows. What it does not pay " +
      `stays on account as credit. ${IDEMPOTENT}`,
    request: { body: { content: json(PaymentCreate), required: true } },
    responses: {
      201: paymentAnswer("The payment"),
      400: problemResponse("A bad body (validation)"),
      404: problemResponse("No such customer or invoice (not-found)"),
      409: conflicts,
      ...keyResponses,
    },
  },
  "write",
);

const applyRoute = r(
  {
    method: "post",
    path: "/v1/payments/{id}/applications",
    operationId: "payments.apply",
    summary: "Put more of a payment against invoices",
    description: `Applies credit left on the payment, with any adjustments. ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(PaymentApply), required: true } },
    responses: {
      200: paymentAnswer("The payment"),
      400: problemResponse("A bad body (validation)"),
      404: noPayment,
      409: conflicts,
      ...keyResponses,
    },
  },
  "write",
);

const unapplyRoute = r(
  {
    method: "post",
    path: "/v1/payments/{id}/applications/{applicationId}/reverse",
    operationId: "payments.unapply",
    summary: "Take one application off",
    description: `The amount goes back on account; the application stays, reversed. ${IDEMPOTENT}`,
    request: {
      params: z.object({ id: z.string(), applicationId: z.string() }),
      body: { content: json(Reason), required: true },
    },
    responses: { 200: paymentAnswer("The payment"), 404: noPayment, ...keyResponses },
  },
  "write",
);

const voidPaymentRoute = r(
  {
    method: "post",
    path: "/v1/payments/{id}/void",
    operationId: "payments.void",
    summary: "Void a payment (a bounced check, a duplicate)",
    description:
      "Reverses its applications and the adjustments recorded with it; the invoices owe again. A payment " +
      `with a live refund is refused (409 payment-refunded). A void payment is left as it is. ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(Reason), required: true } },
    responses: { 200: paymentAnswer("The payment"), 404: noPayment, 409: conflicts, ...keyResponses },
  },
  "write",
);

const refundRoute = r(
  {
    method: "post",
    path: "/v1/payments/{id}/refunds",
    operationId: "payments.refund",
    summary: "Pay credit on account back",
    description: IDEMPOTENT,
    request: { params: Id, body: { content: json(RefundIn), required: true } },
    responses: { 200: paymentAnswer("The payment"), 404: noPayment, 409: conflicts, ...keyResponses },
  },
  "write",
);

const reverseRefundRoute = r(
  {
    method: "post",
    path: "/v1/payments/{id}/refunds/{refundId}/reverse",
    operationId: "payments.reverseRefund",
    summary: "Reverse a refund entered by mistake",
    description: IDEMPOTENT,
    request: { params: z.object({ id: z.string(), refundId: z.string() }) },
    responses: { 200: paymentAnswer("The payment"), 404: noPayment, ...keyResponses },
  },
  "write",
);

const matchRoute = r(
  {
    method: "post",
    path: "/v1/payments/match",
    operationId: "payments.match",
    summary: "Match a remittance to invoices still owed",
    description:
      "Finds, for each remittance line, the invoices still owed whose number, load number, customer " +
      "reference or stop reference (pickup or delivery number) it names, ignoring case, spaces and " +
      "punctuation, and suggests what to record. Writes nothing: post the payment you accept.",
    request: { body: { content: json(MatchIn), required: true } },
    responses: {
      200: { description: "Matches, one per line", content: json(z.object({ items: z.array(Match) })) },
      400: problemResponse("A bad body (validation)"),
    },
  },
  "read",
);

const invoiceMoneyRoute = r(
  {
    method: "get",
    path: "/v1/invoices/{id}/payments",
    operationId: "invoices.payments",
    summary: "An invoice's payments and adjustments, reversed ones included",
    request: { params: Id },
    responses: { 200: { description: "Its money", content: json(InvoiceMoney) }, 404: noInvoice },
  },
  "read",
);

const InvoiceAdjustmentIn = AdjustmentIn.omit({ invoiceId: true })
  .extend({
    paymentId: idField.optional().openapi({ description: "The payment whose remittance showed it" }),
  })
  .strict()
  .openapi("InvoiceAdjustmentCreate");

const adjustRoute = r(
  {
    method: "post",
    path: "/v1/invoices/{id}/adjustments",
    operationId: "invoices.adjust",
    summary: "Lower an invoice's balance without money",
    description:
      "A short pay (with its reason), a discount, a write-off or bad debt. It may not take off more than " +
      `the invoice owes (409 invoice-overpaid). ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(InvoiceAdjustmentIn), required: true } },
    responses: {
      201: { description: "The adjustment", content: json(Adjustment) },
      400: problemResponse("A bad body (validation)"),
      404: noInvoice,
      409: conflicts,
      ...keyResponses,
    },
  },
  "write",
);

const reverseAdjustmentRoute = r(
  {
    method: "post",
    path: "/v1/invoices/{id}/adjustments/{adjustmentId}/reverse",
    operationId: "invoices.reverseAdjustment",
    summary: "Reverse an adjustment",
    description: `The invoice owes the amount again; the adjustment stays, reversed. ${IDEMPOTENT}`,
    request: {
      params: z.object({ id: z.string(), adjustmentId: z.string() }),
      body: { content: json(Reason), required: true },
    },
    responses: {
      200: { description: "Its money", content: json(InvoiceMoney) },
      404: noInvoice,
      ...keyResponses,
    },
  },
  "write",
);

const listNotesRoute = r(
  {
    method: "get",
    path: "/v1/invoices/{id}/collection-notes",
    operationId: "invoices.collectionNotes",
    summary: "An invoice's collection notes, newest first",
    request: { params: Id },
    responses: {
      200: { description: "Notes", content: json(z.object({ items: z.array(CollectionNote) })) },
      404: noInvoice,
    },
  },
  "read",
);

const addNoteRoute = r(
  {
    method: "post",
    path: "/v1/invoices/{id}/collection-notes",
    operationId: "invoices.addCollectionNote",
    summary: "Log a collections call or email",
    description:
      "Notes are never changed or deleted. The latest note's follow-up day, or a promised day that " +
      `passes while money is still owed, raises receivables.follow_up. ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(CollectionNoteIn), required: true } },
    responses: {
      201: { description: "The note", content: json(CollectionNote) },
      400: problemResponse("A bad body (validation)"),
      404: noInvoice,
      ...keyResponses,
    },
  },
  "write",
);

const agingRoute = r(
  {
    method: "get",
    path: "/v1/receivables/aging",
    operationId: "receivables.aging",
    summary: "What customers owed as of a day, by age",
    description:
      "Counts what had happened by the end of the day where the fleet is: an aging for a past month's end " +
      "gives the same answer later. Buckets by days past due (basis due) or since the invoice date (basis invoice).",
    request: {
      query: z.object({
        asOf: day("Left out: today").optional(),
        basis: z.enum(["due", "invoice"]).default("due"),
        customerId: idField.optional(),
        detail: z
          .enum(["true"])
          .optional()
          .openapi({ description: "true: list each customer's open invoices" }),
      }),
    },
    responses: { 200: { description: "The aging", content: json(Aging) } },
  },
  "read",
);

const shortPaysRoute = r(
  {
    method: "get",
    path: "/v1/receivables/short-pays",
    operationId: "receivables.shortPays",
    summary: "Short pays by reason and customer",
    request: {
      query: z.object({
        from: day("From (inclusive). Left out: 90 days before to").optional(),
        to: day("To (inclusive). Left out: today").optional(),
        customerId: idField.optional(),
      }),
    },
    responses: { 200: { description: "The report", content: json(ShortPays) } },
  },
  "read",
);

const accountRoute = r(
  {
    method: "get",
    path: "/v1/customers/{id}/account",
    operationId: "customers.account",
    summary: "A customer's account: what it owes, its credit and how it pays",
    request: { params: Id },
    responses: { 200: { description: "The account", content: json(Account) }, 404: noCustomer },
  },
  "read",
);

const createStatementRoute = r(
  {
    method: "post",
    path: "/v1/customers/{id}/statements",
    operationId: "customers.createStatement",
    summary: "Make a statement of account, and email it if asked",
    description:
      "The PDF is kept. Sending needs email set up (409 email-unavailable) and an address (409 no-recipients). " +
      IDEMPOTENT,
    request: { params: Id, body: { content: json(StatementIn), required: true } },
    responses: {
      201: { description: "The statement", content: json(Statement) },
      404: noCustomer,
      409: problemResponse("email-unavailable, no-recipients"),
      ...keyResponses,
    },
  },
  "write",
);

const listStatementsRoute = r(
  {
    method: "get",
    path: "/v1/customers/{id}/statements",
    operationId: "customers.statements",
    summary: "A customer's statements, newest first (at most 200)",
    request: { params: Id },
    responses: {
      200: { description: "Statements", content: json(z.object({ items: z.array(Statement) })) },
      404: noCustomer,
    },
  },
  "read",
);

const statementPdfRoute = r(
  {
    method: "get",
    path: "/v1/customers/{id}/statements/{statementId}/pdf",
    operationId: "customers.statementPdf",
    summary: "A statement's PDF, as it was made",
    request: { params: z.object({ id: z.string(), statementId: z.string() }) },
    responses: {
      200: {
        description: "The PDF",
        content: { "application/pdf": { schema: z.string().openapi({ format: "binary" }) } },
      },
      404: problemResponse("No such statement (not-found)"),
    },
  },
  "read",
);

const noSuchPayment = () => notFound("Payment not found");
const noSuchInvoice = () => notFound("Invoice not found");
const noSuchCustomer = () => notFound("Customer not found");
type PaymentBody = z.infer<typeof Payment>;

function presentStatement(s: {
  id: string;
  customerId: string;
  asOf: string;
  recipients: string[];
  createdBy: string | null;
  createdAt: Date;
}): z.infer<typeof Statement> {
  return {
    id: s.id,
    customerId: s.customerId,
    asOf: s.asOf,
    recipients: s.recipients,
    pdf: `/v1/customers/${s.customerId}/statements/${s.id}/pdf`,
    createdBy: s.createdBy,
    createdAt: s.createdAt.toISOString(),
  };
}

export function mountReceivablesRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  // One write under its Idempotency-Key, as the caller is now.
  const run = async <T>(
    c: Context<PrincipalEnv>,
    method: string,
    status: 200 | 201,
    body: (tx: Tx, current: SignedIn) => Promise<T | undefined>,
    missing: () => Problem,
  ): Promise<T> => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, SCOPE.revenueSettlementsWrite);
    const { body: out } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      method,
      c.req.path,
      async (tx, current) => {
        const value = await body(tx, current);
        if (value === undefined) throw missing();
        return { status, body: value };
      },
      authority.config,
      authority.current,
    );
    return out as T;
  };
  const paymentWrite = (
    c: Context<PrincipalEnv>,
    status: 200 | 201,
    fn: (tx: Tx, current: SignedIn) => Promise<PaymentRecord | undefined>,
  ) =>
    run<PaymentBody>(
      c,
      "POST",
      status,
      async (tx, cur) => {
        const row = await fn(tx, cur);
        return row && (presentPayment(row) as PaymentBody);
      },
      noSuchPayment,
    );
  const today = () => fleetToday(deps.db, new Date());
  const customerExists = async (id: string | null) => {
    if (!id) return false;
    const [row] = await deps.db.select({ id: customer.id }).from(customer).where(eq(customer.id, id));
    return !!row;
  };
  const invoiceExists = async (id: string | null) => {
    if (!id) return false;
    const [row] = await deps.db.select({ id: invoice.id }).from(invoice).where(eq(invoice.id, id));
    return !!row;
  };

  app.openapi(listPaymentsRoute, async (c) => {
    const { limit, offset, total, cursor, customerId, receivedFrom, receivedTo, unapplied, includeVoid, q } =
      c.req.valid("query");
    const rows = canReadReceivables(caller(c))
      ? await listPayments(deps.db, {
          limit,
          offset,
          total,
          customerId,
          receivedFrom,
          receivedTo,
          unapplied: unapplied === "true",
          includeVoid: includeVoid === "true",
          q,
          ...(cursor ? { after: decodeIdCursor(cursor).id } : {}),
        })
      : nothingListed({ limit, total });
    const { items, ...more } = page(rows, limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((row) => presentPayment(row) as PaymentBody), ...more }, 200);
  });

  app.openapi(getPaymentRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findPayment(deps.db, id) : undefined;
    if (!row) throw noSuchPayment();
    return c.json(presentPayment(row) as PaymentBody, 200);
  });

  app.openapi(createPaymentRoute, async (c) => {
    const input = c.req.valid("json");
    const body = await paymentWrite(c, 201, (tx, cur) => createPayment(tx, cur, input));
    return c.json(body, 201);
  });

  app.openapi(applyRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const body = await paymentWrite(c, 200, (tx, cur) =>
      id === null ? Promise.resolve(undefined) : applyPayment(tx, cur, id, input),
    );
    return c.json(body, 200);
  });

  app.openapi(unapplyRoute, async (c) => {
    const params = c.req.valid("param");
    const id = idOf(params.id);
    const appId = idOf(params.applicationId);
    const { reason } = c.req.valid("json");
    const body = await paymentWrite(c, 200, (tx, cur) =>
      id === null || appId === null ? Promise.resolve(undefined) : unapply(tx, cur, id, appId, reason),
    );
    return c.json(body, 200);
  });

  app.openapi(voidPaymentRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const { reason } = c.req.valid("json");
    const body = await paymentWrite(c, 200, (tx, cur) =>
      id === null ? Promise.resolve(undefined) : voidPayment(tx, cur, id, reason),
    );
    return c.json(body, 200);
  });

  app.openapi(refundRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const body = await paymentWrite(c, 200, (tx, cur) =>
      id === null ? Promise.resolve(undefined) : refundPayment(tx, cur, id, input),
    );
    return c.json(body, 200);
  });

  app.openapi(reverseRefundRoute, async (c) => {
    const params = c.req.valid("param");
    const id = idOf(params.id);
    const refundId = idOf(params.refundId);
    const body = await paymentWrite(c, 200, (tx, cur) =>
      id === null || refundId === null ? Promise.resolve(undefined) : reverseRefund(tx, cur, id, refundId),
    );
    return c.json(body, 200);
  });

  app.openapi(matchRoute, async (c) => {
    const input = c.req.valid("json");
    const lines: RemittanceLine[] =
      input.csv !== undefined ? parseRemittanceCsv(input.csv) : (input.lines ?? []);
    if (lines.length > 2000) throw new Problem(400, "validation", "Bad Request", "At most 2000 lines");
    const items = await matchRemittance(deps.db, lines, input.customerId);
    return c.json({ items: items as Array<z.infer<typeof Match>> }, 200);
  });

  app.openapi(invoiceMoneyRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    if (!(await invoiceExists(id)) || !id) throw noSuchInvoice();
    return c.json(presentMoney(await invoiceMoney(deps.db, id)), 200);
  });

  app.openapi(adjustRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const body = await run(
      c,
      "POST",
      201,
      async (tx, cur) => {
        if (id === null) return undefined;
        const done = await addAdjustment(
          tx,
          cur,
          { ...input, invoiceId: id },
          await fleetToday(tx, new Date()),
        );
        return done && presentAdjustment(done.adjustment);
      },
      noSuchInvoice,
    );
    return c.json(body as z.infer<typeof Adjustment>, 201);
  });

  app.openapi(reverseAdjustmentRoute, async (c) => {
    const params = c.req.valid("param");
    const id = idOf(params.id);
    const adjId = idOf(params.adjustmentId);
    const { reason } = c.req.valid("json");
    const body = await run(
      c,
      "POST",
      200,
      async (tx, cur) => {
        if (id === null || adjId === null) return undefined;
        const inv = await reverseAdjustment(tx, cur, id, adjId, reason);
        return inv && presentMoney(await invoiceMoney(tx, id));
      },
      () => notFound("Adjustment not found"),
    );
    return c.json(body as z.infer<typeof InvoiceMoney>, 200);
  });

  app.openapi(listNotesRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    if (!(await invoiceExists(id)) || !id) throw noSuchInvoice();
    return c.json({ items: (await listCollectionNotes(deps.db, id)).map(presentCollectionNote) }, 200);
  });

  app.openapi(addNoteRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const body = await run(
      c,
      "POST",
      201,
      async (tx, cur) => {
        if (id === null) return undefined;
        const row = await addCollectionNote(tx, cur, id, input);
        return row && presentCollectionNote(row);
      },
      noSuchInvoice,
    );
    return c.json(body as z.infer<typeof CollectionNote>, 201);
  });

  app.openapi(agingRoute, async (c) => {
    const q = c.req.valid("query");
    const asOf = q.asOf ?? (await today());
    const body = await aging(deps.db, {
      asOf,
      basis: q.basis,
      customerId: q.customerId,
      detail: q.detail === "true",
    });
    return c.json(body, 200);
  });

  app.openapi(shortPaysRoute, async (c) => {
    const q = c.req.valid("query");
    const to = q.to ?? (await today());
    const from = q.from ?? addDays(to, -90);
    if (from > to) throw new Problem(400, "validation", "Bad Request", "from is after to");
    return c.json(await shortPays(deps.db, { from, to, customerId: q.customerId }), 200);
  });

  app.openapi(accountRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    if (!(await customerExists(id)) || !id) throw noSuchCustomer();
    return c.json(await account(deps.db, id, await today()), 200);
  });

  app.openapi(createStatementRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const body = await run(
      c,
      "POST",
      201,
      async (tx, cur) => {
        if (id === null) return undefined;
        const row = await createStatement(
          tx,
          cur,
          id,
          { asOf: input.asOf ?? (await fleetToday(tx, new Date())), send: input.send === true, to: input.to },
          { emailOn: await emailAvailable(tx, deps.config), messageIdDomain: emailDomain(deps.config) },
        );
        return row && presentStatement(row);
      },
      noSuchCustomer,
    );
    deps.jobs?.wake();
    return c.json(body as z.infer<typeof Statement>, 201);
  });

  app.openapi(listStatementsRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    if (!(await customerExists(id)) || !id) throw noSuchCustomer();
    return c.json({ items: (await listStatements(deps.db, id)).map(presentStatement) }, 200);
  });

  app.openapi(statementPdfRoute, async (c) => {
    const params = c.req.valid("param");
    const id = idOf(params.id);
    const sid = idOf(params.statementId);
    const row = id && sid ? await findStatement(deps.db, id, sid) : undefined;
    if (!row) throw notFound("Statement not found");
    return c.body(new Uint8Array(row.pdf) as Uint8Array<ArrayBuffer>, 200, {
      "content-type": "application/pdf",
      "content-length": String(row.pdf.length),
      "cache-control": "private, no-cache",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "content-disposition": contentDisposition(`Statement-${row.asOf}.pdf`),
    });
  });
}

function addDays(d: string, n: number) {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

function presentMoney(m: Awaited<ReturnType<typeof invoiceMoney>>): z.infer<typeof InvoiceMoney> {
  return {
    applications: m.applications.map((a) => ({
      id: a.id,
      paymentId: a.paymentId,
      method: a.method,
      reference: a.reference,
      receivedOn: a.receivedOn,
      amount: Number(a.amount),
      appliedOn: a.appliedOn,
      createdBy: a.createdBy,
      createdAt: a.createdAt.toISOString(),
      reversed: a.reversedAt
        ? { at: a.reversedAt.toISOString(), by: a.reversedBy ?? "", reason: a.reverseReason }
        : null,
    })),
    adjustments: m.adjustments.map((a) => presentAdjustment(a)),
  };
}
