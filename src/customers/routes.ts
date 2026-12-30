import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { SignedIn } from "../core/auth/principal.js";
import { type PrincipalEnv, requireScope } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { DOCUMENT_TYPES, INVOICE_DELIVERY_METHODS, REQUIRABLE_TYPES } from "../db/schema/index.js";
import { fleetToday } from "../fleet/common.js";
import { authorityFor, caller, IDEMPOTENT, idOf, keyResponses, optionalLine } from "../fleet/http.js";
import { address, addressInput } from "../http/address.js";
import { archivedFilter, arrivalGrace, multiLine, problemResponse, singleLine } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { listParamsSchema, page } from "../http/pagination.js";
import { notFound } from "../http/problems.js";
import { placeOf, sortedPageSchema, sortParam } from "../http/sorting.js";
import { exposureOf } from "../invoices/store.js";
import { classifyRoute } from "../policy/credentials.js";
import { canReadCustomer, presentCustomer, seesExposure } from "../policy/customers.js";
import { CarrierProfile, carrierIn } from "./fields.js";
import {
  type CustomerRow,
  createCustomer,
  documentDefaults,
  findCustomer,
  listCustomers,
  setDocumentDefaults,
  updateCustomer,
} from "./store.js";

// Customers over HTTP: list, read, create and update. A customer no longer
// billed is archived; there is no delete, since loads keep naming it.

