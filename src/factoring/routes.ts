import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import {
  CUSTOMER_FACTORING_MODES,
  customer,
  FACTOR_ENTRY_KINDS,
  FACTOR_SENDS,
  SCHEDULE_STATUSES,
  SUBMIT_METHODS,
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
import { notFound, Problem } from "../http/problems.js";
import { renderInvoice } from "../invoices/delivery.js";
import { findInvoice } from "../invoices/store.js";
import { modulesHere } from "../modules/host.js";
import { classifyRoute } from "../policy/credentials.js";
import { presentEntry, presentFactor, presentSchedule } from "../policy/factoring.js";
import {
  addEntry,
  addToSchedule,
  archiveFactor,
  createFactor,
  createSchedule,
  customerFactoringOf,
  factorSummary,
  findFactor,
  findSchedule,
  fundSchedule,
  invoiceFactoring,
  listEntries,
  listFactors,
  listSchedules,
  MANUAL_ENTRY_KINDS,
  rejectFromSchedule,
  removeFromSchedule,
  reverseEntry,
  setCustomerFactoring,
  setInvoiceFactor,
  setNotice,
  submitSchedule,
  updateFactor,
} from "./store.js";

// Factoring over HTTP (decisions FC1 to FC8, docs/operations/factoring.md):
// factors and their terms, customers' factoring and notices of assignment,
// an invoice's assignment, schedules (draft, submitted, funded) and the
// factor ledger. Reads need revenue-settlements:read; writes
// revenue-settlements:write. Nothing here deletes but a draft's line.

const day = (description: string) =>
  z
    .string()
    .date()
    .openapi({ description: `${description}, YYYY-MM-DD` });
const amount = (description: string) =>
  z.number().positive().max(9_999_999_999.99).multipleOf(0.01).openapi({ description });
const nonNegative = (description: string) =>
  z.number().min(0).max(9_999_999_999.99).multipleOf(0.01).openapi({ description });
const percent = (description: string) =>
  z
    .number()
    .min(0)
    .max(100)
    .multipleOf(0.01)
    .openapi({ description: `${description}, a percent` });

const RemitTo = z
  .object({
    name: optionalLine(200).optional().openapi({ description: "Payee name, if not the factor's name" }),
    line1: singleLine(200),
    line2: optionalLine(200).optional(),
    city: singleLine(100),
    state: singleLine(50),
    postalCode: optionalLine(20).optional(),
    country: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .default("US"),
  })
  .strict();

const Factor = z
  .object({
    id: z.string(),
    name: z.string(),
    remitTo: z.object({
      name: z.string().nullable(),
      line1: z.string(),
      line2: z.string().nullable(),
      city: z.string(),
      state: z.string(),
      postalCode: z.string().nullable(),
      country: z.string(),
    }),
    email: z.string().nullable(),
    phone: z.string().nullable(),
    portalUrl: z.string().nullable(),
    module: z.string().nullable().openapi({
      description:
        "The module that connects the factor's own system; schedules can then be submitted with method module",
    }),
    sends: z.enum(FACTOR_SENDS).openapi({
      description: "factor_sends: the factor sends invoices to debtors. carrier_sends: the fleet does",
    }),
    advanceRate: z.number(),
    feePercent: z.number(),
    reservePercent: z.number(),
    recourseDays: z.number().int().nullable().openapi({
      description: "Days after funding before an unpaid invoice can be charged back; null: non-recourse",
    }),
    isDefault: z.boolean(),
    notes: z.string().nullable(),
    archivedAt: z.string().datetime().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("Factor");

const FactorFields = {
  name: singleLine(200),
  remitTo: RemitTo,
  email: z.string().email().max(320).nullable().optional(),
  phone: optionalLine(40).optional(),
  portalUrl: z.string().url().max(2000).startsWith("https://").nullable().optional(),
  module: z.string().max(32).nullable().optional().openapi({
    description: "A loaded module with a factoring backend, by name (409 module-unavailable otherwise)",
  }),
  sends: z.enum(FACTOR_SENDS).optional(),
  advanceRate: percent(
    "What it advances of an invoice, before or after its fee: when advance, fee and reserve come to 100 or less " +
      "(90, 3 and 7), the advance is taken as after the fee",
  ),
  feePercent: percent("Its fee on an invoice"),
  reservePercent: percent("What it holds back until the debtor pays"),
  recourseDays: z.number().int().min(1).max(365).nullable().optional(),
  isDefault: z
    .boolean()
    .optional()
    .openapi({ description: "The factor a factored customer uses unless it names one" }),
  notes: multiLine(10_000).nullable().optional(),
};
const FactorCreate = z.object(FactorFields).strict().openapi("FactorCreate");
const FactorPatch = z.object(FactorFields).partial().strict().openapi("FactorPatch");

const Notice = z.object({
  factorId: z.string(),
  factorName: z.string(),
  sentOn: z.string().nullable(),
  acknowledgedOn: z.string().nullable(),
  documentId: z.string().nullable(),
  releasedOn: z.string().nullable(),
  releaseDocumentId: z.string().nullable(),
});
const CustomerFactoring = z
  .object({
    customerId: z.string(),
    mode: z.enum(CUSTOMER_FACTORING_MODES).openapi({
      description:
        "factored: its invoices are assigned to the factor when issued. no_buy: the factor will not buy them. direct: not factored",
    }),
    factorId: z
      .string()
      .nullable()
      .openapi({ description: "Factored with this factor; null: the default factor" }),
    notices: z.array(Notice),
  })
  .openapi("CustomerFactoring");
const CustomerFactoringIn = z
  .object({ mode: z.enum(CUSTOMER_FACTORING_MODES), factorId: idField.nullable().optional() })
  .strict()
  .openapi("CustomerFactoringUpdate");
const NoticeIn = z
  .object({
    sentOn: day("The day the notice of assignment went to the customer").nullable().optional(),
    acknowledgedOn: day("The day the customer acknowledged it").nullable().optional(),
    documentId: idField.nullable().optional().openapi({ description: "A notice_of_assignment document" }),
    releasedOn: day("The day the factor released the customer").nullable().optional(),
    releaseDocumentId: idField.nullable().optional().openapi({ description: "A letter_of_release document" }),
  })
  .strict()
  .openapi("FactorNoticeUpdate");

const InvoiceFactoring = z
  .object({
    invoiceId: z.string(),
    factor: z.object({ id: z.string(), name: z.string(), sends: z.enum(FACTOR_SENDS) }).nullable(),
    notice: z
      .object({
        sentOn: z.string().nullable(),
        acknowledgedOn: z.string().nullable(),
        releasedOn: z.string().nullable(),
        documentId: z.string().nullable(),
      })
      .nullable(),
    noticeAcknowledged: z.boolean().openapi({
      description:
        "false: the customer has not acknowledged the factor's notice and may pay the fleet instead",
    }),
    schedule: z
      .object({
        id: z.string(),
        number: z.number().int(),
        status: z.enum(SCHEDULE_STATUSES),
        amount: z.number(),
      })
      .nullable(),
    fundedOn: z.string().nullable(),
    recourseOn: z
      .string()
      .nullable()
      .openapi({ description: "From this day the factor may charge it back if unpaid (recourse factors)" }),
  })
  .openapi("InvoiceFactoring");

const Schedule = z
  .object({
    id: z.string(),
    factorId: z.string(),
    factorName: z.string(),
    number: z.number().int(),
    status: z.enum(SCHEDULE_STATUSES),
    invoices: z.array(
      z.object({
        invoiceId: z.string(),
        invoiceNumber: z.string(),
        customerId: z.string(),
        customerName: z.string(),
        amount: z.number().openapi({ description: "The balance offered when it was put on" }),
        rejected: z.object({ at: z.string().datetime(), by: z.string(), reason: z.string() }).nullable(),
      }),
    ),
    total: z.number(),
    submitted: z
      .object({
        at: z.string().datetime(),
        by: z.string(),
        method: z.enum(SUBMIT_METHODS),
        reference: z.string().nullable(),
      })
      .nullable(),
    submitError: z
      .string()
      .nullable()
      .openapi({ description: "Why the factor's module last failed to submit it; it is a draft again" }),
    funded: z
      .object({ on: z.string(), at: z.string().datetime(), by: z.string(), deposit: z.number() })
      .nullable(),
    pdf: z.string().nullable().openapi({ description: "Where to get the schedule PDF, once submitted" }),
    notes: z.string().nullable(),
    createdBy: z.string(),
    createdAt: z.string().datetime(),
  })
  .openapi("FactoringSchedule");

const ScheduleCreate = z
  .object({
    factorId: idField,
    invoiceIds: z.array(idField).max(500).optional(),
    notes: multiLine(10_000).nullable().optional(),
  })
  .strict()
  .openapi("FactoringScheduleCreate");
const InvoiceIds = z.object({ invoiceIds: z.array(idField).min(1).max(500) }).strict();
const SubmitIn = z
  .object({
    method: z.enum(SUBMIT_METHODS).openapi({
      description:
        "email: send the schedule and each invoice to the factor. portal: record an upload done by hand. " +
        "module: hand it to the factor's module, which submits it to the factor's system (status submitting until it accepts)",
    }),
    to: z
      .array(z.string().email())
      .max(20)
      .optional()
      .openapi({ description: "Email: instead of the factor's address" }),
    reference: optionalLine(100)
      .optional()
      .openapi({ description: "The portal's batch or confirmation number" }),
    note: optionalLine(1000).optional(),
  })
  .strict()
  .openapi("FactoringScheduleSubmit");
const Reason = z.object({ reason: singleLine(500) }).strict();
const FundIn = z
  .object({
    fundedOn: day("The day the factor paid"),
    deposit: nonNegative("What was deposited"),
    lines: z
      .array(
        z
          .object({
            invoiceId: idField,
            advance: nonNegative("Advanced on it").optional(),
            fee: nonNegative("Its fee").optional(),
            reserve: nonNegative("Held in reserve").optional(),
          })
          .strict(),
      )
      .max(500)
      .optional()
      .openapi({ description: "Left out (or a field left out): worked out from the factor's terms" }),
    otherFees: nonNegative("Wire, ACH or schedule fees taken from the deposit").optional(),
    note: optionalLine(1000).optional(),
  })
  .strict()
  .openapi("FactoringScheduleFund");

const Entry = z
  .object({
    id: z.string(),
    factorId: z.string(),
    kind: z.enum(FACTOR_ENTRY_KINDS),
    amount: z.number(),
    signedAmount: z.number().openapi({ description: "Negative for a reversal" }),
    entryOn: z.string(),
    invoiceId: z.string().nullable(),
    scheduleId: z.string().nullable(),
    reversesId: z.string().nullable(),
    reference: z
      .string()
      .nullable()
      .openapi({ description: "The factor's id for a movement its module reported" }),
    note: z.string().nullable(),
    createdBy: z.string().nullable().openapi({ description: "Null: reported by the factor's module" }),
    createdAt: z.string().datetime(),
  })
  .openapi("FactorEntry");
const EntryIn = z
  .object({
    kind: z.enum(MANUAL_ENTRY_KINDS),
    amount: amount("The amount"),
    entryOn: day("The day on the factor's report"),
    invoiceId: idField.nullable().optional(),
    note: optionalLine(1000).optional(),
  })
  .strict()
  .openapi("FactorEntryCreate");
const ReverseIn = z
  .object({ entryOn: day("The day it is reversed"), note: optionalLine(1000).optional() })
  .strict();

const Summary = z
  .object({
    factorId: z.string(),
    from: z.string().nullable(),
    to: z.string().nullable(),
    factored: z.number().openapi({ description: "Invoice amounts on funded schedules" }),
    advanced: z.number(),
    fees: z.number(),
    chargebacks: z.number(),
    chargebackFees: z.number(),
    otherFees: z.number(),
    repurchased: z.number(),
    reserveHeld: z
      .number()
      .openapi({ description: "Reserve held less released: what the factor still holds" }),
    costPercent: z.number().nullable().openapi({ description: "All fees as a percent of what was factored" }),
    chargebackPercent: z.number().nullable(),
    customers: z.array(
      z.object({
        customerId: z.string(),
        customerName: z.string(),
        factored: z.number(),
        fees: z.number(),
        chargebacks: z.number(),
        costPercent: z.number().nullable(),
        chargebackPercent: z.number().nullable(),
      }),
    ),
  })
  .openapi("FactorSummary");

const read = { kind: "scoped", scopes: [SCOPE.revenueSettlementsRead] } as const;
const write = { kind: "scoped", scopes: [SCOPE.revenueSettlementsWrite] } as const;
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const Id = z.object({ id: z.string() });
const tags = ["factoring"];
const noFactor = problemResponse("No such factor (not-found)");
const noSchedule = problemResponse("No such schedule (not-found)");
const bad = problemResponse("A bad body (validation)");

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

const listFactorsRoute = r(
  {
    method: "get",
    path: "/v1/factors",
    operationId: "factors.list",
    summary: "Factoring companies, by name",
    request: {
      query: z.object({
        archived: z.enum(["true"]).optional().openapi({ description: "true: archived ones too" }),
      }),
    },
    responses: { 200: { description: "Factors", content: json(z.object({ items: z.array(Factor) })) } },
  },
  "read",
);
const createFactorRoute = r(
  {
    method: "post",
    path: "/v1/factors",
    operationId: "factors.create",
    summary: "Add a factoring company and its terms",
    description: `The terms prefill funding; the remit-to prints on its invoices. ${IDEMPOTENT}`,
    request: { body: { content: json(FactorCreate), required: true } },
    responses: {
      201: { description: "The factor", content: json(Factor) },
      400: bad,
      409: problemResponse("name-taken, module-unavailable"),
      ...keyResponses,
    },
  },
  "write",
);
const getFactorRoute = r(
  {
    method: "get",
    path: "/v1/factors/{id}",
    operationId: "factors.get",
    summary: "A factor",
    request: { params: Id },
    responses: { 200: { description: "The factor", content: json(Factor) }, 404: noFactor },
  },
  "read",
);
const updateFactorRoute = r(
  {
    method: "patch",
    path: "/v1/factors/{id}",
    operationId: "factors.update",
    summary: "Change a factor",
    description:
      "Changes only the fields named. New terms apply to schedules funded after; a changed remit-to prints on " +
      `invoices rendered after. ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(FactorPatch), required: true } },
    responses: {
      200: { description: "The factor", content: json(Factor) },
      400: bad,
      404: noFactor,
      409: problemResponse("name-taken, factor-archived, module-unavailable"),
      ...keyResponses,
    },
  },
  "write",
);
const archiveFactorRoute = r(
  {
    method: "post",
    path: "/v1/factors/{id}/archive",
    operationId: "factors.archive",
    summary: "Archive a factor",
    description: `It takes no new invoices or schedules; its ledger stays. Refused while a schedule is not funded (409 factor-in-use). ${IDEMPOTENT}`,
    request: { params: Id },
    responses: {
      200: { description: "The factor", content: json(Factor) },
      404: noFactor,
      409: problemResponse("factor-in-use"),
      ...keyResponses,
    },
  },
  "write",
);
const ledgerRoute = r(
  {
    method: "get",
    path: "/v1/factors/{id}/ledger",
    operationId: "factors.ledger",
    summary: "Every money movement with a factor, oldest first (at most 5000)",
    request: { params: Id, query: z.object({ invoiceId: idField.optional() }) },
    responses: {
      200: { description: "Entries", content: json(z.object({ items: z.array(Entry) })) },
      404: noFactor,
    },
  },
  "read",
);
const addEntryRoute = r(
  {
    method: "post",
    path: "/v1/factors/{id}/entries",
    operationId: "factors.addEntry",
    summary: "Record a movement from the factor's report",
    description:
      "A reserve release, a chargeback and its fee, a repurchase or another fee. A chargeback or repurchase " +
      "of an invoice ends its assignment: it prints the fleet's remit-to again and is collected directly. " +
      IDEMPOTENT,
    request: { params: Id, body: { content: json(EntryIn), required: true } },
    responses: {
      201: { description: "The entry", content: json(Entry) },
      400: bad,
      404: noFactor,
      409: problemResponse(
        "invoice-not-factored, invoice-not-funded (a chargeback or repurchase of one not bought)",
      ),
      ...keyResponses,
    },
  },
  "write",
);
const reverseEntryRoute = r(
  {
    method: "post",
    path: "/v1/factors/{id}/entries/{entryId}/reverse",
    operationId: "factors.reverseEntry",
    summary: "Reverse an entry made by mistake",
    description: `Adds an entry counted the other way; once only. ${IDEMPOTENT}`,
    request: {
      params: z.object({ id: z.string(), entryId: z.string() }),
      body: { content: json(ReverseIn), required: true },
    },
    responses: {
      200: { description: "The reversing entry", content: json(Entry) },
      404: problemResponse("No such entry (not-found)"),
      409: problemResponse("entry-reversal"),
      ...keyResponses,
    },
  },
  "write",
);
const summaryRoute = r(
  {
    method: "get",
    path: "/v1/factors/{id}/summary",
    operationId: "factors.summary",
    summary: "What a factor holds and what factoring costs, overall and by customer",
    request: {
      params: Id,
      query: z.object({ from: day("From (inclusive)").optional(), to: day("To (inclusive)").optional() }),
    },
    responses: { 200: { description: "The summary", content: json(Summary) }, 404: noFactor },
  },
  "read",
);

const getCustomerFactoringRoute = r(
  {
    method: "get",
    path: "/v1/customers/{id}/factoring",
    operationId: "customers.factoring",
    summary: "A customer's factoring and its notices of assignment",
    request: { params: Id },
    responses: {
      200: { description: "Its factoring", content: json(CustomerFactoring) },
      404: problemResponse("No such customer (not-found)"),
    },
  },
  "read",
);
const setCustomerFactoringRoute = r(
  {
    method: "put",
    path: "/v1/customers/{id}/factoring",
    operationId: "customers.setFactoring",
    summary: "Set whether a customer's invoices are factored",
    description: `Applies to invoices issued after; assign one already issued with PUT /v1/invoices/{id}/factoring. ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(CustomerFactoringIn), required: true } },
    responses: {
      200: { description: "Its factoring", content: json(CustomerFactoring) },
      400: bad,
      404: problemResponse("No such customer (not-found)"),
      409: problemResponse("factor-archived"),
      ...keyResponses,
    },
  },
  "write",
);
const setNoticeRoute = r(
  {
    method: "put",
    path: "/v1/customers/{id}/factoring/notices/{factorId}",
    operationId: "customers.setFactorNotice",
    summary: "Record a notice of assignment's progress",
    description: `Only the fields given change. ${IDEMPOTENT}`,
    request: {
      params: z.object({ id: z.string(), factorId: z.string() }),
      body: { content: json(NoticeIn), required: true },
    },
    responses: {
      200: { description: "Its factoring", content: json(CustomerFactoring) },
      400: bad,
      404: problemResponse("No such customer (not-found)"),
      ...keyResponses,
    },
  },
  "write",
);

const getInvoiceFactoringRoute = r(
  {
    method: "get",
    path: "/v1/invoices/{id}/factoring",
    operationId: "invoices.factoring",
    summary: "An invoice's factor, notice, schedule and recourse day",
    request: { params: Id },
    responses: {
      200: { description: "Its factoring", content: json(InvoiceFactoring) },
      404: problemResponse("No such invoice (not-found)"),
    },
  },
  "read",
);
const setInvoiceFactoringRoute = r(
  {
    method: "put",
    path: "/v1/invoices/{id}/factoring",
    operationId: "invoices.setFactoring",
    summary: "Assign an invoice to a factor, or take it back",
    description:
      "The PDF is rendered again with the factor's remit-to (or the fleet's). Refused once it is on a schedule " +
      `(409 invoice-on-schedule). ${IDEMPOTENT}`,
    request: {
      params: Id,
      body: { content: json(z.object({ factorId: idField.nullable() }).strict()), required: true },
    },
    responses: {
      200: { description: "Its factoring", content: json(InvoiceFactoring) },
      400: bad,
      404: problemResponse("No such invoice (not-found)"),
      409: problemResponse("invoice-void, invoice-on-schedule, factor-archived"),
      ...keyResponses,
    },
  },
  "write",
);

const listSchedulesRoute = r(
  {
    method: "get",
    path: "/v1/factoring/schedules",
    operationId: "factoringSchedules.list",
    summary: "Schedules, newest first (at most 200)",
    request: {
      query: z.object({ factorId: idField.optional(), status: z.enum(SCHEDULE_STATUSES).optional() }),
    },
    responses: { 200: { description: "Schedules", content: json(z.object({ items: z.array(Schedule) })) } },
  },
  "read",
);
const createScheduleRoute = r(
  {
    method: "post",
    path: "/v1/factoring/schedules",
    operationId: "factoringSchedules.create",
    summary: "Start a schedule of invoices to offer a factor",
    description:
      "Each invoice must be assigned to the factor, owe money and be on no other live schedule. " +
      IDEMPOTENT,
    request: { body: { content: json(ScheduleCreate), required: true } },
    responses: {
      201: { description: "The draft", content: json(Schedule) },
      400: bad,
      404: problemResponse("No such invoice (not-found)"),
      409: problemResponse(
        "factor-archived, invoice-void, invoice-not-factored, invoice-paid, invoice-on-schedule",
      ),
      ...keyResponses,
    },
  },
  "write",
);
const getScheduleRoute = r(
  {
    method: "get",
    path: "/v1/factoring/schedules/{id}",
    operationId: "factoringSchedules.get",
    summary: "A schedule",
    request: { params: Id },
    responses: { 200: { description: "The schedule", content: json(Schedule) }, 404: noSchedule },
  },
  "read",
);
const addInvoicesRoute = r(
  {
    method: "post",
    path: "/v1/factoring/schedules/{id}/invoices",
    operationId: "factoringSchedules.addInvoices",
    summary: "Put invoices on a draft schedule",
    description: IDEMPOTENT,
    request: { params: Id, body: { content: json(InvoiceIds), required: true } },
    responses: {
      200: { description: "The schedule", content: json(Schedule) },
      400: bad,
      404: noSchedule,
      409: problemResponse(
        "schedule-state, invoice-void, invoice-not-factored, invoice-paid, invoice-on-schedule",
      ),
      ...keyResponses,
    },
  },
  "write",
);
const removeInvoiceRoute = r(
  {
    method: "delete",
    path: "/v1/factoring/schedules/{id}/invoices/{invoiceId}",
    operationId: "factoringSchedules.removeInvoice",
    summary: "Take an invoice off a draft schedule",
    description: IDEMPOTENT,
    request: { params: z.object({ id: z.string(), invoiceId: z.string() }) },
    responses: {
      200: { description: "The schedule", content: json(Schedule) },
      404: noSchedule,
      409: problemResponse("schedule-state"),
      ...keyResponses,
    },
  },
  "write",
);
const submitRoute = r(
  {
    method: "post",
    path: "/v1/factoring/schedules/{id}/submit",
    operationId: "factoringSchedules.submit",
    summary: "Submit a schedule to its factor",
    description:
      "Makes the schedule PDF. By email: queues the schedule and each invoice (with the documents the customer " +
      "requires) to the factor. By portal: records the upload. Each invoice's sending is recorded with method " +
      `factoring. ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(SubmitIn), required: true } },
    responses: {
      200: { description: "The schedule", content: json(Schedule) },
      400: bad,
      404: noSchedule,
      409: problemResponse(
        "schedule-state, schedule-empty, factor-archived, factor-no-module, no-recipients, email-off, documents-missing, attachments-too-large",
      ),
      ...keyResponses,
    },
  },
  "write",
);
const rejectRoute = r(
  {
    method: "post",
    path: "/v1/factoring/schedules/{id}/invoices/{invoiceId}/reject",
    operationId: "factoringSchedules.reject",
    summary: "Record that the factor declined an invoice",
    description:
      "On a submitted schedule. The invoice is no longer assigned and prints the fleet's remit-to again. " +
      IDEMPOTENT,
    request: {
      params: z.object({ id: z.string(), invoiceId: z.string() }),
      body: { content: json(Reason), required: true },
    },
    responses: {
      200: { description: "The schedule", content: json(Schedule) },
      404: noSchedule,
      409: problemResponse("schedule-state"),
      ...keyResponses,
    },
  },
  "write",
);
const fundRoute = r(
  {
    method: "post",
    path: "/v1/factoring/schedules/{id}/fund",
    operationId: "factoringSchedules.fund",
    summary: "Record the factor's purchase of a schedule",
    description:
      "Writes an advance, fee and reserve entry per invoice (from the factor's terms unless given) and any other " +
      "fees. Advances less fees and other fees must come to the deposit to the cent (409 funding-mismatch, with " +
      `the lines worked out). ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(FundIn), required: true } },
    responses: {
      200: { description: "The schedule", content: json(Schedule) },
      400: bad,
      404: noSchedule,
      409: problemResponse("schedule-state, schedule-empty, funding-mismatch"),
      ...keyResponses,
    },
  },
  "write",
);
const schedulePdfRoute = r(
  {
    method: "get",
    path: "/v1/factoring/schedules/{id}/pdf",
    operationId: "factoringSchedules.pdf",
    summary: "A submitted schedule's PDF, as it was sent",
    request: { params: Id },
    responses: {
      200: {
        description: "The PDF",
        content: { "application/pdf": { schema: z.string().openapi({ format: "binary" }) } },
      },
      404: noSchedule,
    },
  },
  "read",
);

