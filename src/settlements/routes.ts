import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { currentAuthority } from "../core/auth/authority.js";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { covers, SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import {
  ESCROW_ENTRY_KINDS,
  MINIMUM_PAY_BASES,
  PAY_ADJUSTMENT_KINDS,
  PAY_DEDUCTION_FREQUENCIES,
  PAY_DEDUCTION_KINDS,
  PAY_FREQUENCIES,
  SETTLEMENT_LINE_KINDS,
  SETTLEMENT_PAY_METHODS,
  SETTLEMENT_STATUSES,
} from "../db/schema/index.js";
import { contentDisposition } from "../documents/routes.js";
import { caller, IDEMPOTENT, idField, idOf, keyResponses, optionalLine } from "../fleet/http.js";
import { multiLine, problemResponse, singleLine } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page, pageSchema } from "../http/pagination.js";
import { insufficientScope, notFound } from "../http/problems.js";
import { placeOf, sortedPageSchema, sortParam } from "../http/sorting.js";
import { countNow } from "../perDiem/count.js";
import { classifyRoute } from "../policy/credentials.js";
import {
  adjustmentViewOf,
  canReadDriverPay,
  canReadSettlement,
  deductionViewOf,
  escrowAccountViewOf,
  escrowEntryViewOf,
  presentSettlement,
  settlementListFilter,
} from "../policy/settlements.js";
import { tenantPaySchedule } from "./compute.js";
import { renderSettlementPdf } from "./pdf.js";
import { checkSchedule } from "./schedule.js";
import {
  approveSettlement,
  createAdjustment,
  createDeduction,
  createEscrowAccount,
  createSettlement,
  deductionBalances,
  deleteSettlement,
  escrowBalances,
  escrowEntriesOf,
  findAdjustment,
  findEscrowAccount,
  findSettlement,
  listAdjustments,
  listDeductions,
  listSettlements,
  paySettlement,
  postEscrowEntry,
  reopenSettlement,
  runPayPeriod,
  type SettlementRecord,
  setHold,
  setTenantPaySchedule,
  statementDriver,
  statementsOfAdjustments,
  updateAdjustment,
  updateDeduction,
  updateEscrowAccount,
  updateSettlement,
  voidAdjustment,
} from "./store.js";

// Driver settlements over HTTP (decisions ST5 to ST16): statements, pay
// adjustments, recurring deductions, escrow accounts and the pay schedule.

const twoPlaces = (n: number) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6;
const money = (max: number) =>
  z
    .number()
    .positive()
    .max(max)
    .refine(twoPlaces, "at most two decimal places")
    .openapi({ description: "US dollars" });
const seenAmount = z.number().min(0).refine(twoPlaces, "at most two decimal places");
const day = (description: string) =>
  z
    .string()
    .date()
    .openapi({ description: `${description}, YYYY-MM-DD` });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const scoped = (...scopes: Scope[]) => ({ kind: "scoped", scopes }) as const;

const READ = [SCOPE.driverSettlementsRead, SCOPE.driverSettlementsReadSelf] as const;
const OFFICE_READ = [SCOPE.driverSettlementsRead] as const;
const WRITE = [SCOPE.driverSettlementsWrite] as const;

// ---------------------------------------------------------------------------
// Schemas

const Line = z
  .object({
    kind: z.enum(SETTLEMENT_LINE_KINDS),
    driverId: z
      .string()
      .openapi({ description: "Whose work it is: a hired driver settling through this one" }),
    occurredOn: z.string(),
    description: z.string(),
    amount: z.number().nullable().openapi({
      description: "Signed: earnings positive, deductions negative. Null: pay not worked out yet",
    }),
    due: z
      .number()
      .nullable()
      .openapi({ description: "An optional deduction: what was due, of which amount was taken" }),
    itemKey: z
      .string()
      .nullable()
      .openapi({ description: "On a draft: the key POST /v1/settlements/{id}/holds takes" }),
    tripId: z.string().nullable(),
    expenseId: z.string().nullable(),
    adjustmentId: z.string().nullable(),
    deductionId: z.string().nullable(),
    carriedFromId: z.string().nullable(),
    detail: z.record(z.string(), z.unknown()).nullable().openapi({
      description: "Trip pay: the pay worked out (rates, miles, loads); otherwise what the line is",
    }),
  })
  .openapi("SettlementLine");