const Customer = z
  .object({
    id: z.string(),
    name: z.string(),
    billingAddress: address().nullable().openapi({ description: "Where invoices are sent" }),
    invoiceEmails: z.array(z.string()).openapi({ description: "Where invoices are emailed" }),
    phone: z.string().nullable(),
    paymentTermsDays: z.number().int().nullable().openapi({
      description: "Net days: an invoice is due this many days after its date. Null: due on receipt",
    }),
    creditLimit: z.number().nullable().openapi({
      description: "How much the customer may owe at once. Shown, never enforced; null: none set",
    }),
    creditExposure: z
      .object({
        overdue: z.number().openapi({ description: "Issued invoices past their due date" }),
        invoiced: z.number().openapi({ description: "Issued invoices not yet due" }),
        uninvoiced: z.number().openapi({ description: "Revenue of open loads not yet invoiced" }),
        total: z.number(),
        overLimit: z.boolean().openapi({ description: "total is above creditLimit" }),
      })
      .optional()
      .openapi({ description: "What the customer owes and has booked. Answered only with rates:read" }),
    mcNumber: z.string().nullable().openapi({ description: "FMCSA docket (MC) number, digits only" }),
    dotNumber: z.string().nullable().openapi({ description: "USDOT number, digits only" }),
    carrier: CarrierProfile.nullable().openapi({
      description: "For a carrier the company is leased to (GET /v1/leases); null: none given",
    }),
    notes: z.string().nullable(),
    requiredDocuments: z.array(z.enum(DOCUMENT_TYPES)).openapi({
      description:
        "Document types an invoice for this customer needs on the load first (409 documents-missing)",
    }),
    podFromBol: z.boolean().openapi({ description: "A BOL stands in for a missing POD" }),
    arrivalGraceMinutes: z
      .number()
      .int()
      .nullable()
      .openapi({
        description:
          "How long after an appointment this customer's trucks may come and not be late, unless the load or the " +
          "stop sets its own. Null: no grace",
      }),
    invoiceDelivery: z
      .object({
        method: z.enum(INVOICE_DELIVERY_METHODS).nullable().openapi({
          description: "Null: email when the customer has invoice addresses, else portal",
        }),
        effectiveMethod: z.enum(INVOICE_DELIVERY_METHODS).openapi({ description: "The method in use" }),
        autoSend: z.boolean(),
        attachments: z.enum(["combined", "separate"]),
        portalUrl: z.string().nullable(),
        portalNotes: z.string().nullable(),
      })
      .openapi({ description: "How invoices reach this customer (docs/operations/invoice-delivery.md)" }),
    archived: z.boolean(),
    archivedAt: z.string().datetime().nullable(),
    createdBy: z.string().openapi({ description: "The principal that created it" }),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("Customer");

// An MC or DOT number: digits, with the prefix, spaces or dashes people type
// around them dropped ("MC-123456" is 123456).
const docketNumber = (prefix: string) =>
  z
    .string()
    .max(20)
    .transform((v) =>
      v
        .toUpperCase()
        .replace(new RegExp(`^\\s*${prefix}[\\s#:-]*`), "")
        .replace(/[\s-]/g, ""),
    )
    .refine((v) => /^[0-9]{1,8}$/.test(v), `must be a ${prefix} number of 1 to 8 digits`)
    .nullable();

const fieldsIn = {
  billingAddress: addressInput()
    .nullable()
    .openapi({ description: "Replaces the whole address; null removes it" }),
  invoiceEmails: z
    .array(z.string().trim().max(254).email())
    .max(10)
    .transform((list) => [...new Set(list.map((e) => e.toLowerCase()))])
    .openapi({ description: "Up to 10 addresses invoices are emailed to; replaces the whole list" }),
  phone: optionalLine(40),
  paymentTermsDays: z.number().int().min(0).max(365).nullable(),
  creditLimit: z
    .number()
    .min(0)
    .max(9_999_999_999.99)
    .refine((v) => Math.abs(Math.round(v * 100) - v * 100) < 1e-6, "must have at most two decimal places")
    .nullable(),
  mcNumber: docketNumber("MC"),
  dotNumber: docketNumber("DOT"),
  carrier: carrierIn.nullable(),
  notes: multiLine(10_000).nullable(),
  requiredDocuments: z
    .array(z.enum(REQUIRABLE_TYPES))
    .max(20)
    .transform((list) => [...new Set(list)])
    .openapi({
      description:
        "Replaces the whole list. Left out on create: the fleet default (GET /v1/settings/required-documents)",
    }),
  podFromBol: z.boolean(),
  arrivalGraceMinutes: arrivalGrace.openapi({
    description:
      "For a customer whose appointments are loose. Counts for all its loads that set none of their own, past " +
      "ones too; bonuses already approved stay as they are. Null: no grace",
  }),
  invoiceDelivery: z
    .object({
      method: z
        .enum(["email", "portal", "mail", "none"])
        .nullable()
        .optional()
        .openapi({
          description:
            "email, portal (uploaded by hand), mail (originals), or none (a record of what is owed, never sent). " +
            "Null: email when the customer has invoice addresses, else portal. factoring and edi are reserved",
        }),
      autoSend: z.boolean().optional().openapi({
        description: "Email the invoice as soon as it is issued (method email only). Default false",
      }),
      attachments: z.enum(["combined", "separate"]).optional().openapi({
        description: "One PDF of the invoice and its documents (default), or each file on its own",
      }),
      portalUrl: z.string().url().max(500).nullable().optional(),
      portalNotes: multiLine(2_000).nullable().optional(),
    })
    .strict()
    .openapi({ description: "Only the fields given change" }),
};

const CreateBody = z
  .object({
    name: singleLine(200).openapi({ description: "Unique among active customers, ignoring case" }),
    billingAddress: fieldsIn.billingAddress.optional(),
    invoiceEmails: fieldsIn.invoiceEmails.optional(),
    phone: fieldsIn.phone.optional(),
    paymentTermsDays: fieldsIn.paymentTermsDays.optional(),
    creditLimit: fieldsIn.creditLimit.optional(),
    mcNumber: fieldsIn.mcNumber.optional(),
    dotNumber: fieldsIn.dotNumber.optional(),
    carrier: fieldsIn.carrier.optional(),
    notes: fieldsIn.notes.optional(),
    requiredDocuments: fieldsIn.requiredDocuments.optional(),
    podFromBol: fieldsIn.podFromBol.optional(),
    arrivalGraceMinutes: fieldsIn.arrivalGraceMinutes.optional(),
    invoiceDelivery: fieldsIn.invoiceDelivery.optional(),
  })
  .strict()
  .openapi("CustomerCreate");

const PatchBody = z
  .object({
    name: singleLine(200).optional(),
    billingAddress: fieldsIn.billingAddress.optional(),
    invoiceEmails: fieldsIn.invoiceEmails.optional(),
    phone: fieldsIn.phone.optional(),
    paymentTermsDays: fieldsIn.paymentTermsDays.optional(),
    creditLimit: fieldsIn.creditLimit.optional(),
    mcNumber: fieldsIn.mcNumber.optional(),
    dotNumber: fieldsIn.dotNumber.optional(),
    carrier: fieldsIn.carrier.optional(),
    notes: fieldsIn.notes.optional(),
    requiredDocuments: fieldsIn.requiredDocuments.optional(),
    podFromBol: fieldsIn.podFromBol.optional(),
    arrivalGraceMinutes: fieldsIn.arrivalGraceMinutes.optional(),
    invoiceDelivery: fieldsIn.invoiceDelivery.optional(),
    archived: z
      .boolean()
      .optional()
      .openapi({
        description:
          "true archives the customer, false restores it (409 name-taken if an active customer has its name now). " +
          "An archived customer keeps its loads but gets no new ones.",
      }),
  })
  .strict()
  .openapi("CustomerPatch");

const ListQuery = listParamsSchema.extend({
  sort: sortParam(["name"]),
  archived: archivedFilter,
  q: singleLine(200).optional().openapi({ description: "Text found anywhere in the name, ignoring case" }),
  carrier: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional()
    .openapi({ description: "true: carriers only: with carrier details, a lease or a paper of their own" }),
});
const CustomerId = z.object({ id: z.string() });

const read = { kind: "scoped", scopes: [SCOPE.customersRead] } as const;
const write = { kind: "scoped", scopes: [SCOPE.customersWrite] } as const;
const missing = problemResponse("No such customer (not-found)");
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/customers",
    tags: ["customers"],
    operationId: "customers.list",
    summary: "List customers, oldest first",
    middleware: [requireScope(SCOPE.customersRead)],
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Customers",
        content: json(sortedPageSchema(Customer)),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  }),
  read,
);

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/customers/{id}",
    tags: ["customers"],
    operationId: "customers.get",
    summary: "Read one customer",
    middleware: [requireScope(SCOPE.customersRead)],
    request: { params: CustomerId },
    responses: { 200: { description: "The customer", content: json(Customer) }, 404: missing },
  }),
  read,
);

const createCustomerRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/customers",
    tags: ["customers"],
    operationId: "customers.create",
    summary: "Create a customer",
    description: `A bill-to party for loads. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.customersWrite)],
    request: { body: { content: json(CreateBody), required: true } },
    responses: {
      201: { description: "The new customer", content: json(Customer) },
      400: problemResponse("An invalid field (validation)"),
      409: problemResponse("An active customer has the name (name-taken), or idempotency-in-progress"),
      ...keyResponses,
    },
  }),
  write,
);

const updateRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/customers/{id}",
    tags: ["customers"],
    operationId: "customers.update",
    summary: "Change a customer",
    description:
      "Only the fields given change; null clears an optional one. A patch that changes nothing writes " +
      `nothing and answers with the customer. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.customersWrite)],
    request: { params: CustomerId, body: { content: json(PatchBody), required: true } },
    responses: {
      200: { description: "The customer as it is now", content: json(Customer) },
      400: problemResponse("An invalid field (validation)"),
      404: missing,
      409: problemResponse(
        "An active customer has the name (name-taken), archiving a carrier with a lease that is not over (lease-state), or idempotency-in-progress",
      ),
      ...keyResponses,
    },
  }),
  write,
);

const noSuchCustomer = () => notFound("Customer not found");
type CustomerBody = z.infer<typeof Customer>;

