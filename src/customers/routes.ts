import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { type PrincipalEnv, requireScope } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { authorityFor, caller, IDEMPOTENT, idOf, keyResponses, optionalLine } from "../fleet/http.js";
import { address, addressInput } from "../http/address.js";
import { archivedFilter, multiLine, problemResponse, singleLine } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page } from "../http/pagination.js";
import { notFound } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { canReadCustomer, presentCustomer } from "../policy/customers.js";
import { createCustomer, findCustomer, listCustomers, updateCustomer } from "./store.js";

// Customers over HTTP: list, read, create and update. A customer no longer
// billed is archived; there is no delete, since loads keep naming it.

const Customer = z
  .object({
    id: z.string(),
    name: z.string(),
    billingAddress: address().nullable().openapi({ description: "Where invoices are sent" }),
    billingEmail: z.string().nullable().openapi({ description: "Where invoices are emailed" }),
    phone: z.string().nullable(),
    notes: z.string().nullable(),
    archived: z.boolean(),
    archivedAt: z.string().datetime().nullable(),
    createdBy: z.string().openapi({ description: "The principal that created it" }),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("Customer");

const fieldsIn = {
  billingAddress: addressInput()
    .nullable()
    .openapi({ description: "Replaces the whole address; null removes it" }),
  billingEmail: z.string().trim().max(254).email().nullable(),
  phone: optionalLine(40),
  notes: multiLine(10_000).nullable(),
};

const CreateBody = z
  .object({
    name: singleLine(200).openapi({ description: "Unique among active customers, ignoring case" }),
    billingAddress: fieldsIn.billingAddress.optional(),
    billingEmail: fieldsIn.billingEmail.optional(),
    phone: fieldsIn.phone.optional(),
    notes: fieldsIn.notes.optional(),
  })
  .strict()
  .openapi("CustomerCreate");

const PatchBody = z
  .object({
    name: singleLine(200).optional(),
    billingAddress: fieldsIn.billingAddress.optional(),
    billingEmail: fieldsIn.billingEmail.optional(),
    phone: fieldsIn.phone.optional(),
    notes: fieldsIn.notes.optional(),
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
  archived: archivedFilter,
  q: singleLine(200).optional().openapi({ description: "Text found anywhere in the name, ignoring case" }),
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
        content: json(z.object({ items: z.array(Customer), nextCursor: z.string().nullable() })),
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
      409: problemResponse("An active customer has the name (name-taken), or idempotency-in-progress"),
      ...keyResponses,
    },
  }),
  write,
);

const noSuchCustomer = () => notFound("Customer not found");
type CustomerBody = z.infer<typeof Customer>;

export function mountCustomerRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const { limit, cursor, archived, q } = c.req.valid("query");
    const rows = await listCustomers(deps.db, {
      limit,
      archived,
      q,
      ...(cursor ? { after: decodeIdCursor(cursor).id } : {}),
    });
    const { items, nextCursor } = page(rows, limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((row) => presentCustomer(p, row) as CustomerBody), nextCursor }, 200);
  });

  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id && canReadCustomer(p) ? await findCustomer(deps.db, id) : undefined;
    if (!row) throw noSuchCustomer();
    return c.json(presentCustomer(p, row) as CustomerBody, 200);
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
        return { status: 201, body: presentCustomer(current, row) };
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
        return { status: 200, body: presentCustomer(current, row) };
      },
      authority.config,
      authority.current,
    );
    return c.json(body as CustomerBody, status as 200);
  });
}
