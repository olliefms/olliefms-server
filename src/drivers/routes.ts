import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { assertStillHolds } from "../core/auth/authority.js";
import { type PrincipalEnv, requireScope } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import {
  authorityFor,
  caller,
  IDEMPOTENT,
  idField,
  idOf,
  keyResponses,
  optionalLine,
  regionCode,
} from "../fleet/http.js";
import { archivedFilter, multiLine, problemResponse, singleLine } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page } from "../http/pagination.js";
import { notFound } from "../http/problems.js";
import { PayRatesPatchSchema, PayRatesSchema } from "../pay/rates.js";
import { classifyRoute } from "../policy/credentials.js";
import { canReadDriver, presentDriver } from "../policy/drivers.js";
import { createDriver, deleteDriver, findDriver, listDrivers, updateDriver } from "./store.js";

// Drivers over HTTP: list, read, create, update and delete. A driver no
// longer driving is archived; delete is for one created by mistake, before
// any history. Who sits in which truck is the truck's roster
// (PUT /v1/trucks/{id}/roster, src/assets/routes.ts).

const Driver = z
  .object({
    id: z.string(),
    name: z.string(),
    principalId: z.string().nullable().openapi({
      description:
        "The principal (user account) linked to this driver: it reaches the driver's records under :self scopes",
    }),
    terminalId: z
      .string()
      .nullable()
      .openapi({ description: "The home terminal. Pay periods follow its time zone." }),
    truckId: z.string().nullable().openapi({ description: "The truck the driver is seated in now" }),
    phone: z.string().nullable(),
    email: z.string().nullable(),
    licenseNumber: z.string().nullable(),
    licenseState: z.string().nullable(),
    licenseExpiresOn: z.string().nullable().openapi({ description: "YYYY-MM-DD" }),
    notes: z.string().nullable(),
    payRates: PayRatesSchema.optional().openapi({
      description:
        "The driver's own pay rates; null for one means the home terminal's. Shown with pay:read only.",
    }),
    archived: z.boolean(),
    archivedAt: z.string().datetime().nullable(),
    createdBy: z.string().openapi({ description: "The principal that created it" }),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("Driver");

const fieldsIn = {
  principalId: idField.nullable().openapi({
    description:
      "A user's principal id (409 principal-unavailable for a missing one, a device or service account, or one " +
      "linked to another driver)",
  }),
  terminalId: idField.nullable().openapi({
    description: "An active terminal's id (409 terminal-unavailable otherwise)",
  }),
  phone: optionalLine(40),
  email: z.string().trim().max(254).email().nullable(),
  licenseNumber: optionalLine(40),
  licenseState: regionCode,
  licenseExpiresOn: z
    .string()
    .date()
    .nullable()
    .openapi({ description: "YYYY-MM-DD", example: "2027-06-30" }),
  notes: multiLine(10_000).nullable(),
  payRates: PayRatesPatchSchema.optional().openapi({
    description: "Needs pay:write as well (403 insufficient_scope otherwise). Only the rates given change.",
  }),
};

const CreateBody = z
  .object({
    name: singleLine(200),
    principalId: fieldsIn.principalId.optional(),
    terminalId: fieldsIn.terminalId.optional(),
    phone: fieldsIn.phone.optional(),
    email: fieldsIn.email.optional(),
    licenseNumber: fieldsIn.licenseNumber.optional(),
    licenseState: fieldsIn.licenseState.optional(),
    licenseExpiresOn: fieldsIn.licenseExpiresOn.optional(),
    notes: fieldsIn.notes.optional(),
    payRates: fieldsIn.payRates,
  })
  .strict()
  .openapi("DriverCreate");

const PatchBody = z
  .object({
    name: singleLine(200).optional(),
    principalId: fieldsIn.principalId.optional(),
    terminalId: fieldsIn.terminalId.optional(),
    phone: fieldsIn.phone.optional(),
    email: fieldsIn.email.optional(),
    licenseNumber: fieldsIn.licenseNumber.optional(),
    licenseState: fieldsIn.licenseState.optional(),
    licenseExpiresOn: fieldsIn.licenseExpiresOn.optional(),
    notes: fieldsIn.notes.optional(),
    payRates: fieldsIn.payRates,
    archived: z
      .boolean()
      .optional()
      .openapi({
        description:
          "true archives the driver, false restores them. A driver seated in a truck cannot be archived " +
          "(409 driver-in-use). An archived driver's principal reaches nothing under :self scopes.",
      }),
  })
  .strict()
  .openapi("DriverPatch");

const ListQuery = listParamsSchema.extend({
  archived: archivedFilter,
  q: singleLine(200).optional().openapi({ description: "Text found anywhere in the name, ignoring case" }),
  terminalId: idField.optional().openapi({ description: "Only drivers based at this terminal" }),
});
const DriverId = z.object({ id: z.string() });

const read = { kind: "scoped", scopes: [SCOPE.driversRead] } as const;
const write = { kind: "scoped", scopes: [SCOPE.driversWrite] } as const;
const remove = { kind: "scoped", scopes: [SCOPE.driversDelete] } as const;
const missing = problemResponse("No such driver (not-found)");
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/drivers",
    tags: ["drivers"],
    operationId: "drivers.list",
    summary: "List drivers, oldest first",
    middleware: [requireScope(SCOPE.driversRead)],
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Drivers",
        content: json(z.object({ items: z.array(Driver), nextCursor: z.string().nullable() })),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  }),
  read,
);

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/drivers/{id}",
    tags: ["drivers"],
    operationId: "drivers.get",
    summary: "Read one driver",
    middleware: [requireScope(SCOPE.driversRead)],
    request: { params: DriverId },
    responses: { 200: { description: "The driver", content: json(Driver) }, 404: missing },
  }),
  read,
);

