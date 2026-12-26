import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { assertStillHolds } from "../core/auth/authority.js";
import { type PrincipalEnv, requireScope } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { PAY_RATE_FIELDS } from "../db/schema/index.js";
import { authorityFor, caller, IDEMPOTENT, idField, idOf, keyResponses } from "../fleet/http.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { archivedFilter, multiLine, problemResponse, singleLine } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page } from "../http/pagination.js";
import { notFound } from "../http/problems.js";
import { MinimumPayEffective, TermsPut as MinimumPayPut } from "../minimumPay/routes.js";
import { PayRatesPatchSchema, PayRatesSchema } from "../pay/rates.js";
import { PerDiemEffective, TermsPut as PerDiemPut } from "../perDiem/routes.js";
import { classifyRoute } from "../policy/credentials.js";
import { presentPayPlan } from "../policy/payPlans.js";
import { PaySchedule } from "../settlements/routes.js";
import { moveToPlans } from "./move.js";
import { PAY_PARTS, payOfDrivers } from "./pay.js";
import { type PreviewInput, previewChange } from "./preview.js";
import { createPlan, findPlan, listPlans, updatePlan } from "./store.js";

// Pay plans over HTTP: list, read, create, change, try a change out, and move
// a company from paying by terminal. A plan's per diem and minimum pay terms
// have routes of their own (src/perDiem, src/minimumPay). There is no delete:
// a plan no longer used is archived.

