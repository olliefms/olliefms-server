import { type OpenAPIHono, z } from "@hono/zod-openapi";
import type { PrincipalEnv } from "../core/auth/principal.js";
import type { AppDeps } from "../core/http/deps.js";
import { BILL_PAYMENT_METHODS, EXPENSE_CATEGORIES, FORM_1099_BOXES } from "../db/schema/index.js";
import { IDEMPOTENT, idField, idOf, keyResponses, optionalLine } from "../fleet/http.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { archivedFilter, multiLine, problemResponse, singleLine } from "../http/fields.js";
import { decodeCursor, decodeIdCursor, listParamsSchema, page } from "../http/pagination.js";
import { booksNotOpen, notFound, Problem } from "../http/problems.js";
import { UUID_RE } from "../ids.js";
import { presentBill, presentBillPayment, presentVendor } from "../policy/payables.js";
import {
  amount,
  badLink,
  badRequest,
  bookTools,
  day,
  instant,
  json,
  missing,
  money,
  notOpen,
  READ,
  route,
  state,
  twoPlaces,
  WRITE,
} from "./http.js";
import { payablesAging, totals1099 } from "./payableReports.js";
import {
  BILL_STATUSES,
  createBill,
  createBillPayment,
  createVendor,
  findBill,
  findBillPayment,
  findVendor,
  listBillPayments,
  listBills,
  listVendors,
  unbilledExpenses,
  updateBill,
  updateVendor,
  voidBill,
  voidBillPayment,
} from "./payables.js";
import { findBook } from "./post.js";

// Vendors, bills and what is paid on them (decisions AP1 to AP4,
// docs/operations/accounting.md).

const Voided = z.object({ reason: z.string(), at: instant, by: z.string() }).nullable();

const Vendor = z
  .object({
    id: z.string(),
    name: z.string(),
    accountNumber: z.string().nullable().openapi({ description: "The fleet's customer number with them" }),
    email: z.string().nullable(),
    phone: z.string().nullable(),
    remitTo: z.string().nullable(),
    termsDays: z.number().int(),
    defaultAccountId: z.string().nullable(),
    form1099: z.enum(FORM_1099_BOXES).nullable(),
    w9ReceivedOn: z.string().nullable(),
    notes: z.string().nullable(),
    archived: z.boolean(),
    createdBy: z.string(),
    createdAt: instant,
    updatedAt: instant,
  })
  .openapi("Vendor");
const vendorBody = {
  name: singleLine(200),
  accountNumber: optionalLine(100).optional(),
  email: z.string().trim().max(254).email().nullable().optional(),
  phone: optionalLine(40).optional(),
  remitTo: multiLine(500)
    .nullable()
    .optional()
    .openapi({ description: "Where payments go: an address or instructions" }),
  termsDays: z
    .number()
    .int()
    .min(0)
    .max(365)
    .optional()
    .openapi({ description: "Days until a bill is due when it says nothing (30)" }),
  defaultAccountId: idField
    .nullable()
    .optional()
    .openapi({ description: "The account of a bill line that names none" }),
  form1099: z.enum(FORM_1099_BOXES).nullable().optional().openapi({
    description:
      "The box of Form 1099 its payments go in; null when none is due (corporations, freight, goods)",
  }),
  w9ReceivedOn: day
    .nullable()
    .optional()
    .openapi({ description: "When its Form W-9 arrived; the number is not kept" }),
  notes: multiLine(2000).nullable().optional(),
};
const VendorCreate = z.object(vendorBody).strict().openapi("VendorCreate");
const VendorPatch = z
  .object({ ...vendorBody, name: vendorBody.name.optional(), archived: z.boolean().optional() })
  .strict()
  .openapi("VendorPatch");