// Customers as the caller sees them, with credit exposure for a caller who
// may see revenue.
async function presentAll(db: Pick<Tx, "select">, p: SignedIn, rows: CustomerRow[]) {
  const exposure = seesExposure(p)
    ? await exposureOf(
        db,
        rows.map((r) => r.id),
        await fleetToday(db, new Date()),
      )
    : new Map();
  return rows.map((row) => presentCustomer(p, row, exposure.get(row.id)) as CustomerBody);
}

const DocumentDefaults = z
  .object({
    requiredDocuments: fieldsIn.requiredDocuments,
    podFromBol: z.boolean(),
  })
  .strict()
  .openapi("RequiredDocumentDefaults");

const getDefaultsRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/settings/required-documents",
    tags: ["customers"],
    operationId: "settings.requiredDocuments.get",
    summary: "The required documents a new customer gets",
    middleware: [requireScope(SCOPE.customersRead)],
    responses: {
      200: { description: "The defaults", content: { "application/json": { schema: DocumentDefaults } } },
    },
  }),
  { kind: "scoped", scopes: [SCOPE.customersRead] },
);

const putDefaultsRoute = classifyRoute(
  createRoute({
    method: "put",
    path: "/v1/settings/required-documents",
    tags: ["customers"],
    operationId: "settings.requiredDocuments.put",
    summary: "Set the required documents a new customer gets",
    description:
      "Applies to customers created after, when they name none. Existing customers keep their own lists. " +
      IDEMPOTENT,
    middleware: [requireScope(SCOPE.customersWrite)],
    request: { body: { content: { "application/json": { schema: DocumentDefaults } }, required: true } },
    responses: {
      200: { description: "The defaults", content: { "application/json": { schema: DocumentDefaults } } },
      400: problemResponse("An unknown document type (validation)"),
      ...keyResponses,
    },
  }),
  { kind: "scoped", scopes: [SCOPE.customersWrite] },
);

export function mountCustomerRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(getDefaultsRoute, async (c) =>
    c.json((await documentDefaults(deps.db)) as z.infer<typeof DocumentDefaults>, 200),
  );

  app.openapi(putDefaultsRoute, async (c) => {
    const p = caller(c);
    const input = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.customersWrite);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "PUT",
      "/v1/settings/required-documents",
      async (tx, current) => ({ status: 200, body: await setDocumentDefaults(tx, current, input) }),
      authority.config,
      authority.current,
    );
    return c.json(body as z.infer<typeof DocumentDefaults>, 200);
  });

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const { limit, offset, total, cursor, sort, archived, q, carrier } = c.req.valid("query");
    const rows = await listCustomers(deps.db, {
      limit,
      offset,
      total,
      archived,
      q,
      carrier,
      ...placeOf({ cursor, sort }),
    });
    const { items, ...more } = page(rows, limit, (row) => ({ id: row.id }));
    return c.json({ items: await presentAll(deps.db, p, items), ...more }, 200);
  });

  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id && canReadCustomer(p) ? await findCustomer(deps.db, id) : undefined;
    if (!row) throw noSuchCustomer();
    const [body] = await presentAll(deps.db, p, [row]);
    return c.json(body as CustomerBody, 200);
  });

  app.openapi(createCustomerRoute, async (c) => {
    const p = caller(c);
    const input = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.customersWrite);
    const { status, body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      "/v1/customers",
      async (tx, current) => {
        const row = await createCustomer(tx, current, input);
        return { status: 201, body: (await presentAll(tx, current, [row]))[0] };
      },
      authority.config,
      authority.current,
    );
    return c.json(body as CustomerBody, status as 201);
  });

  app.openapi(updateRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const patch = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.customersWrite);
    const { status, body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "PATCH",
      id === null ? c.req.path : `/v1/customers/${id}`,
      async (tx, current) => {
        const row = id === null ? undefined : await updateCustomer(tx, current, id, patch);
        if (!row) throw noSuchCustomer();
        return { status: 200, body: (await presentAll(tx, current, [row]))[0] };
      },
      authority.config,
      authority.current,
    );
    return c.json(body as CustomerBody, status as 200);
  });
}
