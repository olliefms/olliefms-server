import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { assertStillHolds } from "../core/auth/authority.js";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { DRIVER_CLASSIFICATIONS } from "../db/schema/index.js";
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
import { listParamsSchema, page } from "../http/pagination.js";
import { notFound } from "../http/problems.js";
import { placeOf, sortedPageSchema, sortParam } from "../http/sorting.js";
import { PayRatesPatchSchema, PayRatesSchema } from "../pay/rates.js";
import { fleetChangesPlan } from "../payPlans/store.js";
import { classifyRoute } from "../policy/credentials.js";
import { canReadDriver, presentDriver, presentOwnDriver } from "../policy/drivers.js";
import {
  CDL_CLASSES,
  CDL_ENDORSEMENTS,
  DRIVER_EDITABLE_FIELDS,
  type DriverEditableField,
} from "./editable.js";
import {
  createDriver,
  type DriverWithSeat,
  deleteDriver,
  driverProfileIdFor,
  findDriver,
  listDrivers,
  updateDriver,
} from "./store.js";

// Drivers over HTTP: list, read, create, update and delete. A driver no
// longer driving is archived; delete is for one created by mistake, before
// any history. Who sits in which truck is the truck's roster
// (PUT /v1/trucks/{id}/roster, src/assets/routes.ts).

const CLASSIFICATION =
  "company: the fleet's employee. owner_operator: drives their own truck under the fleet's authority. " +
  "lease_purchase: drives a truck they are buying from the fleet.";
const TERMINATED =
  "The last day of employment, YYYY-MM-DD, kept apart from archiving (driver files are kept three years after " +
  "it). On and after it the driver cannot be seated in a truck.";

const EmergencyContactSchema = z
  .object({ name: z.string(), phone: z.string(), relationship: z.string().nullable() })
  .openapi("EmergencyContact");
const MailingAddressSchema = z
  .object({
    line1: z.string(),
    line2: z.string().nullable(),
    city: z.string(),
    state: z.string(),
    postalCode: z.string(),
    country: z.string().openapi({ description: "ISO 3166-1 alpha-2" }),
  })
  .openapi("MailingAddress");
const EmergencyContactIn = z
  .object({
    name: singleLine(200),
    phone: singleLine(40),
    relationship: optionalLine(60).optional(),
  })
  .strict();
const MailingAddressIn = z
  .object({
    line1: singleLine(200),
    line2: optionalLine(200).optional(),
    city: singleLine(100),
    state: singleLine(60),
    postalCode: singleLine(20),
    country: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .optional()
      .openapi({ description: "ISO 3166-1 alpha-2; US when left out" }),
  })
  .strict();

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
    fleetId: z
      .string()
      .nullable()
      .openapi({ description: "The fleet the driver runs with (GET /v1/fleets)" }),
    truckId: z.string().nullable().openapi({ description: "The truck the driver is seated in now" }),
    phone: z.string().nullable().openapi({ description: "Driver-editable (PATCH /v1/me/driver)." }),
    email: z.string().nullable().openapi({ description: "Driver-editable (PATCH /v1/me/driver)." }),
    licenseNumber: z.string().nullable().optional().openapi({
      description: "Shown with compliance:read only, and to the driver on their own profile",
    }),
    licenseState: z.string().nullable(),
    licenseExpiresOn: z.string().nullable().openapi({ description: "YYYY-MM-DD" }),
    cdlClass: z.enum(CDL_CLASSES).nullable().openapi({ description: "Commercial licence class" }),
    cdlEndorsements: z.array(z.enum(CDL_ENDORSEMENTS)).openapi({
      description:
        "CDL endorsements, each once, in the order H N P S T X: H hazardous materials, N tank, P passenger, " +
        "S school bus, T doubles and triples, X tank with hazardous materials",
    }),
    medicalCardExpiresOn: z
      .string()
      .nullable()
      .openapi({ description: "DOT medical card expiry, YYYY-MM-DD" }),
    classification: z.enum(DRIVER_CLASSIFICATIONS).openapi({ description: CLASSIFICATION }),
    hiredOn: z.string().nullable().openapi({ description: "YYYY-MM-DD" }),
    terminatedOn: z.string().nullable().openapi({ description: TERMINATED }),
    dateOfBirth: z.string().nullable().optional().openapi({
      description: "YYYY-MM-DD. Shown with compliance:read only, and to the driver on their own profile",
    }),
    notes: z.string().nullable(),
    hasPet: z
      .boolean()
      .nullable()
      .openapi({ description: "Has a pet in the truck. Null: not declared yet. Driver-editable." }),
    smokes: z
      .boolean()
      .nullable()
      .openapi({ description: "Smokes or vapes. Null: not declared yet. Driver-editable." }),
    emergencyContact: EmergencyContactSchema.nullable().openapi({
      description: "Whom to call in an emergency. Driver-editable.",
    }),
    mailingAddress: MailingAddressSchema.nullable().openapi({
      description: "Where to send the driver's mail. Driver-editable.",
    }),
    declaredAt: z.string().datetime().nullable().openapi({
      description: "When hasPet or smokes last changed, by the driver or the fleet",
    }),
    payPlanId: z.string().nullable().optional().openapi({
      description:
        "The pay plan chosen for this driver; null: their fleet's, else the company's (GET /v1/drivers/{id}/pay says which). With pay:read only.",
    }),
    payRates: PayRatesSchema.optional().openapi({
      description:
        "The driver's own pay rates; null for one means the home terminal's. Shown with pay:read only.",
    }),
    settlesThroughDriverId: z.string().nullable().optional().openapi({
      description:
        "A hired driver paid through an owner-operator: their pay goes on that driver's settlement statement. Shown with pay:read only.",
    }),
    archived: z.boolean(),
    archivedAt: z.string().datetime().nullable(),
    createdBy: z.string().openapi({ description: "The principal that created it" }),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("Driver");