const about = {
  truckId: z.string().nullable(),
  trailerId: z.string().nullable(),
  tripId: z.string().nullable(),
  loadId: z.string().nullable(),
};
const Bill = z
  .object({
    id: z.string(),
    vendorId: z.string(),
    vendorName: z.string(),
    billNumber: z.string(),
    billedOn: z.string(),
    dueOn: z.string(),
    memo: z.string().nullable(),
    documentId: z.string().nullable(),
    total: money,
    paid: money,
    balance: money,
    status: z.enum(BILL_STATUSES),
    lines: z.array(
      z.object({
        accountId: z.string().nullable().openapi({ description: "Null on a line for an expense" }),
        expense: z
          .object({ id: z.string(), category: z.enum(EXPENSE_CATEGORIES), status: z.string(), amount: money })
          .nullable()
          .openapi({ description: "The expense it takes in, fixed while the bill stands" }),
        amount: money,
        description: z.string().nullable(),
        ...about,
      }),
    ),
    payments: z.array(
      z.object({
        paymentId: z.string(),
        paidOn: z.string(),
        method: z.enum(BILL_PAYMENT_METHODS),
        amount: money,
      }),
    ),
    voided: Voided,
    createdBy: z.string(),
    createdAt: instant,
    updatedAt: instant,
  })
  .openapi("Bill");
const lineAmount = z
  .number()
  .min(-10_000_000)
  .max(10_000_000)
  .refine(twoPlaces, "at most two decimal places")
  .refine((n) => Math.abs(n) >= 0.01, "must not be zero");
const BillLine = z
  .object({
    expenseId: idField.optional().openapi({
      description:
        "A reviewed expense the company paid: the line takes its amount, truck, trip and load, and its cost is not " +
        "counted again",
    }),
    accountId: idField.optional().openapi({ description: "Left out: the vendor's own" }),
    amount: lineAmount
      .optional()
      .openapi({ description: "Less than zero for something taken off this bill" }),
    description: multiLine(500).nullable().optional(),
    truckId: idField.nullable().optional(),
    trailerId: idField.nullable().optional(),
    tripId: idField.nullable().optional(),
    loadId: idField.nullable().optional(),
  })
  .strict()
  .refine(
    (l) =>
      l.expenseId === undefined
        ? l.amount !== undefined
        : [l.accountId, l.amount, l.truckId, l.trailerId, l.tripId, l.loadId].every((v) => v === undefined),
    "give amount, or expenseId with nothing but a description",
  );
const billLines = z
  .array(BillLine)
  .min(1)
  .max(500)
  .refine((ls) => {
    const ids = ls.flatMap((l) => (l.expenseId ? [l.expenseId] : []));
    return new Set(ids).size === ids.length;
  }, "an expense is there twice");
const billBody = {
  billNumber: singleLine(100).openapi({ description: "The vendor's own invoice number, once per vendor" }),
  billedOn: day,
  dueOn: day.optional().openapi({ description: "Left out: by the vendor's terms" }),
  memo: multiLine(1000).nullable().optional(),
  documentId: idField.nullable().optional().openapi({ description: "The uploaded bill" }),
  lines: billLines,
};
const BillCreate = z
  .object({ vendorId: idField, ...billBody })
  .strict()
  .openapi("BillCreate");
const BillPatchBody = z
  .object({
    ...billBody,
    billNumber: billBody.billNumber.optional(),
    billedOn: day.optional(),
    lines: billLines.optional().openapi({ description: "Replaces every line; only before any payment" }),
  })
  .strict()
  .openapi("BillPatch");
const VoidBody = z
  .object({ reason: singleLine(500) })
  .strict()
  .openapi("PayableVoid");

const Payment = z
  .object({
    id: z.string(),
    vendorId: z.string(),
    vendorName: z.string(),
    paidOn: z.string(),
    method: z.enum(BILL_PAYMENT_METHODS),
    accountId: z.string().nullable().openapi({ description: "Null: the account of the bank posting rule" }),
    reference: z.string().nullable(),
    amount: money,
    notes: z.string().nullable(),
    applications: z.array(z.object({ billId: z.string(), billNumber: z.string(), amount: money })),
    voided: Voided,
    createdBy: z.string(),
    createdAt: instant,
  })
  .openapi("BillPayment");