const Settlement = z
  .object({
    id: z.string(),
    number: z.string().nullable().openapi({ description: "ST-YYYY-NNNN, given at approval and kept" }),
    status: z.enum(SETTLEMENT_STATUSES),
    driverId: z.string(),
    driverName: z.string(),
    periodStart: z.string(),
    periodEnd: z.string(),
    payDate: z.string(),
    driverNotes: z.string().nullable(),
    internalNotes: z.string().nullable().optional().openapi({ description: "Never shown to the driver" }),
    earnings: z.number(),
    deductions: z.number(),
    netPay: z.number(),
    carriedOut: z
      .number()
      .openapi({ description: "Deductions the pay didn't cover, carried to the next statement" }),
    lines: z.array(Line),
    held: z.array(Line).optional().openapi({ description: "Held over to the next statement (office only)" }),
    skipped: z
      .array(Line)
      .openapi({ description: "Optional deductions (loan, escrow deposit) the pay left couldn't cover" }),
    incompleteTripIds: z
      .array(z.string())
      .openapi({ description: "Trips whose pay can't be worked out yet; approval waits for them" }),
    perDiem: z
      .object({
        taxFree: z.number().openapi({ description: "Up to the IRS limit: not wages" }),
        overLimit: z.number().openapi({ description: "Over the limit: taxed like other pay" }),
        fromPay: z.number().openapi({
          description:
            "Of taxFree, what came out of the trips' pay (per diem out of a fixed total): the adjustment line " +
            "with perDiemFromPay in its detail takes it off",
        }),
        daysToReview: z
          .array(z.string())
          .openapi({ description: "Days away nobody can be sure of; approval waits for them" }),
        daysWaiting: z.array(z.string()).openapi({
          description:
            "Days away left for a later statement: their trip's pay isn't on one yet or, out of a fixed total, there " +
            "is no pay here to take it from. Approval doesn't wait for them",
        }),
        homeMissing: z.boolean().openapi({
          description: "No home place with coordinates, so days can't be counted; approval waits for one",
        }),
        termsIncomplete: z.boolean().openapi({
          description: "The driver's terms have a method and no amount or first day; approval waits for them",
        }),
        tripsNotOver: z.array(z.string()).openapi({
          description: "Trips paid per diem by the mile that ended today; approval waits for tomorrow",
        }),
      })
      .nullable()
      .openapi({ description: "Per diem on this statement; null when the driver is paid none" }),
    minimumPayDaysMissed: z.number().nullable().openapi({
      description: "Days of the period the driver wasn't available; null: nobody has said",
    }),
    minimumPay: z
      .object({
        basis: z.enum(MINIMUM_PAY_BASES),
        minimum: z.number().openapi({
          description: "The minimum for this period, less days missed: dollars, or miles when basis is miles",
        }),
        counted: z.number().openapi({ description: "What counts towards it, in the same unit" }),
        short: z.number().openapi({ description: "What is missing, in the same unit" }),
        ratePerMile: z.number().nullable().openapi({ description: "What a missing mile pays" }),
        topUp: z.number().openapi({ description: "What is added: the minimum_pay line" }),
        credited: z.number().openapi({
          description:
            "Taken off because an earlier statement already made it up for trips paid now (minimum_pay_credit lines)",
        }),
        daysToWork: z.number().openapi({ description: "The days the driver was to be available" }),
        daysMissed: z.number().nullable().openapi({ description: "As minimumPayDaysMissed" }),
        daysWithoutTrip: z.array(z.string()).openapi({
          description:
            "Days guaranteed on which the driver was on no trip. A trip cancelled before its first stop fills none, " +
            "nor does one still open more than a week after its last stop",
        }),
        tripsToCome: z.array(z.string()).openapi({
          description:
            "Trips driven in the period and on no statement yet (under way, not completed, or held over): they are paid later",
        }),
        needsReview: z.boolean().openapi({
          description:
            "Pay is made up and there are too many days without a trip; approval waits for minimumPayDaysMissed",
        }),
        rateMissing: z.boolean().openapi({
          description: "Miles are short and there is no rate to pay them at; approval waits for one",
        }),
      })
      .nullable()
      .openapi({
        description:
          "A draft's minimum pay worked out; null when none is guaranteed, and once approved (it is on the line)",
      }),
    escrow: z.array(z.object({ id: z.string(), name: z.string(), balance: z.number() })),
    approved: z.object({ at: z.string().datetime(), by: z.string() }).nullable(),
    payment: z
      .object({
        paidOn: z.string(),
        method: z.enum(SETTLEMENT_PAY_METHODS),
        reference: z.string().nullable(),
        recordedAt: z.string().datetime(),
        recordedBy: z.string(),
      })
      .nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("Settlement");
type SettlementBody = z.infer<typeof Settlement>;

const notes = {
  driverNotes: multiLine(2000).nullable().optional().openapi({ description: "Printed on the statement" }),
  internalNotes: multiLine(2000).nullable().optional().openapi({ description: "Office only" }),
};

const SettlementCreate = z
  .object({
    driverId: idField,
    periodEnd: day("A day in the period wanted. Left out: the latest period that has ended").optional(),
    periodStart: day("With periodEnd: dates of the caller's choosing, off the schedule").optional(),
    payDate: day("Left out: the schedule's").optional(),
    ...notes,
  })
  .strict()
  .openapi("SettlementCreate");

const SettlementRun = z
  .object({
    periodEnd: day("A day in the period. Left out: the latest period that has ended").optional(),
    terminalId: idField.optional().openapi({ description: "Only this terminal's drivers" }),
  })
  .strict()
  .openapi("SettlementRun");

const SettlementPatch = z
  .object({
    periodStart: day("Start").optional(),
    periodEnd: day("End: the cutoff").optional(),
    payDate: day("Pay date").optional(),
    minimumPayDaysMissed: z.number().min(0).max(31).multipleOf(0.5).nullable().optional().openapi({
      description:
        "Days the driver was to work and wasn't available: they lower the minimum pay. 0: available throughout. Cleared when the period changes",
    }),
    ...notes,
  })
  .strict()
  .openapi("SettlementPatch");

const HoldBody = z
  .object({
    itemKey: singleLine(120).openapi({ description: "A line's itemKey" }),
    held: z
      .boolean()
      .openapi({ description: "true holds it over to the next statement; false lets it back" }),
  })
  .strict()
  .openapi("SettlementHold");

const ApproveBody = z
  .object({
    earnings: seenAmount.optional().openapi({ description: "The draft's earnings as reviewed" }),
    deductions: seenAmount.optional().openapi({ description: "The draft's deductions as reviewed" }),
    netPay: seenAmount.optional().openapi({ description: "The draft's netPay as reviewed" }),
    carriedOut: seenAmount.optional().openapi({ description: "The draft's carriedOut as reviewed" }),
    perDiemTaxFree: seenAmount.optional().openapi({
      description:
        "The draft's perDiem.taxFree as reviewed (0 without one): out of a fixed total it changes no other",
    }),
  })
  .strict()
  .openapi("SettlementApproval", {
    description: "What the approver saw the draft come to; one left out is not checked",
  });

const PaymentBody = z
  .object({
    paidOn: day("Paid on"),
    method: z.enum(SETTLEMENT_PAY_METHODS),
    reference: optionalLine(120).optional().openapi({ description: "Check or ACH trace number" }),
  })
  .strict()
  .openapi("SettlementPayment");

const Adjustment = z
  .object({
    id: z.string(),
    driverId: z.string(),
    kind: z.enum(PAY_ADJUSTMENT_KINDS),
    amount: z.number().openapi({ description: "Positive; the kind says whether it is paid or taken" }),
    occurredOn: z.string(),
    note: z.string(),
    reference: z.string().nullable(),
    settlementId: z.string().nullable().openapi({ description: "The draft it was put straight onto" }),
    correctsSettlementId: z
      .string()
      .nullable()
      .openapi({ description: "The approved statement it corrects" }),
    escrowAccountId: z.string().nullable(),
    documentId: z.string().nullable(),
    documentsWaived: z.object({ reason: z.string() }).nullable(),
    settledOn: z
      .object({ id: z.string(), number: z.string().nullable() })
      .nullable()
      .openapi({ description: "The approved statement that counts it; null while it waits" }),
    voided: z.object({ reason: z.string(), voidedAt: z.string(), voidedBy: z.string() }).nullable(),
    createdBy: z.string(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("PayAdjustment");

const adjustmentFields = {
  amount: money(1_000_000),
  occurredOn: day("The day it belongs to; the first statement whose period ends on or after it takes it"),
  note: singleLine(1000).openapi({ description: "Why: shown on the statement" }),
  reference: optionalLine(120),
  settlementId: idField.nullable().openapi({ description: "Put it straight onto this draft statement" }),
  documentId: idField.nullable().openapi({ description: "The paper behind it (a document)" }),
  waiveDocuments: singleLine(500).openapi({
    description: "A chargeback to an owner-operator with no document: why (Truth in Leasing)",
  }),
};

const AdjustmentCreate = z
  .object({
    driverId: idField,
    kind: z.enum(PAY_ADJUSTMENT_KINDS),
    amount: adjustmentFields.amount,
    note: adjustmentFields.note,
    occurredOn: adjustmentFields.occurredOn.optional(),
    reference: adjustmentFields.reference.optional(),
    settlementId: adjustmentFields.settlementId.optional(),
    correctsSettlementId: idField.nullable().optional().openapi({
      description: "The approved or paid statement this corrects; both show the link",
    }),
    escrowAccountId: idField.nullable().optional().openapi({ description: "An escrow withdrawal's account" }),
    documentId: adjustmentFields.documentId.optional(),
    waiveDocuments: adjustmentFields.waiveDocuments.optional(),
  })
  .strict()
  .openapi("PayAdjustmentCreate");

const AdjustmentPatch = z
  .object(
    Object.fromEntries(Object.entries(adjustmentFields).map(([k, v]) => [k, v.optional()])) as {
      [K in keyof typeof adjustmentFields]: z.ZodOptional<(typeof adjustmentFields)[K]>;
    },
  )
  .strict()
  .openapi("PayAdjustmentPatch");

const VoidBody = z
  .object({ reason: singleLine(500) })
  .strict()
  .openapi("PayAdjustmentVoid");

const Deduction = z
  .object({
    id: z.string(),
    driverId: z.string(),
    kind: z.enum(PAY_DEDUCTION_KINDS),
    description: z.string().nullable(),
    amount: z.number().openapi({ description: "Taken each time it is due" }),
    frequency: z.enum(PAY_DEDUCTION_FREQUENCIES),
    totalAmount: z.number().nullable().openapi({ description: "A balance to pay down; null: no end amount" }),
    startingPaid: z.number().openapi({ description: "Paid before OllieFMS kept it" }),
    taken: z.number().openapi({ description: "Taken on approved statements" }),
    remaining: z.number().nullable(),
    startsOn: z.string(),
    endsOn: z.string().nullable(),
    leaseReference: z.string().nullable().openapi({ description: "The lease clause that allows it" }),
    escrowAccountId: z.string().nullable(),
    archived: z.boolean(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("PayDeduction");

const deductionFields = {
  description: optionalLine(200),
  amount: money(100_000),
  frequency: z.enum(PAY_DEDUCTION_FREQUENCIES),
  totalAmount: money(10_000_000).nullable(),
  startsOn: day("Taken from statements ending on or after"),
  endsOn: day("Not taken from statements starting after").nullable(),
  leaseReference: optionalLine(200),
};

const DeductionCreate = z
  .object({
    driverId: idField,
    kind: z.enum(PAY_DEDUCTION_KINDS),
    amount: deductionFields.amount,
    frequency: deductionFields.frequency.default("every_statement"),
    startsOn: deductionFields.startsOn,
    description: deductionFields.description.optional(),
    totalAmount: deductionFields.totalAmount.optional(),
    startingPaid: z.number().min(0).max(10_000_000).refine(twoPlaces).optional(),
    endsOn: deductionFields.endsOn.optional(),
    leaseReference: deductionFields.leaseReference.optional(),
    escrowAccountId: idField.nullable().optional().openapi({ description: "An escrow deposit's account" }),
  })
  .strict()
  .openapi("PayDeductionCreate");

const DeductionPatch = z
  .object({
    ...(Object.fromEntries(Object.entries(deductionFields).map(([k, v]) => [k, v.optional()])) as {
      [K in keyof typeof deductionFields]: z.ZodOptional<(typeof deductionFields)[K]>;
    }),
    archived: z.boolean().optional().openapi({ description: "true stops it; false starts it again" }),
  })
  .strict()
  .openapi("PayDeductionPatch");

const EscrowEntry = z
  .object({
    id: z.string(),
    kind: z.enum(ESCROW_ENTRY_KINDS),
    amount: z.number().openapi({ description: "Signed: in positive, out negative" }),
    occurredOn: z.string(),
    note: z.string().nullable(),
    settlementId: z.string().nullable(),
    createdAt: z.string().datetime(),
  })
  .openapi("EscrowEntry");

const TARGET =
  "Escrow deposits fill the account up to this and stop, starting again on the statement after a withdrawal takes " +
  "it below. Null: no limit";
const MINIMUM =
  "Approval refuses a withdrawal that leaves less than this (409 escrow-minimum), unless the driver's terminatedOn is by the period's end. " +
  "Null: none. Never more than targetAmount";
const escrowAmounts = {
  targetAmount: money(1_000_000).nullable().optional().openapi({ description: TARGET }),
  minimumAmount: money(1_000_000).nullable().optional().openapi({ description: MINIMUM }),
};

const EscrowAccount = z
  .object({
    id: z.string(),
    driverId: z.string(),
    name: z.string(),
    targetAmount: z.number().nullable().openapi({ description: TARGET }),
    minimumAmount: z.number().nullable().openapi({ description: MINIMUM }),
    balance: z.number(),
    closedOn: z.string().nullable(),
    createdAt: z.string().datetime(),
    entries: z.array(EscrowEntry).optional(),
  })
  .openapi("EscrowAccount");

const EscrowCreate = z
  .object({
    driverId: idField,
    name: singleLine(100),
    ...escrowAmounts,
  })
  .strict()
  .openapi("EscrowAccountCreate");

const EscrowPatch = z
  .object({
    name: singleLine(100).optional(),
    ...escrowAmounts,
    closedOn: day("Closed on: the balance must be zero").nullable().optional(),
  })
  .strict()
  .openapi("EscrowAccountPatch");

const EscrowEntryCreate = z
  .object({
    kind: z.enum(["interest", "opening"]).openapi({
      description: "interest: paid on the fund; opening: a balance held before OllieFMS kept it",
    }),
    amount: money(1_000_000),
    occurredOn: day("Occurred on"),
    note: optionalLine(500).optional(),
  })
  .strict()
  .openapi("EscrowEntryCreate");

export const PaySchedule = z
  .object({
    frequency: z.enum(PAY_FREQUENCIES),
    anchor: day("weekly and biweekly: the first day of any one period").nullable().optional(),
    payDayOffsetDays: z
      .number()
      .int()
      .min(0)
      .max(31)
      .openapi({ description: "Days from a period's end to its pay date" }),
  })
  .strict()
  .openapi("PaySchedule");

const PayScheduleSetting = z
  .object({ paySchedule: PaySchedule.nullable() })
  .strict()
  .openapi("PayScheduleSetting");

const Id = z.object({ id: z.string() });
const missing = (what: string) =>
  problemResponse(`No such ${what}, or not one the caller may see (not-found)`);

// ---------------------------------------------------------------------------
// Routes

const body = <T extends z.ZodTypeAny>(schema: T) => ({ body: { content: json(schema), required: true } });
const ok = <T extends z.ZodTypeAny>(description: string, schema: T) => ({
  description,
  content: json(schema),
});
const writeProblems = {
  400: problemResponse("An invalid field (validation)"),
  ...keyResponses,
};
const settlementProblems = problemResponse(
  "settlement-state (not in a state that allows it), settlement-changed, settled, pay-incomplete, per-diem-review, minimum-pay-review, escrow-balance, escrow-minimum, escrow-closed, settlement-draft-exists, settlement-period, settles-through, pay-schedule-missing, documents-missing, or idempotency-in-progress",
);

const listSettlementsRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...READ)],
    method: "get",
    path: "/v1/settlements",
    operationId: "settlements.list",
    summary: "List settlement statements, newest first",
    description:
      "With driver-settlements:read:self, only the caller's own approved and paid statements. A draft shows its lines worked out now; an approved statement its stored lines.",
    request: {
      query: listParamsSchema.extend({
        driverId: idField.optional(),
        status: z.enum(SETTLEMENT_STATUSES).optional(),
        sort: sortParam(["payDate", "driverName", "netPay"]),
      }),
    },
    responses: {
      200: ok("Statements", sortedPageSchema(Settlement)),
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  }),
  scoped(...READ),
);

const getSettlementRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...READ)],
    method: "get",
    path: "/v1/settlements/{id}",
    operationId: "settlements.get",
    summary: "Read a settlement statement",
    request: { params: Id },
    responses: { 200: ok("The statement", Settlement), 404: missing("statement") },
  }),
  scoped(...READ),
);

const settlementPdfRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...READ)],
    method: "get",
    path: "/v1/settlements/{id}/pdf",
    operationId: "settlements.pdf",
    summary: "Download a settlement statement as a PDF",
    description:
      "What the driver is shown: never internal notes or held items. A driver gets their own approved and " +
      "paid statements; a draft prints marked as a draft.",
    request: { params: Id },
    responses: { 200: { description: "The PDF" }, 404: missing("statement") },
  }),
  scoped(...READ),
);

const createSettlementRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...WRITE)],
    method: "post",
    path: "/v1/settlements",
    operationId: "settlements.create",
    summary: "Start a draft statement for a driver",
    description:
      "The period comes from the driver's pay schedule (their pay plan's, else the company's): the one holding periodEnd, or the latest that has ended. It counts every trip, approved expense, adjustment and recurring deduction of the driver, and of the hired drivers who settle through them, dated on or before the period's end and on no approved statement. " +
      IDEMPOTENT,
    request: body(SettlementCreate),
    responses: { 201: ok("The draft", Settlement), ...writeProblems, 409: settlementProblems },
  }),
  scoped(...WRITE),
);

const runRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...WRITE)],
    method: "post",
    path: "/v1/settlements/run",
    operationId: "settlements.run",
    summary: "Start a draft for every driver with something to settle",
    description:
      "Every active driver (of a terminal, if named) who settles for themselves and has no draft gets one for the period, when anything counts toward it. " +
      IDEMPOTENT,
    request: body(SettlementRun),
    responses: {
      200: ok(
        "What was made, and who was skipped and why",
        z
          .object({
            created: z.array(Settlement),
            skipped: z.array(z.object({ driverId: z.string(), reason: z.string() })),
          })
          .openapi("SettlementRunResult"),
      ),
      ...writeProblems,
      409: settlementProblems,
    },
  }),
  scoped(...WRITE),
);

const patchSettlementRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...WRITE)],
    method: "patch",
    path: "/v1/settlements/{id}",
    operationId: "settlements.update",
    summary: "Change a statement's dates, days missed or notes",
    description: `Dates, minimumPayDaysMissed and driverNotes, which prints on the statement, change on a draft only (409 settlement-state); internalNotes change any time. ${IDEMPOTENT}`,
    request: { params: Id, ...body(SettlementPatch) },
    responses: {
      200: ok("The statement", Settlement),
      ...writeProblems,
      404: missing("statement"),
      409: settlementProblems,
    },
  }),
  scoped(...WRITE),
);

const holdRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...WRITE)],
    method: "post",
    path: "/v1/settlements/{id}/holds",
    operationId: "settlements.hold",
    summary: "Hold a line over to the next statement, or let it back",
    description: `Drafts only. ${IDEMPOTENT}`,
    request: { params: Id, ...body(HoldBody) },
    responses: {
      200: ok("The statement", Settlement),
      ...writeProblems,
      404: missing("statement"),
      409: settlementProblems,
    },
  }),
  scoped(...WRITE),
);

const approveRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...WRITE)],
    method: "post",
    path: "/v1/settlements/{id}/approve",
    operationId: "settlements.approve",
    summary: "Approve a draft statement",
    description:
      "Gives it its number, stores its lines and totals, moves escrow deposits and withdrawals, and locks what it counts: those trips, expenses and adjustments refuse changes (409 settled) until it is reopened. Waits for every trip's pay to be worked out (409 pay-incomplete) and for the driver's unclear days away to be looked at when they are paid per diem (409 per-diem-review). When pay is made up to a minimum and trips cover fewer days than a full week, waits for minimumPayDaysMissed, and for a rate when miles are short and none is set (409 minimum-pay-review). Send the earnings, deductions, netPay and carriedOut reviewed: if any is different by now, nothing is approved (409 settlement-changed, with all four as they are now). netPay alone can miss a change: a loan or escrow deposit takes up extra pay. The driver is notified (settlement.approved). " +
      IDEMPOTENT,
    request: { params: Id, body: { content: json(ApproveBody), required: false } },
    responses: {
      200: ok("The statement", Settlement),
      ...writeProblems,
      404: missing("statement"),
      409: settlementProblems,
    },
  }),
  scoped(...WRITE),
);

const reopenRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...WRITE)],
    method: "post",
    path: "/v1/settlements/{id}/reopen",
    operationId: "settlements.reopen",
    summary: "Reopen an approved statement as a draft",
    description:
      "Its stored lines and escrow moves go; its number stays. Not once paid, nor while a later statement of the driver is approved. " +
      IDEMPOTENT,
    request: { params: Id },
    responses: {
      200: ok("The statement", Settlement),
      ...keyResponses,
      404: missing("statement"),
      409: settlementProblems,
    },
  }),
  scoped(...WRITE),
);

const paymentRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...WRITE)],
    method: "post",
    path: "/v1/settlements/{id}/payment",
    operationId: "settlements.pay",
    summary: "Record that an approved statement was paid",
    description: `A paid statement never changes: a correction is an adjustment on a later one. ${IDEMPOTENT}`,
    request: { params: Id, ...body(PaymentBody) },
    responses: {
      200: ok("The statement", Settlement),
      ...writeProblems,
      404: missing("statement"),
      409: settlementProblems,
    },
  }),
  scoped(...WRITE),
);

const deleteSettlementRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...WRITE)],
    method: "delete",
    path: "/v1/settlements/{id}",
    operationId: "settlements.delete",
    summary: "Delete a draft statement",
    description: "What it counted goes back to waiting for the next statement.",
    request: { params: Id },
    responses: { 204: { description: "Deleted" }, 404: missing("statement"), 409: settlementProblems },
  }),
  scoped(...WRITE),
);

const listAdjustmentsRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...OFFICE_READ)],
    method: "get",
    path: "/v1/pay-adjustments",
    operationId: "payAdjustments.list",
    summary: "List pay adjustments, newest first",
    request: {
      query: listParamsSchema.extend({
        driverId: idField.optional(),
        open: z
          .enum(["true", "false"])
          .transform((v) => v === "true")
          .optional()
          .openapi({ description: "true: not voided and on no approved statement yet" }),
      }),
    },
    responses: {
      200: ok("Adjustments", pageSchema(Adjustment)),
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  }),
  scoped(...OFFICE_READ),
);

const getAdjustmentRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...OFFICE_READ)],
    method: "get",
    path: "/v1/pay-adjustments/{id}",
    operationId: "payAdjustments.get",
    summary: "Read a pay adjustment",
    request: { params: Id },
    responses: { 200: ok("The adjustment", Adjustment), 404: missing("adjustment") },
  }),
  scoped(...OFFICE_READ),
);

const createAdjustmentRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...WRITE)],
    method: "post",
    path: "/v1/pay-adjustments",
    operationId: "payAdjustments.create",
    summary: "Add a one-off pay adjustment",
    description:
      "A bonus or other earning, an advance, a chargeback or other deduction, or an escrow withdrawal. It waits for the driver's next statement, or goes straight onto a draft (settlementId). One that corrects a paid statement names it (correctsSettlementId). " +
      IDEMPOTENT,
    request: body(AdjustmentCreate),
    responses: { 201: ok("The adjustment", Adjustment), ...writeProblems, 409: settlementProblems },
  }),
  scoped(...WRITE),
);

const patchAdjustmentRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...WRITE)],
    method: "patch",
    path: "/v1/pay-adjustments/{id}",
    operationId: "payAdjustments.update",
    summary: "Change a pay adjustment",
    description: `Not once an approved statement counts it (409 settled), nor once voided. ${IDEMPOTENT}`,
    request: { params: Id, ...body(AdjustmentPatch) },
    responses: {
      200: ok("The adjustment", Adjustment),
      ...writeProblems,
      404: missing("adjustment"),
      409: problemResponse("settled, adjustment-void, settlement-state or documents-missing"),
    },
  }),
  scoped(...WRITE),
);

const voidAdjustmentRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...WRITE)],
    method: "post",
    path: "/v1/pay-adjustments/{id}/void",
    operationId: "payAdjustments.void",
    summary: "Void a pay adjustment",
    description: `Not once an approved statement counts it (409 settled). ${IDEMPOTENT}`,
    request: { params: Id, ...body(VoidBody) },
    responses: {
      200: ok("The adjustment", Adjustment),
      ...writeProblems,
      404: missing("adjustment"),
      409: problemResponse("settled or adjustment-void"),
    },
  }),
  scoped(...WRITE),
);

const listDeductionsRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...READ)],
    method: "get",
    path: "/v1/drivers/{id}/pay-deductions",
    operationId: "payDeductions.list",
    summary: "List a driver's recurring deductions",
    description: "With driver-settlements:read:self, the caller's own.",
    request: { params: Id },
    responses: {
      200: ok("Deductions", z.object({ items: z.array(Deduction) })),
      404: missing("driver profile"),
    },
  }),
  scoped(...READ),
);

const createDeductionRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...WRITE)],
    method: "post",
    path: "/v1/pay-deductions",
    operationId: "payDeductions.create",
    summary: "Set up a recurring deduction",
    description:
      "Taken on each statement (or once a month) from startsOn until endsOn or until totalAmount is paid. A loan or escrow deposit is optional: taken only as far as the pay allows. " +
      IDEMPOTENT,
    request: body(DeductionCreate),
    responses: { 201: ok("The deduction", Deduction), ...writeProblems },
  }),
  scoped(...WRITE),
);

const patchDeductionRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...WRITE)],
    method: "patch",
    path: "/v1/pay-deductions/{id}",
    operationId: "payDeductions.update",
    summary: "Change or stop a recurring deduction",
    description: `What approved statements took stays. ${IDEMPOTENT}`,
    request: { params: Id, ...body(DeductionPatch) },
    responses: { 200: ok("The deduction", Deduction), ...writeProblems, 404: missing("deduction") },
  }),
  scoped(...WRITE),
);

const listEscrowRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...READ)],
    method: "get",
    path: "/v1/drivers/{id}/escrow-accounts",
    operationId: "escrowAccounts.list",
    summary: "List a driver's escrow accounts with balances",
    description: "With driver-settlements:read:self, the caller's own.",
    request: { params: Id },
    responses: {
      200: ok("Accounts", z.object({ items: z.array(EscrowAccount) })),
      404: missing("driver profile"),
    },
  }),
  scoped(...READ),
);

const getEscrowRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...READ)],
    method: "get",
    path: "/v1/escrow-accounts/{id}",
    operationId: "escrowAccounts.get",
    summary: "Read an escrow account and its entries",
    description: "With driver-settlements:read:self, the caller's own.",
    request: { params: Id },
    responses: { 200: ok("The account", EscrowAccount), 404: missing("escrow account") },
  }),
  scoped(...READ),
);

const createEscrowRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...WRITE)],
    method: "post",
    path: "/v1/escrow-accounts",
    operationId: "escrowAccounts.create",
    summary: "Open an escrow account for a driver",
    description: `Fed by an escrow_deposit recurring deduction; paid out by an escrow_withdrawal adjustment. ${IDEMPOTENT}`,
    request: body(EscrowCreate),
    responses: {
      201: ok("The account", EscrowAccount),
      ...writeProblems,
      409: problemResponse("name-taken"),
    },
  }),
  scoped(...WRITE),
);

const patchEscrowRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...WRITE)],
    method: "patch",
    path: "/v1/escrow-accounts/{id}",
    operationId: "escrowAccounts.update",
    summary: "Change or close an escrow account",
    description: `Closing needs a zero balance (409 escrow-balance). ${IDEMPOTENT}`,
    request: { params: Id, ...body(EscrowPatch) },
    responses: {
      200: ok("The account", EscrowAccount),
      ...writeProblems,
      404: missing("escrow account"),
      409: problemResponse("escrow-balance or name-taken"),
    },
  }),
  scoped(...WRITE),
);

const postEscrowEntryRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...WRITE)],
    method: "post",
    path: "/v1/escrow-accounts/{id}/entries",
    operationId: "escrowAccounts.entries.create",
    summary: "Post interest or an opening balance to an escrow account",
    description: `Deposits and withdrawals come from approved statements. ${IDEMPOTENT}`,
    request: { params: Id, ...body(EscrowEntryCreate) },
    responses: {
      201: ok("The entry", EscrowEntry),
      ...writeProblems,
      404: missing("escrow account"),
      409: problemResponse("escrow-closed"),
    },
  }),
  scoped(...WRITE),
);

const getScheduleRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...OFFICE_READ)],
    method: "get",
    path: "/v1/settings/pay-schedule",
    operationId: "settings.paySchedule.get",
    summary: "The fleet's default pay schedule",
    description: "A pay plan's own schedule wins for its drivers. Null: none set.",
    responses: { 200: ok("The schedule", PayScheduleSetting) },
  }),
  scoped(...OFFICE_READ),
);

const putScheduleRoute = classifyRoute(
  createRoute({
    tags: ["settlements"],
    middleware: [requireScope(...WRITE)],
    method: "put",
    path: "/v1/settings/pay-schedule",
    operationId: "settings.paySchedule.put",
    summary: "Set the fleet's default pay schedule",
    description: `Applies to statements started after. Null clears it. ${IDEMPOTENT}`,
    request: body(PayScheduleSetting),
    responses: { 200: ok("The schedule", PayScheduleSetting), ...writeProblems },
  }),
  scoped(...WRITE),
);

// ---------------------------------------------------------------------------
// Handlers

const noSuch = (what: string) => notFound(`${what} not found`);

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