const PayPlan = z
  .object({
    id: z.string(),
    name: z.string(),
    notes: z.string().nullable(),
    isDefault: z.boolean().openapi({
      description: "The company's plan: it pays every driver with none of their own or their fleet's",
    }),
    payRates: PayRatesSchema.optional().openapi({
      description: "A rate set for a driver, or for a trip, wins over the plan's. With pay:read only",
    }),
    paySchedule: PaySchedule.nullable().openapi({ description: "Null: the company's" }),
    hasPerDiem: z
      .boolean()
      .openapi({ description: "It has per diem terms (GET /v1/pay-plans/{id}/per-diem)" }),
    hasMinimumPay: z
      .boolean()
      .openapi({ description: "It has minimum pay terms (GET /v1/pay-plans/{id}/minimum-pay)" }),
    drivers: z.number().int().openapi({ description: "Active drivers it pays now, whoever chose it" }),
    fleets: z.number().int().openapi({ description: "Active fleets that name it" }),
    archived: z.boolean(),
    archivedAt: z.string().datetime().nullable(),
    createdBy: z.string().openapi({ description: "The principal that created it" }),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("PayPlan");

const name = singleLine(200).openapi({ description: "Unique among pay plans, ignoring case" });
const settings = {
  notes: multiLine(10_000).nullable().optional(),
  payRates: PayRatesPatchSchema.optional().openapi({ description: "Only the rates given change" }),
  paySchedule: PaySchedule.nullable().optional().openapi({
    description: "Null: the company's. Needs driver-settlements:write as well",
  }),
};
const CreateBody = z
  .object({
    name,
    ...settings,
    isDefault: z.boolean().optional().openapi({ description: "Makes it the company's plan" }),
    copyFrom: idField.optional().openapi({
      description:
        "A plan to start from: whatever is not given, per diem and minimum pay too, is as that plan has it",
    }),
  })
  .strict()
  .openapi("PayPlanCreate");
const PatchBody = z
  .object({
    name: name.optional(),
    ...settings,
    isDefault: z.boolean().optional().openapi({
      description: "true makes it the company's plan. false on the company's plan is 409 pay-plan-in-use",
    }),
    archived: z
      .boolean()
      .optional()
      .openapi({
        description:
          "true archives it, false restores it. The company's plan, and one that active drivers or fleets name, " +
          "cannot be archived (409 pay-plan-in-use).",
      }),
  })
  .strict()
  .openapi("PayPlanPatch");

const source = z.enum([DRIVER_KIND, "plan", "terminal"]).nullable();
const DriverPay = z
  .object({
    driverId: z.string(),
    payPlan: z
      .object({
        id: z.string(),
        name: z.string(),
        chosenBy: z.enum([DRIVER_KIND, "fleet", "company"]).openapi({
          description:
            "Whose choice it is: the driver's own, their fleet's, or the company's plan for the rest",
        }),
      })
      .nullable()
      .openapi({ description: "Null: the company has no pay plans, and pays by terminal" }),
    payRates: PayRatesSchema,
    rateSources: z.object(Object.fromEntries(PAY_RATE_FIELDS.map((f) => [f, source]))).openapi({
      description: "Where each rate comes from: the driver, the plan (or terminal), or null: not set",
    }),
    paySchedule: PaySchedule.nullable().openapi({ description: "Null: none is set, not even the company's" }),
    perDiem: PerDiemEffective.nullable().openapi({ description: "Null: not paid per diem" }),
    minimumPay: MinimumPayEffective.nullable().openapi({ description: "Null: no minimum" }),
  })
  .openapi("DriverPaySummary");

const payPlanId = idField.nullable();
const PreviewBody = z
  .union([
    z.object({ driverIds: z.array(idField).min(1).max(200), payPlanId }).strict(),
    z.object({ fleetId: idField, payPlanId }).strict(),
    z
      .object({
        planId: idField,
        payRates: settings.payRates,
        paySchedule: settings.paySchedule,
        isDefault: z.literal(true).optional(),
        perDiem: PerDiemPut.optional(),
        // Not .nullable(), which would make the named schema itself allow null.
        minimumPay: z
          .union([MinimumPayPut, z.null()])
          .optional()
          .openapi({ description: "Null: as if the plan had none of its own" }),
      })
      .strict(),
    z.object({ fromTerminals: z.literal(true) }).strict(),
  ])
  .openapi("PayPlanPreviewRequest", {
    description:
      "One of: putting drivers on a plan, putting a fleet on one, changing a plan's own terms, or moving the " +
      "company from terminals to plans",
  });
const Preview = z
  .object({
    drivers: z
      .array(
        z.object({
          driverId: z.string(),
          name: z.string(),
          changed: z.array(z.enum(PAY_PARTS)).openapi({
            description: "What would be different; empty: only the plan it comes from",
          }),
          before: DriverPay,
          after: DriverPay,
        }),
      )
      .openapi({ description: "Active drivers whose pay or plan would change" }),
    unchanged: z.number().int().openapi({ description: "How many active drivers would see no change" }),
  })
  .openapi("PayPlanPreview");
const Moved = z
  .object({
    moved: z.boolean().openapi({ description: "false: the company had pay plans already" }),
    plans: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        terminals: z.array(z.string()).openapi({ description: "The terminals whose pay it was" }),
      }),
    ),
    withoutTerminal: z.array(z.object({ id: z.string(), name: z.string() })).openapi({
      description: "Active drivers with no terminal: they had no rates but their own, and still don't",
    }),
  })
  .openapi("PayPlansMoved");

const ListQuery = listParamsSchema.extend({ archived: archivedFilter });
const Id = z.object({ id: z.string() });
const read = { kind: "scoped", scopes: [SCOPE.payRead] } as const;
const write = { kind: "scoped", scopes: [SCOPE.payWrite] } as const;
const missing = problemResponse("No such pay plan (not-found)");
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const tags = ["pay plans"];
const refused =
  "Another plan has the name (name-taken), it is in use (pay-plan-in-use), or idempotency-in-progress";