const PaymentCreate = z
  .object({
    vendorId: idField,
    paidOn: day,
    method: z.enum(BILL_PAYMENT_METHODS).openapi({
      description: "vendor_credit: no money moves; the vendor's credit memo pays the bill",
    }),
    accountId: idField.optional().openapi({
      description:
        "The bank or card account it came from; left out: the bank posting rule's. For vendor_credit, required: the " +
        "account the credit takes back",
    }),
    reference: optionalLine(100).optional(),
    notes: multiLine(1000).nullable().optional(),
    applications: z
      .array(
        z
          .object({
            billId: idField,
            amount: amount.optional().openapi({ description: "Left out: all that is left on the bill" }),
          })
          .strict(),
      )
      .min(1)
      .max(200)
      .refine((as) => new Set(as.map((a) => a.billId)).size === as.length, "a bill is there twice"),
  })
  .strict()
  .openapi("BillPaymentCreate");

const buckets = {
  current: money,
  days1to30: money,
  days31to60: money,
  days61to90: money,
  over90: money,
};
const Aging = z
  .object({
    asOf: z.string(),
    basis: z.enum(["due", "invoice"]),
    vendors: z.array(
      z.object({
        vendorId: z.string(),
        vendorName: z.string(),
        buckets: z.object(buckets),
        total: money,
        bills: z
          .array(
            z.object({
              id: z.string(),
              billNumber: z.string(),
              billedOn: z.string(),
              dueOn: z.string(),
              total: money,
              balance: money,
              daysPast: z.number().int(),
              bucket: z.string(),
            }),
          )
          .optional(),
      }),
    ),
    totals: z.object({ ...buckets, total: money }),
  })
  .openapi("PayablesAging");
const Totals1099 = z
  .object({
    year: z.number().int(),
    threshold: money.openapi({ description: "Payments of this much or more in the year are reported" }),
    thresholdFinal: z.boolean().openapi({
      description: "false: this year's own figure, adjusted for inflation, is not known here yet; look it up",
    }),
    payees: z.array(
      z.object({
        kind: z.string().openapi({ description: `vendor or ${DRIVER_KIND}` }),
        id: z.string(),
        name: z.string(),
        box: z.enum(FORM_1099_BOXES),
        paid: money.openapi({ description: "Counted for the form: not cards, not credits" }),
        paidByCard: money.openapi({ description: "Left out: the card company reports these on Form 1099-K" }),
        reportable: z.boolean(),
        w9ReceivedOn: z.string().nullable(),
        notOnBills: money.openapi({
          description: "Company expenses under this vendor's name on no bill: not counted, worth a look",
        }),
      }),
    ),
  })
  .openapi("Form1099Totals");

const Id = z.object({ id: z.string() });
const listed = <T extends z.ZodTypeAny>(item: T) =>
  json(z.object({ items: z.array(item), nextCursor: z.string().nullable() }));
const badList = problemResponse("A filter is invalid (validation), or the cursor (invalid-cursor)");
const body = <T extends z.ZodTypeAny>(schema: T) => ({ content: json(schema), required: true });