export function mountSettlementRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  // A write: judged by the caller's authority now, replayed by Idempotency-Key.
  const run = async <T>(
    c: Context<PrincipalEnv>,
    method: string,
    status: 200 | 201,
    work: (tx: Tx, current: SignedIn) => Promise<T | undefined>,
    notThere = "Record",
  ): Promise<T> => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, WRITE);
    const { body: out } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      method,
      c.req.path,
      async (tx, current) => {
        const result = await work(tx, current);
        if (result === undefined) throw noSuch(notThere);
        return { status, body: result };
      },
      authority.config,
      authority.current,
    );
    return out as T;
  };
  const statement = (current: SignedIn, row: SettlementRecord | undefined) =>
    row ? (presentSettlement(current, row) as SettlementBody) : undefined;
  const idParam = (c: { req: { valid: (t: "param") => { id: string } } }) => idOf(c.req.valid("param").id);

  // Statements
  app.openapi(listSettlementsRoute, async (c) => {
    const p = caller(c);
    const q = c.req.valid("query");
    const rows = await listSettlements(deps.db, {
      limit: q.limit,
      offset: q.offset,
      total: q.total,
      driverId: q.driverId,
      status: q.status,
      own: settlementListFilter(p),
      ...placeOf({ cursor: q.cursor, sort: q.sort }),
    });
    const { items, ...more } = page(rows, q.limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((r) => presentSettlement(p, r) as SettlementBody), ...more }, 200);
  });

  app.openapi(getSettlementRoute, async (c) => {
    const p = caller(c);
    const id = idParam(c);
    const row = id ? await findSettlement(deps.db, id) : undefined;
    if (!row || !canReadSettlement(p, row)) throw noSuch("Statement");
    return c.json(presentSettlement(p, row) as SettlementBody, 200);
  });

  app.openapi(settlementPdfRoute, async (c) => {
    const p = caller(c);
    const id = idParam(c);
    const row = id ? await findSettlement(deps.db, id) : undefined;
    if (!row || !canReadSettlement(p, row)) throw noSuch("Statement");
    const pdf = await renderSettlementPdf(deps.db, row);
    const name = `Settlement-${row.settlementNumber ?? "draft"}-${row.driverName}.pdf`;
    return c.body(pdf as Uint8Array<ArrayBuffer>, 200, {
      "content-type": "application/pdf",
      "content-length": String(pdf.byteLength),
      "content-disposition": contentDisposition(name),
      "cache-control": "private, no-cache",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    });
  });

  app.openapi(createSettlementRoute, async (c) => {
    const input = c.req.valid("json");
    await countNow(deps.db, input.driverId, deps.config.positions.retentionDays);
    const out = await run(c, "POST", 201, async (tx, current) =>
      statement(current, await createSettlement(tx, current, input)),
    );
    return c.json(out, 201);
  });

  app.openapi(runRoute, async (c) => {
    const input = c.req.valid("json");
    const out = await run(c, "POST", 200, async (tx, current) => {
      const r = await runPayPeriod(tx, current, input);
      return {
        created: r.created.map((s) => presentSettlement(current, s) as SettlementBody),
        skipped: r.skipped,
      };
    });
    return c.json(out, 200);
  });

  app.openapi(patchSettlementRoute, async (c) => {
    const id = idParam(c);
    const patch = c.req.valid("json");
    const out = await run(
      c,
      "PATCH",
      200,
      async (tx, current) =>
        id ? statement(current, await updateSettlement(tx, current, id, patch)) : undefined,
      "Statement",
    );
    return c.json(out, 200);
  });

  app.openapi(holdRoute, async (c) => {
    const id = idParam(c);
    const { itemKey, held } = c.req.valid("json");
    const out = await run(
      c,
      "POST",
      200,
      async (tx, current) =>
        id ? statement(current, await setHold(tx, current, id, itemKey, held)) : undefined,
      "Statement",
    );
    return c.json(out, 200);
  });

  app.openapi(approveRoute, async (c) => {
    const id = idParam(c);
    const [draft] = id ? await statementDriver(deps.db, id) : [];
    if (draft) await countNow(deps.db, draft.driverId, deps.config.positions.retentionDays);
    const saw = (c.req.valid("json") as z.infer<typeof ApproveBody> | undefined) ?? {};
    const out = await run(
      c,
      "POST",
      200,
      async (tx, current) =>
        id ? statement(current, await approveSettlement(tx, current, id, saw)) : undefined,
      "Statement",
    );
    return c.json(out, 200);
  });

  app.openapi(reopenRoute, async (c) => {
    const id = idParam(c);
    const out = await run(
      c,
      "POST",
      200,
      async (tx, current) => (id ? statement(current, await reopenSettlement(tx, current, id)) : undefined),
      "Statement",
    );
    return c.json(out, 200);
  });

  app.openapi(paymentRoute, async (c) => {
    const id = idParam(c);
    const input = c.req.valid("json");
    const out = await run(
      c,
      "POST",
      200,
      async (tx, current) =>
        id ? statement(current, await paySettlement(tx, current, id, input)) : undefined,
      "Statement",
    );
    return c.json(out, 200);
  });

  app.openapi(deleteSettlementRoute, async (c) => {
    const p = caller(c);
    const id = idParam(c);
    const authority = authorityFor(deps, c, p, WRITE);
    await deps.db.transaction(async (tx) => {
      const current = await authority.current(tx);
      if (!id || !(await deleteSettlement(tx, current, id))) throw noSuch("Statement");
    }, authority.config);
    return c.body(null, 204);
  });

  // Adjustments
  const adjustmentBody = async (db: Pick<Tx, "select">, row: Awaited<ReturnType<typeof findAdjustment>>) => {
    if (!row) return undefined;
    const on = await statementsOfAdjustments(db, [row.id]);
    return adjustmentViewOf(row, on.get(row.id) ?? null);
  };

  app.openapi(listAdjustmentsRoute, async (c) => {
    const q = c.req.valid("query");
    const rows = await listAdjustments(deps.db, {
      limit: q.limit,
      offset: q.offset,
      total: q.total,
      driverId: q.driverId,
      open: q.open,
      ...(q.cursor ? { after: decodeIdCursor(q.cursor).id } : {}),
    });
    const { items, ...more } = page(rows, q.limit, (row) => ({ id: row.id }));
    const on = await statementsOfAdjustments(
      deps.db,
      items.map((r) => r.id),
    );
    return c.json({ items: items.map((r) => adjustmentViewOf(r, on.get(r.id) ?? null)), ...more }, 200);
  });

  app.openapi(getAdjustmentRoute, async (c) => {
    const id = idParam(c);
    const out = id ? await adjustmentBody(deps.db, await findAdjustment(deps.db, id)) : undefined;
    if (!out) throw noSuch("Adjustment");
    return c.json(out, 200);
  });

  app.openapi(createAdjustmentRoute, async (c) => {
    const input = c.req.valid("json");
    const out = await run(c, "POST", 201, async (tx, current) =>
      adjustmentBody(tx, await createAdjustment(tx, current, input)),
    );
    return c.json(out, 201);
  });

  app.openapi(patchAdjustmentRoute, async (c) => {
    const id = idParam(c);
    const patch = c.req.valid("json");
    const out = await run(
      c,
      "PATCH",
      200,
      async (tx, current) =>
        id ? adjustmentBody(tx, await updateAdjustment(tx, current, id, patch)) : undefined,
      "Adjustment",
    );
    return c.json(out, 200);
  });

  app.openapi(voidAdjustmentRoute, async (c) => {
    const id = idParam(c);
    const { reason } = c.req.valid("json");
    const out = await run(
      c,
      "POST",
      200,
      async (tx, current) =>
        id ? adjustmentBody(tx, await voidAdjustment(tx, current, id, reason)) : undefined,
      "Adjustment",
    );
    return c.json(out, 200);
  });

  // Recurring deductions
  const deductionBodies = async (
    db: Pick<Tx, "select">,
    rows: Awaited<ReturnType<typeof listDeductions>>,
  ) => {
    const balances = await deductionBalances(db, rows);
    return rows.map((r) => deductionViewOf(r, balances.get(r.id)));
  };

  app.openapi(listDeductionsRoute, async (c) => {
    const p = caller(c);
    const id = idParam(c);
    if (!id || !canReadDriverPay(p, id)) throw noSuch("Driver");
    return c.json({ items: await deductionBodies(deps.db, await listDeductions(deps.db, id)) }, 200);
  });

  app.openapi(createDeductionRoute, async (c) => {
    const input = c.req.valid("json");
    const out = await run(c, "POST", 201, async (tx, current) => {
      const row = await createDeduction(tx, current, input);
      return (await deductionBodies(tx, [row]))[0];
    });
    return c.json(out, 201);
  });

  app.openapi(patchDeductionRoute, async (c) => {
    const id = idParam(c);
    const patch = c.req.valid("json");
    const out = await run(
      c,
      "PATCH",
      200,
      async (tx, current) => {
        const row = id ? await updateDeduction(tx, current, id, patch) : undefined;
        return row ? (await deductionBodies(tx, [row]))[0] : undefined;
      },
      "Deduction",
    );
    return c.json(out, 200);
  });

  // Escrow
  const escrowBody = async (
    db: Pick<Tx, "select">,
    row: Awaited<ReturnType<typeof findEscrowAccount>>,
    withEntries: boolean,
  ) => {
    if (!row) return undefined;
    const [b] = (await escrowBalances(db, [row.driverId])).filter((a) => a.id === row.id);
    return {
      ...escrowAccountViewOf(row, Number(b?.balance ?? 0)),
      ...(withEntries ? { entries: (await escrowEntriesOf(db, row.id)).map(escrowEntryViewOf) } : {}),
    };
  };

  app.openapi(listEscrowRoute, async (c) => {
    const p = caller(c);
    const id = idParam(c);
    if (!id || !canReadDriverPay(p, id)) throw noSuch("Driver");
    const rows = await escrowBalances(deps.db, [id]);
    const items = await Promise.all(
      rows.map(async (r) => escrowBody(deps.db, await findEscrowAccount(deps.db, r.id), false)),
    );
    return c.json({ items: items.filter((x) => x !== undefined) }, 200);
  });

  app.openapi(getEscrowRoute, async (c) => {
    const p = caller(c);
    const id = idParam(c);
    const row = id ? await findEscrowAccount(deps.db, id) : undefined;
    if (!row || !canReadDriverPay(p, row.driverId)) throw noSuch("Escrow account");
    return c.json(
      (await escrowBody(deps.db, row, true)) as NonNullable<Awaited<ReturnType<typeof escrowBody>>>,
      200,
    );
  });

  app.openapi(createEscrowRoute, async (c) => {
    const input = c.req.valid("json");
    const out = await run(c, "POST", 201, async (tx, current) =>
      escrowBody(tx, await createEscrowAccount(tx, current, input), false),
    );
    return c.json(out, 201);
  });

  app.openapi(patchEscrowRoute, async (c) => {
    const id = idParam(c);
    const patch = c.req.valid("json");
    const out = await run(
      c,
      "PATCH",
      200,
      async (tx, current) =>
        id ? escrowBody(tx, await updateEscrowAccount(tx, current, id, patch), false) : undefined,
      "Escrow account",
    );
    return c.json(out, 200);
  });

  app.openapi(postEscrowEntryRoute, async (c) => {
    const id = idParam(c);
    const input = c.req.valid("json");
    const out = await run(
      c,
      "POST",
      201,
      async (tx, current) => {
        const entry = id ? await postEscrowEntry(tx, current, id, input) : undefined;
        return entry ? escrowEntryViewOf(entry) : undefined;
      },
      "Escrow account",
    );
    return c.json(out, 201);
  });

  // Pay schedule
  app.openapi(getScheduleRoute, async (c) =>
    c.json(
      { paySchedule: (await tenantPaySchedule(deps.db)) ?? null } as z.infer<typeof PayScheduleSetting>,
      200,
    ),
  );

  app.openapi(putScheduleRoute, async (c) => {
    const { paySchedule } = c.req.valid("json");
    const value = paySchedule
      ? {
          frequency: paySchedule.frequency,
          anchor: paySchedule.anchor ?? null,
          payDayOffsetDays: paySchedule.payDayOffsetDays,
        }
      : null;
    checkSchedule(value);
    const out = await run(c, "PUT", 200, async (tx, current) => {
      await setTenantPaySchedule(tx, current, value);
      return { paySchedule: value };
    });
    return c.json(out as z.infer<typeof PayScheduleSetting>, 200);
  });
}