const scheduleScope = problemResponse("paySchedule without driver-settlements:write (insufficient_scope)");

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/pay-plans",
    tags,
    operationId: "payPlans.list",
    summary: "List pay plans, oldest first",
    description:
      "A pay plan is how a group of drivers is paid: rates, pay schedule, per diem and minimum pay. A driver is " +
      "paid by their own, else their fleet's, else the company's (isDefault). None: the company pays by terminal " +
      "still, until it makes its first plan.",
    middleware: [requireScope(SCOPE.payRead)],
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Pay plans",
        content: json(z.object({ items: z.array(PayPlan), nextCursor: z.string().nullable() })),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  }),
  read,
);

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/pay-plans/{id}",
    tags,
    operationId: "payPlans.get",
    summary: "Read one pay plan",
    middleware: [requireScope(SCOPE.payRead)],
    request: { params: Id },
    responses: { 200: { description: "The plan", content: json(PayPlan) }, 404: missing },
  }),
  read,
);

const createPlanRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/pay-plans",
    tags,
    operationId: "payPlans.create",
    summary: "Create a pay plan",
    description:
      "The company's first one also moves it from paying by terminal, as POST /v1/pay-plans/from-terminals does. " +
      IDEMPOTENT,
    middleware: [requireScope(SCOPE.payWrite)],
    request: { body: { content: json(CreateBody), required: true } },
    responses: {
      201: { description: "The new plan", content: json(PayPlan) },
      400: problemResponse("An invalid field (validation)"),
      403: scheduleScope,
      409: problemResponse(
        "Another plan has the name (name-taken), copyFrom is no plan (pay-plan-unavailable), or idempotency-in-progress",
      ),
      ...keyResponses,
    },
  }),
  write,
);

const updateRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/pay-plans/{id}",
    tags,
    operationId: "payPlans.update",
    summary: "Change a pay plan",
    description:
      "Only the fields given change; null clears an optional one. It applies to trips not yet sent and statements " +
      "not yet approved: a trip keeps the rates it was sent with. Try it first with POST /v1/pay-plans/preview. " +
      IDEMPOTENT,
    middleware: [requireScope(SCOPE.payWrite)],
    request: { params: Id, body: { content: json(PatchBody), required: true } },
    responses: {
      200: { description: "The plan as it is now", content: json(PayPlan) },
      400: problemResponse("An invalid field (validation)"),
      403: scheduleScope,
      404: missing,
      409: problemResponse(refused),
      ...keyResponses,
    },
  }),
  write,
);

const previewRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/pay-plans/preview",
    tags,
    operationId: "payPlans.preview",
    summary: "See whose pay a change would change, without making it",
    description:
      "Names every active driver it would touch, with their pay before and after. Nothing is kept. Needs pay:read as well.",
    middleware: [requireScope(SCOPE.payWrite)],
    request: { body: { content: json(PreviewBody), required: true } },
    responses: {
      200: { description: "What would change", content: json(Preview) },
      400: problemResponse("An invalid field, or a change that would be refused (validation)"),
      404: problemResponse("No such driver, fleet or pay plan (not-found)"),
      403: problemResponse("Without pay:read as well (insufficient_scope)"),
      409: problemResponse("The change would be refused, for the reason it gives"),
      413: keyResponses[413],
    },
  }),
  write,
);

const moveRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/pay-plans/from-terminals",
    tags,
    operationId: "payPlans.moveFromTerminals",
    summary: "Move the company from paying by terminal to pay plans",
    description:
      "Each different set of terminal pay settings becomes a plan, the main terminal's the company's, and every " +
      "driver is put on the one with the pay they have. No driver's pay changes: each one's is compared before " +
      "and after, and nothing is moved if any differs. It can't be taken back. Does nothing once there are plans. " +
      IDEMPOTENT,
    middleware: [requireScope(SCOPE.payWrite)],
    responses: {
      200: { description: "What was made", content: json(Moved) },
      409: problemResponse("A driver's pay would have changed (conflict), or idempotency-in-progress"),
      ...keyResponses,
    },
  }),
  write,
);

const payRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/drivers/{id}/pay",
    tags: ["drivers"],
    operationId: "drivers.pay",
    summary: "How a driver is paid now, and where each part comes from",
    description:
      "Their plan and who chose it, each rate with its source, and the schedule, per diem and minimum pay in " +
      "force. A trip already sent keeps the rates it was sent with, and may have rates of its own.",
    middleware: [requireScope(SCOPE.payRead)],
    request: { params: Id },
    responses: {
      200: { description: "Their pay", content: json(DriverPay) },
      404: problemResponse("No such driver (not-found)"),
    },
  }),
  read,
);