const vendorsRoute = route(
  {
    method: "get",
    path: "/v1/accounting/vendors",
    operationId: "accounting.listVendors",
    summary: "Vendors, by name",
    request: {
      query: listParamsSchema.extend({
        archived: archivedFilter,
        q: singleLine(200).optional().openapi({ description: "Text in the name" }),
      }),
    },
    responses: { 200: { description: "Vendors", content: listed(Vendor) }, 400: badList },
  },
  READ,
);
const vendorRoute = route(
  {
    method: "get",
    path: "/v1/accounting/vendors/{id}",
    operationId: "accounting.getVendor",
    summary: "One vendor",
    request: { params: Id },
    responses: { 200: { description: "The vendor", content: json(Vendor) }, 404: missing("vendor") },
  },
  READ,
);
const createVendorRoute = route(
  {
    method: "post",
    path: "/v1/accounting/vendors",
    operationId: "accounting.createVendor",
    summary: "Add a vendor",
    description: IDEMPOTENT,
    request: { body: body(VendorCreate) },
    responses: {
      201: { description: "Added", content: json(Vendor) },
      400: badRequest,
      409: state("another vendor has the name"),
      ...badLink,
    },
  },
  WRITE,
);
const patchVendorRoute = route(
  {
    method: "patch",
    path: "/v1/accounting/vendors/{id}",
    operationId: "accounting.updateVendor",
    summary: "Change or archive a vendor",
    description: IDEMPOTENT,
    request: { params: Id, body: body(VendorPatch) },
    responses: {
      200: { description: "Changed", content: json(Vendor) },
      400: badRequest,
      404: missing("vendor"),
      409: state("another vendor has the name"),
      ...badLink,
    },
  },
  WRITE,
);
const billsRoute = route(
  {
    method: "get",
    path: "/v1/accounting/bills",
    operationId: "accounting.listBills",
    summary: "Vendor bills, newest first",
    request: {
      query: listParamsSchema.extend({
        vendorId: idField.optional(),
        status: z.enum(BILL_STATUSES).optional(),
        dueBy: day
          .optional()
          .openapi({ description: "Not paid in full and due by this day: what to pay next" }),
        from: day.optional().openapi({ description: "Billed on or after" }),
        to: day.optional(),
        q: singleLine(200).optional().openapi({ description: "Text in the number or memo" }),
      }),
    },
    responses: { 200: { description: "Bills", content: listed(Bill) }, 400: badList },
  },
  READ,
);
const billRoute = route(
  {
    method: "get",
    path: "/v1/accounting/bills/{id}",
    operationId: "accounting.getBill",
    summary: "One bill",
    request: { params: Id },
    responses: { 200: { description: "The bill", content: json(Bill) }, 404: missing("bill") },
  },
  READ,
);
const createBillRoute = route(
  {
    method: "post",
    path: "/v1/accounting/bills",
    operationId: "accounting.createBill",
    summary: "Enter a vendor's bill",
    description:
      "Each line is a cost of its own, or names an expense recorded before, so a shop invoice is never counted twice. " +
      IDEMPOTENT,
    request: { body: body(BillCreate) },
    responses: {
      201: { description: "Entered", content: json(Bill) },
      400: badRequest,
      409: state(
        "the vendor has that bill number, an expense is on another bill, or an account follows records",
      ),
      ...badLink,
    },
  },
  WRITE,
);
const patchBillRoute = route(
  {
    method: "patch",
    path: "/v1/accounting/bills/{id}",
    operationId: "accounting.updateBill",
    summary: "Change a bill",
    description: `The books follow. ${IDEMPOTENT}`,
    request: { params: Id, body: body(BillPatchBody) },
    responses: {
      200: { description: "Changed", content: json(Bill) },
      400: badRequest,
      404: missing("bill"),
      409: state("it is void, its lines were paid on, a payment is dated before it, or its number is taken"),
      ...badLink,
    },
  },
  WRITE,
);
const voidBillRoute = route(
  {
    method: "post",
    path: "/v1/accounting/bills/{id}/void",
    operationId: "accounting.voidBill",
    summary: "Void a bill",
    description: `Counts from today; its expenses may go on another bill. ${IDEMPOTENT}`,
    request: { params: Id, body: body(VoidBody) },
    responses: {
      200: { description: "Void", content: json(Bill) },
      400: badRequest,
      404: missing("bill"),
      409: state("it is void already, or something was paid on it"),
      ...keyResponses,
    },
  },
  WRITE,
);
const expensesRoute = route(
  {
    method: "get",
    path: "/v1/accounting/payables/expenses",
    operationId: "accounting.listUnbilledExpenses",
    summary: "Company expenses on no bill yet, newest first",
    description: "What a fuel card's or a shop's bill can be made of.",
    request: {
      query: listParamsSchema.extend({
        vendor: singleLine(200).optional().openapi({ description: "Text in the expense's vendor" }),
        to: day.optional(),
      }),
    },
    responses: {
      200: {
        description: "Expenses",
        content: listed(
          z.object({
            id: z.string(),
            category: z.enum(EXPENSE_CATEGORIES),
            amount: money,
            incurredOn: z.string(),
            vendor: z.string().nullable(),
            paymentRef: z.string().nullable(),
            truckId: z.string().nullable(),
          }),
        ),
      },
      400: badList,
    },
  },
  READ,
);
const paymentsRoute = route(
  {
    method: "get",
    path: "/v1/accounting/bill-payments",
    operationId: "accounting.listBillPayments",
    summary: "Payments to vendors, newest first",
    request: {
      query: listParamsSchema.extend({
        vendorId: idField.optional(),
        from: day.optional().openapi({ description: "Paid on or after" }),
        to: day.optional(),
      }),
    },
    responses: { 200: { description: "Payments", content: listed(Payment) }, 400: badList },
  },
  READ,
);
const paymentRoute = route(
  {
    method: "get",
    path: "/v1/accounting/bill-payments/{id}",
    operationId: "accounting.getBillPayment",
    summary: "One payment to a vendor",
    request: { params: Id },
    responses: { 200: { description: "The payment", content: json(Payment) }, 404: missing("payment") },
  },
  READ,
);
const createPaymentRoute = route(
  {
    method: "post",
    path: "/v1/accounting/bill-payments",
    operationId: "accounting.createBillPayment",
    summary: "Record a payment of one or more of a vendor's bills",
    description: `Records it; no money is sent. ${IDEMPOTENT}`,
    request: { body: body(PaymentCreate) },
    responses: {
      201: { description: "Recorded", content: json(Payment) },
      400: badRequest,
      409: state("a bill is void, paid, or owes less, or the account can't pay"),
      ...badLink,
    },
  },
  WRITE,
);
const voidPaymentRoute = route(
  {
    method: "post",
    path: "/v1/accounting/bill-payments/{id}/void",
    operationId: "accounting.voidBillPayment",
    summary: "Void a payment to a vendor",
    description: `Its bills are owed again from today. ${IDEMPOTENT}`,
    request: { params: Id, body: body(VoidBody) },
    responses: {
      200: { description: "Void", content: json(Payment) },
      400: badRequest,
      404: missing("payment"),
      409: state("it is void already"),
      ...keyResponses,
    },
  },
  WRITE,
);
const agingRoute = route(
  {
    method: "get",
    path: "/v1/accounting/payables/aging",
    operationId: "accounting.payablesAging",
    summary: "What is owed to vendors, by age, as of any day",
    description: "Counts what had happened by the end of that day, as receivables aging does.",
    request: {
      query: z.object({
        asOf: day.optional().openapi({ description: "Left out: today" }),
        basis: z
          .enum(["due", "invoice"])
          .default("due")
          .openapi({ description: "Age from the due date, or from the bill's date" }),
        vendorId: idField.optional(),
        detail: z.enum(["true"]).optional().openapi({ description: "true: list each vendor's open bills" }),
      }),
    },
    responses: {
      200: { description: "The aging", content: json(Aging) },
      400: badRequest,
      409: notOpen,
    },
  },
  READ,
);
const totalsRoute = route(
  {
    method: "get",
    path: "/v1/accounting/reports/1099",
    operationId: "accounting.totals1099",
    summary: "What each vendor and owner-operator was paid in a year, for Form 1099",
    description:
      "Vendors marked with a box, by payments of their bills; owner-operators, by gross pay on statements paid in the " +
      "year. The forms are filed elsewhere.",
    request: { query: z.object({ year: z.coerce.number().int().min(2000).max(2199) }) },
    responses: {
      200: { description: "The totals", content: json(Totals1099) },
      400: badRequest,
      409: notOpen,
    },
  },
  READ,
);