const conflicts =
  "The terminal is missing or archived (terminal-unavailable), the principal cannot be linked " +
  "(principal-unavailable), or idempotency-in-progress";

const createDriverRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/drivers",
    tags: ["drivers"],
    operationId: "drivers.create",
    summary: "Create a driver",
    description: `With no terminalId, the driver is based at the default terminal, if there is one. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.driversWrite)],
    request: { body: { content: json(CreateBody), required: true } },
    responses: {
      201: { description: "The new driver", content: json(Driver) },
      400: problemResponse("An invalid field (validation)"),
      403: problemResponse("payRates given without pay:write (insufficient_scope)"),
      409: problemResponse(conflicts),
      ...keyResponses,
    },
  }),
  write,
);

const updateRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/drivers/{id}",
    tags: ["drivers"],
    operationId: "drivers.update",
    summary: "Change a driver",
    description:
      "Only the fields given change; null clears an optional one. A patch that changes nothing writes " +
      `nothing and answers with the driver. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.driversWrite)],
    request: { params: DriverId, body: { content: json(PatchBody), required: true } },
    responses: {
      200: { description: "The driver as it is now", content: json(Driver) },
      400: problemResponse("An invalid field (validation)"),
      403: problemResponse("payRates given without pay:write (insufficient_scope)"),
      404: missing,
      409: problemResponse(
        `The driver is seated in a truck and cannot be archived (driver-in-use), ${conflicts}`,
      ),
      ...keyResponses,
    },
  }),
  write,
);

const deleteRoute = classifyRoute(
  createRoute({
    method: "delete",
    path: "/v1/drivers/{id}",
    tags: ["drivers"],
    operationId: "drivers.delete",
    summary: "Delete a driver",
    description:
      "For a driver created by mistake: one with history (a truck seat, later a trip) is refused " +
      `(409 driver-in-use), and should be archived instead. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.driversDelete)],
    request: { params: DriverId },
    responses: {
      204: { description: "Deleted" },
      404: missing,
      409: problemResponse("The driver has history (driver-in-use), or idempotency-in-progress"),
      ...keyResponses,
    },
  }),
  remove,
);

const noSuchDriver = () => notFound("Driver not found");

type DriverBody = z.infer<typeof Driver>;

export function mountDriverRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const { limit, cursor, archived, q, terminalId } = c.req.valid("query");
    const rows = await listDrivers(deps.db, {
      limit,
      archived,
      q,
      terminalId,
      ...(cursor ? { after: decodeIdCursor(cursor).id } : {}),
    });
    const { items, nextCursor } = page(rows, limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((row) => presentDriver(p, row) as DriverBody), nextCursor }, 200);
  });

  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id && canReadDriver(p) ? await findDriver(deps.db, id) : undefined;
    if (!row) throw noSuchDriver();
    return c.json(presentDriver(p, row) as DriverBody, 200);
  });

  app.openapi(createDriverRoute, async (c) => {
    const p = caller(c);
    const input = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.driversWrite);
    const { status, body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      "/v1/drivers",
      async (tx, current) => {
        if (input.payRates) assertStillHolds(current, SCOPE.payWrite, c.get("scopePrefix"));
        const row = await createDriver(tx, current, input);
        return { status: 201, body: presentDriver(current, row) };
      },
      authority.config,
      authority.current,
    );
    return c.json(body as DriverBody, status as 201);
  });

  app.openapi(updateRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const patch = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.driversWrite);
    const { status, body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "PATCH",
      id === null ? c.req.path : `/v1/drivers/${id}`,
      async (tx, current) => {
        if (patch.payRates) assertStillHolds(current, SCOPE.payWrite, c.get("scopePrefix"));
        const row = id === null ? undefined : await updateDriver(tx, current, id, patch);
        if (!row) throw noSuchDriver();
        return { status: 200, body: presentDriver(current, row) };
      },
      authority.config,
      authority.current,
    );
    return c.json(body as DriverBody, status as 200);
  });

  app.openapi(deleteRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const authority = authorityFor(deps, c, p, SCOPE.driversDelete);
    await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "DELETE",
      id === null ? c.req.path : `/v1/drivers/${id}`,
      async (tx, current) => {
        if (id === null || !(await deleteDriver(tx, current, id))) throw noSuchDriver();
        return { status: 204, body: {} };
      },
      authority.config,
      authority.current,
    );
    return c.body(null, 204);
  });
}