const fieldsIn = {
  emergencyContact: EmergencyContactIn.nullable().openapi({
    description: "Replaces the whole contact; null clears it",
  }),
  mailingAddress: MailingAddressIn.nullable().openapi({
    description: "Replaces the whole address; null clears it",
  }),
  principalId: idField.nullable().openapi({
    description:
      "A user's principal id (409 principal-unavailable for a missing one, a device or service account, or one " +
      "linked to another driver)",
  }),
  terminalId: idField.nullable().openapi({
    description: "An active terminal's id (409 terminal-unavailable otherwise)",
  }),
  fleetId: idField.nullable().openapi({
    description: "An active fleet's id (409 fleet-unavailable otherwise); null: none",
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
  cdlClass: z.enum(CDL_CLASSES).nullable(),
  cdlEndorsements: z
    .array(z.enum(CDL_ENDORSEMENTS))
    .max(CDL_ENDORSEMENTS.length)
    .transform((given) => CDL_ENDORSEMENTS.filter((e) => given.includes(e)))
    .openapi({ description: "The whole list; stored each once, in the order H N P S T X" }),
  medicalCardExpiresOn: z.string().date().nullable(),
  classification: z.enum(DRIVER_CLASSIFICATIONS).openapi({ description: CLASSIFICATION }),
  hiredOn: z.string().date().nullable(),
  terminatedOn: z
    .string()
    .date()
    .nullable()
    .openapi({
      description:
        `${TERMINATED} Not before hiredOn (400). A date that has come cannot be set on a seated driver ` +
        "(409 driver-in-use).",
    }),
  dateOfBirth: z.string().date().nullable(),
  notes: multiLine(10_000).nullable(),
  hasPet: z.boolean().nullable().openapi({ description: "Has a pet in the truck; null: not declared" }),
  smokes: z.boolean().nullable().openapi({ description: "Smokes or vapes; null: not declared" }),
  payRates: PayRatesPatchSchema.optional().openapi({
    description: "Needs pay:write as well (403 insufficient_scope otherwise). Only the rates given change.",
  }),
  payPlanId: idField.nullable().optional().openapi({
    description:
      "The pay plan they are on, in place of their fleet's or the company's (null). Needs pay:write as well. One archived or missing is 409 pay-plan-unavailable",
  }),
  settlesThroughDriverId: idField.nullable().optional().openapi({
    description:
      "The owner-operator whose statement this driver's pay goes on (they hired them). Needs pay:write as well. Neither may already settle through another, and it is fixed while a draft statement of either is open (409 settlement-state).",
  }),
};

const CreateBody = z
  .object({
    name: singleLine(200),
    principalId: fieldsIn.principalId.optional(),
    terminalId: fieldsIn.terminalId.optional(),
    fleetId: fieldsIn.fleetId.optional(),
    phone: fieldsIn.phone.optional(),
    email: fieldsIn.email.optional(),
    licenseNumber: fieldsIn.licenseNumber.optional(),
    licenseState: fieldsIn.licenseState.optional(),
    licenseExpiresOn: fieldsIn.licenseExpiresOn.optional(),
    cdlClass: fieldsIn.cdlClass.optional(),
    cdlEndorsements: fieldsIn.cdlEndorsements.optional(),
    medicalCardExpiresOn: fieldsIn.medicalCardExpiresOn.optional(),
    classification: fieldsIn.classification.optional(),
    hiredOn: fieldsIn.hiredOn.optional(),
    terminatedOn: fieldsIn.terminatedOn.optional(),
    dateOfBirth: fieldsIn.dateOfBirth.optional(),
    notes: fieldsIn.notes.optional(),
    hasPet: fieldsIn.hasPet.optional(),
    smokes: fieldsIn.smokes.optional(),
    emergencyContact: fieldsIn.emergencyContact.optional(),
    mailingAddress: fieldsIn.mailingAddress.optional(),
    payRates: fieldsIn.payRates,
    payPlanId: fieldsIn.payPlanId,
    settlesThroughDriverId: fieldsIn.settlesThroughDriverId,
  })
  .strict()
  .openapi("DriverCreate");

const PatchBody = z
  .object({
    name: singleLine(200).optional(),
    principalId: fieldsIn.principalId.optional(),
    terminalId: fieldsIn.terminalId.optional(),
    fleetId: fieldsIn.fleetId.optional(),
    phone: fieldsIn.phone.optional(),
    email: fieldsIn.email.optional(),
    licenseNumber: fieldsIn.licenseNumber.optional(),
    licenseState: fieldsIn.licenseState.optional(),
    licenseExpiresOn: fieldsIn.licenseExpiresOn.optional(),
    cdlClass: fieldsIn.cdlClass.optional(),
    cdlEndorsements: fieldsIn.cdlEndorsements.optional(),
    medicalCardExpiresOn: fieldsIn.medicalCardExpiresOn.optional(),
    classification: fieldsIn.classification.optional(),
    hiredOn: fieldsIn.hiredOn.optional(),
    terminatedOn: fieldsIn.terminatedOn.optional(),
    dateOfBirth: fieldsIn.dateOfBirth.optional(),
    notes: fieldsIn.notes.optional(),
    hasPet: fieldsIn.hasPet.optional(),
    smokes: fieldsIn.smokes.optional(),
    emergencyContact: fieldsIn.emergencyContact.optional(),
    mailingAddress: fieldsIn.mailingAddress.optional(),
    payRates: fieldsIn.payRates,
    payPlanId: fieldsIn.payPlanId,
    settlesThroughDriverId: fieldsIn.settlesThroughDriverId,
    archived: z
      .boolean()
      .optional()
      .openapi({
        description:
          "true archives the driver, false restores them. A driver seated in a truck cannot be archived " +
          "(409 driver-in-use). An archived driver's principal reaches nothing under :self scopes, but its " +
          "account stays able to sign in: disable the account as well (POST /v1/principals/{id}/disable, or " +
          "olliefms user disable) when the person leaves.",
      }),
  })
  .strict()
  .openapi("DriverPatch");

const ListQuery = listParamsSchema.extend({
  sort: sortParam(["name", "licenseExpiresOn", "medicalCardExpiresOn"]),
  archived: archivedFilter,
  q: singleLine(200).optional().openapi({ description: "Text found anywhere in the name, ignoring case" }),
  terminalId: idField.optional().openapi({ description: "Only drivers based at this terminal" }),
  fleetId: idField.optional().openapi({ description: "Only drivers in this fleet" }),
  payPlanId: idField.optional().openapi({
    description: "Only drivers paid by this plan, whoever chose it. Needs pay:read as well",
  }),
  classification: z
    .enum(DRIVER_CLASSIFICATIONS)
    .optional()
    .openapi({ description: "Only drivers of this kind" }),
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
        content: json(sortedPageSchema(Driver)),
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
  "The terminal or fleet is missing or archived (terminal-unavailable, fleet-unavailable), so is the pay plan (pay-plan-unavailable), the principal cannot be linked " +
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
      403: problemResponse(
        "payRates, payPlanId or settlesThroughDriverId given without pay:write (insufficient_scope)",
      ),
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
      403: problemResponse(
        "payRates, payPlanId or settlesThroughDriverId given, or a fleet with another pay plan, without pay:write (insufficient_scope)",
      ),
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

// Exactly the driver-editable fields (src/drivers/editable.ts).
const OwnPatch = z
  .object({
    phone: fieldsIn.phone.optional(),
    email: fieldsIn.email.optional(),
    hasPet: fieldsIn.hasPet.optional(),
    smokes: fieldsIn.smokes.optional(),
    emergencyContact: fieldsIn.emergencyContact.optional(),
    mailingAddress: fieldsIn.mailingAddress.optional(),
  } satisfies Record<DriverEditableField, z.ZodTypeAny>)
  .strict()
  .openapi("DriverOwnPatch");

const OwnDriver = Driver.extend({
  editableFields: z.array(z.enum(DRIVER_EDITABLE_FIELDS)).openapi({
    description: "The fields the driver may change here; every other field is the fleet's",
  }),
}).openapi("OwnDriver");

const noOwnProfile = problemResponse("No driver profile is linked to the caller (not-found)");

const getOwnRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/me/driver",
    tags: ["drivers"],
    operationId: "drivers.getOwn",
    summary: "Read the caller's own driver profile",
    description: "The driver profile linked to the caller's principal. Pay rates still need pay:read.",
    middleware: [requireScope(SCOPE.meRead)],
    responses: {
      200: { description: "The caller's driver profile", content: json(OwnDriver) },
      404: noOwnProfile,
    },
  }),
  { kind: "scoped", scopes: [SCOPE.meRead] },
);

const declareRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/me/driver",
    tags: ["drivers"],
    operationId: "drivers.declare",
    summary: "Change the caller's own driver profile",
    description:
      "A driver changes the fields of their own profile that are theirs to change: phone, email, and whether " +
      "they have a pet in the truck and whether they smoke or vape. Any other field is refused (400). Only the " +
      `fields given change; null clears one. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.meWrite)],
    request: { body: { content: json(OwnPatch), required: true } },
    responses: {
      200: { description: "The caller's driver profile as it is now", content: json(OwnDriver) },
      400: problemResponse("An invalid field (validation)"),
      404: noOwnProfile,
      409: problemResponse("idempotency-in-progress"),
      ...keyResponses,
    },
  }),
  { kind: "scoped", scopes: [SCOPE.meWrite] },
);

const noSuchDriver = () => notFound("Driver not found");

type DriverBody = z.infer<typeof Driver>;
type OwnDriverBody = z.infer<typeof OwnDriver>;
const own = (p: SignedIn, row: DriverWithSeat): OwnDriverBody => ({
  ...(presentOwnDriver(p, row) as DriverBody),
  editableFields: [...DRIVER_EDITABLE_FIELDS],
});

// The driver profile linked to the caller, if any: a device has none.
const ownProfileId = (p: SignedIn) => (p.kind === "token" ? (p.driverProfileId ?? null) : null);
const noOwnDriver = () => notFound("No driver profile is linked to you");

export function mountDriverRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(getOwnRoute, async (c) => {
    const p = caller(c);
    const id = ownProfileId(p);
    const row = id ? await findDriver(deps.db, id) : undefined;
    if (!row) throw noOwnDriver();
    return c.json(own(p, row), 200);
  });

  app.openapi(declareRoute, async (c) => {
    const p = caller(c);
    const patch = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.meWrite);
    const { status, body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "PATCH",
      "/v1/me/driver",
      async (tx, current) => {
        // The link as it is now, not as the request began.
        const id = await driverProfileIdFor(tx, current.principalId);
        const row = id && current.kind === "token" ? await updateDriver(tx, current, id, patch) : undefined;
        if (!row) throw noOwnDriver();
        return { status: 200, body: own(current, row) };
      },
      authority.config,
      authority.current,
    );
    return c.json(body as OwnDriverBody, status as 200);
  });

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const {
      limit,
      offset,
      total,
      cursor,
      sort,
      archived,
      q,
      terminalId,
      fleetId,
      payPlanId,
      classification,
    } = c.req.valid("query");
    if (payPlanId) assertStillHolds(p, SCOPE.payRead, c.get("scopePrefix"));
    const rows = await listDrivers(deps.db, {
      limit,
      offset,
      total,
      archived,
      q,
      terminalId,
      fleetId,
      payPlanId,
      classification,
      ...placeOf({ cursor, sort }),
    });
    const { items, ...more } = page(rows, limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((row) => presentDriver(p, row) as DriverBody), ...more }, 200);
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
        if (input.payRates || input.payPlanId !== undefined || input.settlesThroughDriverId !== undefined)
          assertStillHolds(current, SCOPE.payWrite, c.get("scopePrefix"));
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
        if (
          patch.payRates ||
          patch.payPlanId !== undefined ||
          patch.settlesThroughDriverId !== undefined ||
          (id !== null && patch.fleetId !== undefined && (await fleetChangesPlan(tx, [id], patch.fleetId)))
        )
          assertStillHolds(current, SCOPE.payWrite, c.get("scopePrefix"));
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