const nameCursor = z.object({ name: singleLine(200), id: z.string().regex(UUID_RE) });

export function mountPayableRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const { db } = deps;
  const { run, today, current } = bookTools(deps);
  const opened = async () => {
    if (!(await findBook(db))) throw booksNotOpen();
  };
  const before = (cursor: string | undefined) => (cursor ? decodeIdCursor(cursor).id : undefined);
  const byId = (r: { id: string }) => ({ id: r.id });

  app.openapi(vendorsRoute, async (c) => {
    const { cursor, ...q } = c.req.valid("query");
    const after = cursor === undefined ? undefined : nameCursor.safeParse(decodeCursor(cursor));
    if (after && !after.success) {
      throw new Problem(400, "invalid-cursor", "Invalid Cursor", "The cursor could not be decoded");
    }
    const rows = await listVendors(db, { ...q, after: after?.data });
    const { items, nextCursor } = page(rows, q.limit, (r) => ({ name: r.name, id: r.id }));
    return c.json({ items: items.map(presentVendor), nextCursor }, 200);
  });
  app.openapi(vendorRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findVendor(db, id) : undefined;
    if (!row) throw notFound("Vendor not found");
    return c.json(presentVendor(row), 200);
  });
  app.openapi(createVendorRoute, async (c) => {
    const input = c.req.valid("json");
    return c.json(await run(c, 201, async (tx, by) => presentVendor(await createVendor(tx, by, input))), 201);
  });
  app.openapi(patchVendorRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const out = await run(c, 200, async (tx, by) => {
      const row = id ? await updateVendor(tx, by, id, input) : undefined;
      if (!row) throw notFound("Vendor not found");
      return presentVendor(row);
    });
    return c.json(out, 200);
  });

  app.openapi(billsRoute, async (c) => {
    const { cursor, ...q } = c.req.valid("query");
    const rows = await listBills(db, { ...q, before: before(cursor) });
    const { items, nextCursor } = page(rows, q.limit, byId);
    return c.json({ items: items.map(presentBill), nextCursor }, 200);
  });
  app.openapi(billRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findBill(db, id) : undefined;
    if (!row) throw notFound("Bill not found");
    return c.json(presentBill(row), 200);
  });
  app.openapi(createBillRoute, async (c) => {
    const input = c.req.valid("json");
    return c.json(await run(c, 201, async (tx, by) => presentBill(await createBill(tx, by, input))), 201);
  });
  app.openapi(patchBillRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const out = await run(c, 200, async (tx, by) => {
      const row = id ? await updateBill(tx, by, id, input) : undefined;
      if (!row) throw notFound("Bill not found");
      return presentBill(row);
    });
    return c.json(out, 200);
  });
  app.openapi(voidBillRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const { reason } = c.req.valid("json");
    const out = await run(c, 200, async (tx, by) => {
      const row = id ? await voidBill(tx, by, id, reason) : undefined;
      if (!row) throw notFound("Bill not found");
      return presentBill(row);
    });
    return c.json(out, 200);
  });
  app.openapi(expensesRoute, async (c) => {
    const { cursor, ...q } = c.req.valid("query");
    const { items, nextCursor } = page(
      await unbilledExpenses(db, { ...q, before: before(cursor) }),
      q.limit,
      byId,
    );
    return c.json({ items: items.map((e) => ({ ...e, amount: Number(e.amount) })), nextCursor }, 200);
  });

  app.openapi(paymentsRoute, async (c) => {
    const { cursor, ...q } = c.req.valid("query");
    const rows = await listBillPayments(db, { ...q, before: before(cursor) });
    const { items, nextCursor } = page(rows, q.limit, byId);
    return c.json({ items: items.map(presentBillPayment), nextCursor }, 200);
  });
  app.openapi(paymentRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findBillPayment(db, id) : undefined;
    if (!row) throw notFound("Bill payment not found");
    return c.json(presentBillPayment(row), 200);
  });
  app.openapi(createPaymentRoute, async (c) => {
    const input = c.req.valid("json");
    return c.json(
      await run(c, 201, async (tx, by) => presentBillPayment(await createBillPayment(tx, by, input))),
      201,
    );
  });
  app.openapi(voidPaymentRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const { reason } = c.req.valid("json");
    const out = await run(c, 200, async (tx, by) => {
      if (!id) throw notFound("Bill payment not found");
      return presentBillPayment(await voidBillPayment(tx, by, id, reason));
    });
    return c.json(out, 200);
  });

  app.openapi(agingRoute, async (c) => {
    await opened();
    const q = c.req.valid("query");
    return c.json(
      await payablesAging(db, {
        asOf: q.asOf ?? (await today()),
        basis: q.basis,
        vendorId: q.vendorId,
        detail: q.detail === "true",
      }),
      200,
    );
  });
  app.openapi(totalsRoute, async (c) => {
    await current();
    return c.json(await totals1099(db, c.req.valid("query").year, DRIVER_KIND), 200);
  });
}