const noSuchFactor = () => notFound("Factor not found");
const noSuchSchedule = () => notFound("Schedule not found");
const noSuchInvoice = () => notFound("Invoice not found");
const noSuchCustomer = () => notFound("Customer not found");
type ScheduleBody = z.infer<typeof Schedule>;
type FactorBody = z.infer<typeof Factor>;
type EntryBody = z.infer<typeof Entry>;

export function mountFactoringRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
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
  const scheduleWrite = (
    c: Context<PrincipalEnv>,
    method: string,
    status: 200 | 201,
    fn: (tx: Tx, current: SignedIn) => Promise<Parameters<typeof presentSchedule>[0] | undefined>,
  ) =>
    run<ScheduleBody>(
      c,
      method,
      status,
      async (tx, cur) => {
        const s = await fn(tx, cur);
        return s && (presentSchedule(s) as ScheduleBody);
      },
      noSuchSchedule,
    );
  // A factor's module must be loaded and offer a factoring backend.
  const checkModule = (name: string | null | undefined) => {
    if (!name) return;
    if (!modulesHere(deps.modules).find((m) => m.def.name === name)?.def.factoring) {
      throw new Problem(
        409,
        "module-unavailable",
        "Conflict",
        `No loaded module ${name} offers a factoring backend`,
      );
    }
  };
  const customerExists = async (id: string | null) => {
    if (!id) return false;
    const [row] = await deps.db.select({ id: customer.id }).from(customer).where(eq(customer.id, id));
    return !!row;
  };

  app.openapi(listFactorsRoute, async (c) => {
    const rows = await listFactors(deps.db, c.req.valid("query").archived === "true");
    return c.json({ items: rows.map((f) => presentFactor(f) as FactorBody) }, 200);
  });

  app.openapi(createFactorRoute, async (c) => {
    const input = c.req.valid("json");
    checkModule(input.module);
    const body = await run(
      c,
      "POST",
      201,
      async (tx, cur) => presentFactor(await createFactor(tx, cur, input)),
      noSuchFactor,
    );
    return c.json(body as FactorBody, 201);
  });

  app.openapi(getFactorRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const f = id ? await findFactor(deps.db, id) : undefined;
    if (!f) throw noSuchFactor();
    return c.json(presentFactor(f) as FactorBody, 200);
  });

  app.openapi(updateFactorRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const patch = c.req.valid("json");
    checkModule(patch.module);
    const body = await run(
      c,
      "PATCH",
      200,
      async (tx, cur) => {
        if (!id) return undefined;
        const f = await updateFactor(tx, cur, id, patch);
        return f && presentFactor(f);
      },
      noSuchFactor,
    );
    return c.json(body as FactorBody, 200);
  });

  app.openapi(archiveFactorRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const body = await run(
      c,
      "POST",
      200,
      async (tx, cur) => {
        if (!id) return undefined;
        const f = await archiveFactor(tx, cur, id);
        return f && presentFactor(f);
      },
      noSuchFactor,
    );
    return c.json(body as FactorBody, 200);
  });

  app.openapi(ledgerRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    if (!id || !(await findFactor(deps.db, id))) throw noSuchFactor();
    const rows = await listEntries(deps.db, id, c.req.valid("query").invoiceId);
    return c.json({ items: rows.map((e) => presentEntry(e) as EntryBody) }, 200);
  });

  app.openapi(addEntryRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const body = await run(
      c,
      "POST",
      201,
      async (tx, cur) => {
        if (!id) return undefined;
        const e = await addEntry(tx, cur, id, input);
        return e && presentEntry(e);
      },
      noSuchFactor,
    );
    return c.json(body as EntryBody, 201);
  });

  app.openapi(reverseEntryRoute, async (c) => {
    const params = c.req.valid("param");
    const id = idOf(params.id);
    const entryId = idOf(params.entryId);
    const input = c.req.valid("json");
    const body = await run(
      c,
      "POST",
      200,
      async (tx, cur) => {
        if (!id || !entryId) return undefined;
        const e = await reverseEntry(tx, cur, id, entryId, input);
        return e && presentEntry(e);
      },
      () => notFound("Entry not found"),
    );
    return c.json(body as EntryBody, 200);
  });

  app.openapi(summaryRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    if (!id || !(await findFactor(deps.db, id))) throw noSuchFactor();
    const { from, to } = c.req.valid("query");
    return c.json(await factorSummary(deps.db, id, from, to), 200);
  });

  app.openapi(getCustomerFactoringRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    if (!id || !(await customerExists(id))) throw noSuchCustomer();
    return c.json(await customerFactoringOf(deps.db, id), 200);
  });

  app.openapi(setCustomerFactoringRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const body = await run(
      c,
      "PUT",
      200,
      async (tx, cur) => (id ? setCustomerFactoring(tx, cur, id, input) : undefined),
      noSuchCustomer,
    );
    return c.json(body, 200);
  });

  app.openapi(setNoticeRoute, async (c) => {
    const params = c.req.valid("param");
    const id = idOf(params.id);
    const factorId = idOf(params.factorId);
    const input = c.req.valid("json");
    const body = await run(
      c,
      "PUT",
      200,
      async (tx, cur) => {
        if (!id) return undefined;
        if (!factorId) throw noSuchFactor();
        return setNotice(tx, cur, id, factorId, input);
      },
      noSuchCustomer,
    );
    return c.json(body, 200);
  });

  app.openapi(getInvoiceFactoringRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const inv = id ? await findInvoice(deps.db, id) : undefined;
    if (!inv) throw noSuchInvoice();
    return c.json(await invoiceFactoring(deps.db, inv), 200);
  });

  app.openapi(setInvoiceFactoringRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const { factorId } = c.req.valid("json");
    const body = await run(
      c,
      "PUT",
      200,
      async (tx, cur) => {
        if (!id) return undefined;
        const inv = await setInvoiceFactor(tx, cur, id, factorId);
        if (!inv) return undefined;
        await renderInvoice(tx, cur, id);
        return invoiceFactoring(tx, inv);
      },
      noSuchInvoice,
    );
    return c.json(body, 200);
  });

  app.openapi(listSchedulesRoute, async (c) => {
    const rows = await listSchedules(deps.db, c.req.valid("query"));
    return c.json({ items: rows.map((s) => presentSchedule(s) as ScheduleBody) }, 200);
  });

  app.openapi(createScheduleRoute, async (c) => {
    const input = c.req.valid("json");
    const body = await scheduleWrite(c, "POST", 201, (tx, cur) => createSchedule(tx, cur, input));
    return c.json(body, 201);
  });

  app.openapi(getScheduleRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const s = id ? await findSchedule(deps.db, id) : undefined;
    if (!s) throw noSuchSchedule();
    return c.json(presentSchedule(s) as ScheduleBody, 200);
  });

  app.openapi(addInvoicesRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const { invoiceIds } = c.req.valid("json");
    const body = await scheduleWrite(c, "POST", 200, async (tx, cur) =>
      id ? addToSchedule(tx, cur, id, invoiceIds) : undefined,
    );
    return c.json(body, 200);
  });

  app.openapi(removeInvoiceRoute, async (c) => {
    const params = c.req.valid("param");
    const id = idOf(params.id);
    const invoiceId = idOf(params.invoiceId);
    const body = await scheduleWrite(c, "DELETE", 200, async (tx, cur) =>
      id && invoiceId ? removeFromSchedule(tx, cur, id, invoiceId) : undefined,
    );
    return c.json(body, 200);
  });

  app.openapi(submitRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const body = await scheduleWrite(c, "POST", 200, async (tx, cur) =>
      id
        ? submitSchedule(tx, cur, id, input, {
            emailOn: await emailAvailable(tx, deps.config),
            messageIdDomain: emailDomain(deps.config),
            today: await fleetToday(tx, new Date()),
          })
        : undefined,
    );
    deps.jobs?.wake();
    return c.json(body, 200);
  });

  app.openapi(rejectRoute, async (c) => {
    const params = c.req.valid("param");
    const id = idOf(params.id);
    const invoiceId = idOf(params.invoiceId);
    const { reason } = c.req.valid("json");
    const body = await scheduleWrite(c, "POST", 200, async (tx, cur) =>
      id && invoiceId ? rejectFromSchedule(tx, cur, id, invoiceId, reason) : undefined,
    );
    return c.json(body, 200);
  });

  app.openapi(fundRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const body = await scheduleWrite(c, "POST", 200, async (tx, cur) =>
      id ? fundSchedule(tx, cur, id, input) : undefined,
    );
    return c.json(body, 200);
  });

  app.openapi(schedulePdfRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const s = id ? await findSchedule(deps.db, id) : undefined;
    if (!s?.pdf) throw notFound("Schedule PDF not found");
    return c.body(new Uint8Array(s.pdf) as Uint8Array<ArrayBuffer>, 200, {
      "content-type": "application/pdf",
      "content-length": String(s.pdf.length),
      "cache-control": "private, no-cache",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "content-disposition": contentDisposition(`Schedule-${s.factorName}-${s.scheduleNumber}.pdf`),
    });
  });
}