const noSuchPlan = () => notFound("Pay plan not found");
type PlanBody = z.infer<typeof PayPlan>;

export function mountPayPlanRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const { limit, cursor, archived } = c.req.valid("query");
    const rows = await listPlans(deps.db, {
      limit,
      archived,
      ...(cursor ? { after: decodeIdCursor(cursor).id } : {}),
    });
    const { items, nextCursor } = page(rows, limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((row) => presentPayPlan(p, row) as PlanBody), nextCursor }, 200);
  });

  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findPlan(deps.db, id) : undefined;
    if (!row) throw noSuchPlan();
    return c.json(presentPayPlan(p, row) as PlanBody, 200);
  });

  app.openapi(createPlanRoute, async (c) => {
    const p = caller(c);
    const { copyFrom, ...input } = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.payWrite);
    const { status, body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      "/v1/pay-plans",
      async (tx, current) => {
        if (input.paySchedule !== undefined)
          assertStillHolds(current, SCOPE.driverSettlementsWrite, c.get("scopePrefix"));
        await moveToPlans(tx, current);
        return {
          status: 201,
          body: presentPayPlan(current, await createPlan(tx, current, { ...input, copyOf: copyFrom })),
        };
      },
      authority.config,
      authority.current,
    );
    return c.json(body as PlanBody, status as 201);
  });

  app.openapi(moveRoute, async (c) => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, SCOPE.payWrite);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      "/v1/pay-plans/from-terminals",
      async (tx, current) => ({ status: 200, body: await moveToPlans(tx, current) }),
      authority.config,
      authority.current,
    );
    return c.json(body as z.infer<typeof Moved>, 200);
  });

  app.openapi(previewRoute, async (c) => {
    const p = caller(c);
    const body = c.req.valid("json");
    // Its answer is people's pay.
    assertStillHolds(p, SCOPE.payRead, c.get("scopePrefix"));
    const input: PreviewInput =
      "driverIds" in body
        ? { kind: "drivers", driverIds: body.driverIds, payPlanId: body.payPlanId }
        : "fleetId" in body
          ? { kind: "fleet", fleetId: body.fleetId, payPlanId: body.payPlanId }
          : "planId" in body
            ? {
                kind: "plan",
                planId: body.planId,
                patch: { payRates: body.payRates, paySchedule: body.paySchedule, isDefault: body.isDefault },
                perDiem: body.perDiem,
                minimumPay: body.minimumPay,
              }
            : { kind: "move" };
    const found = await previewChange(deps.db, authorityFor(deps, c, p, SCOPE.payWrite).current, input);
    if (!found) throw notFound("No such driver, fleet or pay plan");
    return c.json(found as z.infer<typeof Preview>, 200);
  });

  app.openapi(updateRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const patch = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.payWrite);
    const { status, body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "PATCH",
      id === null ? c.req.path : `/v1/pay-plans/${id}`,
      async (tx, current) => {
        if (patch.paySchedule !== undefined)
          assertStillHolds(current, SCOPE.driverSettlementsWrite, c.get("scopePrefix"));
        const row = id === null ? undefined : await updatePlan(tx, current, id, patch);
        if (!row) throw noSuchPlan();
        return { status: 200, body: presentPayPlan(current, row) };
      },
      authority.config,
      authority.current,
    );
    return c.json(body as PlanBody, status as 200);
  });

  app.openapi(payRoute, async (c) => {
    caller(c);
    const id = idOf(c.req.valid("param").id);
    const pay = id ? (await payOfDrivers(deps.db, [id])).get(id) : undefined;
    if (!pay) throw notFound("Driver not found");
    const { name: _name, archived: _archived, ...shown } = pay;
    return c.json(shown as z.infer<typeof DriverPay>, 200);
  });
}
