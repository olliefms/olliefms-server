import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { type PrincipalEnv, requireScope } from "../core/auth/principal.js";
import { inReach, reachFilter } from "../core/auth/reach.js";
import { covers, SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { CHECK_CALL_STATUSES, DELAY_REASONS, TEMPERATURE_UNITS } from "../db/schema/index.js";
import {
  authorityFor,
  caller,
  IDEMPOTENT,
  idField,
  idOf,
  keyResponses,
  optionalLine,
} from "../fleet/http.js";
import { Hours, hoursFields, toInput } from "../hos/fields.js";
import { ownDriverIds } from "../hos/store.js";
import { multiLine, problemResponse } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page } from "../http/pagination.js";
import { insufficientScope, notFound } from "../http/problems.js";
import { APPOINTMENT_FORMAT } from "../loads/time.js";
import {
  canReadCheckCall,
  checkCallReadReach,
  checkCallWriteReach,
  presentCheckCall,
} from "../policy/checkCalls.js";
import { classifyRoute } from "../policy/credentials.js";
import { ownersOfTrip } from "../policy/trips.js";
import { findCheckCall, listCheckCalls, recordCheckCall } from "./store.js";

// Check calls over HTTP: record one on a trip, list them, read one. They are
// a log: there is no change or delete.

const Temperature = z
  .object({
    unit: z.enum(TEMPERATURE_UNITS),
    setpoint: z.number().min(-100).max(200).nullable(),
    return: z.number().min(-100).max(200).nullable(),
  })
  .openapi("CheckCallTemperature");

const CheckCall = z
  .object({
    id: z.string(),
    tripId: z.string(),
    tripStopId: z.string().nullable().openapi({
      description: "The stop the ETA is for: the trip's next stop when the call was made, unless named",
    }),
    driverId: z.string().nullable().openapi({ description: "One of the trip's drivers" }),
    recordedAt: z.string().datetime().openapi({ description: "When the report was true" }),
    status: z.enum(CHECK_CALL_STATUSES),
    delayReason: z.enum(DELAY_REASONS).nullable(),
    lat: z.number().nullable(),
    lng: z.number().nullable(),
    location: z.string().nullable().openapi({ description: "Where, in words" }),
    notes: z.string().nullable(),
    eta: z
      .string()
      .datetime()
      .nullable()
      .openapi({ description: "The ETA reported, also written to the stop" }),
    temperature: Temperature.nullable().openapi({
      description: "A reefer's set-point and return temperature",
    }),
    hours: Hours.nullable().optional().openapi({
      description: "The driver's hours of service told with it; left out for a caller who may not read them",
    }),
    createdBy: z.string().openapi({ description: "The principal that recorded it" }),
    onBehalfOf: z
      .array(z.string())
      .nullable()
      .openapi({ description: "A truck device's call: the drivers seated at recordedAt" }),
    createdAt: z.string().datetime(),
  })
  .openapi("CheckCall");

const { asOf: _asOf, ...toldFields } = hoursFields;
const CreateBody = z
  .object({
    status: z.enum(CHECK_CALL_STATUSES).openapi({
      description:
        "en_route: driving to the next stop. at_stop: at a stop. delayed: behind schedule (give delayReason). " +
        "issue: something needs the office.",
    }),
    delayReason: z
      .enum(DELAY_REASONS)
      .nullable()
      .optional()
      .openapi({ description: "Only with status delayed" }),
    recordedAt: z.string().datetime({ offset: true }).optional().openapi({
      description: "When the report was true; now when left out. Not more than 15 minutes ahead",
    }),
    driverId: idField.nullable().optional().openapi({
      description: "One of the trip's drivers. A driver's own call is theirs when left out",
    }),
    tripStopId: idField.nullable().optional().openapi({
      description: "The stop it is about; the first stop not yet departed or skipped when left out",
    }),
    lat: z.number().min(-90).max(90).nullable().optional(),
    lng: z.number().min(-180).max(180).nullable().optional(),
    location: optionalLine(200).optional(),
    notes: multiLine(4_000).nullable().optional(),
    eta: z
      .string()
      .nullable()
      .optional()
      .openapi({
        description: `The ETA at the stop, also written to it: local time in the stop's zone, or with an offset (${APPOINTMENT_FORMAT})`,
      }),
    temperature: Temperature.nullable().optional(),
    hours: z
      .object(toldFields)
      .strict()
      .nullable()
      .optional()
      .openapi({
        description:
          "The hours of service the driver has left at recordedAt, kept as POST /v1/hos/hours keeps them and " +
          "used by plans from then on. Needs hos:write, or hos:write:self for the caller's own. They are the " +
          "driver's named, else the caller's, else the trip's only driver's; the call is then theirs too",
      }),
  })
  .strict()
  .refine((b) => (b.lat == null) === (b.lng == null), { message: "lat and lng go together", path: ["lat"] })
  .refine((b) => b.delayReason == null || b.status === "delayed", {
    message: "delayReason is for status delayed",
    path: ["delayReason"],
  })
  .refine((b) => !b.temperature || b.temperature.setpoint !== null || b.temperature.return !== null, {
    message: "a temperature needs a setpoint or a return reading",
    path: ["temperature"],
  })
  .openapi("CheckCallCreate");

const ListQuery = listParamsSchema.extend({
  tripId: idField.optional(),
  since: z
    .string()
    .datetime({ offset: true })
    .optional()
    .openapi({ description: "Only those written after this, for polling" }),
});

const scoped = (...scopes: Scope[]) => ({ kind: "scoped", scopes }) as const;
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

const recordRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/trips/{id}/check-calls",
    tags: ["check calls"],
    operationId: "checkCalls.create",
    summary: "Record a check call on a trip",
    description:
      "On a dispatched or moving trip. check-calls:write:self records on the caller's own trips only. An eta is " +
      `written to the stop as well (the trip's own event says so). Check calls are never changed or deleted. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.checkCallsWrite, SCOPE.checkCallsWriteSelf)],
    request: { params: z.object({ id: z.string() }), body: { content: json(CreateBody), required: true } },
    responses: {
      201: { description: "The check call", content: json(CheckCall) },
      400: problemResponse("An invalid field, time, driver or stop (validation)"),
      403: problemResponse("hours without a scope to enter them (insufficient_scope)"),
      404: problemResponse("No such trip, or not the caller's (not-found)"),
      409: problemResponse(
        "A trip not dispatched or moving (trip-state), hours of a driver the caller does not enter them for " +
          "(driver-unavailable), or idempotency-in-progress",
      ),
      429: problemResponse(
        "The caller made 10 check calls on this trip in the last 10 minutes, or too many writes (too-many-requests); wait Retry-After seconds",
      ),
      ...keyResponses,
    },
  }),
  scoped(SCOPE.checkCallsWrite, SCOPE.checkCallsWriteSelf),
);

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/check-calls",
    tags: ["check calls"],
    operationId: "checkCalls.list",
    summary: "List check calls, oldest first",
    description: "With check-calls:read:self, only those of the caller's own trips.",
    middleware: [requireScope(SCOPE.checkCallsRead, SCOPE.checkCallsReadSelf)],
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Check calls",
        content: json(z.object({ items: z.array(CheckCall), nextCursor: z.string().nullable() })),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  }),
  scoped(SCOPE.checkCallsRead, SCOPE.checkCallsReadSelf),
);

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/check-calls/{id}",
    tags: ["check calls"],
    operationId: "checkCalls.get",
    summary: "Read one check call",
    middleware: [requireScope(SCOPE.checkCallsRead, SCOPE.checkCallsReadSelf)],
    request: { params: z.object({ id: z.string() }) },
    responses: {
      200: { description: "The check call", content: json(CheckCall) },
      404: problemResponse("No such check call (not-found)"),
    },
  }),
  scoped(SCOPE.checkCallsRead, SCOPE.checkCallsReadSelf),
);

type CheckCallBody = z.infer<typeof CheckCall>;

export function mountCheckCallRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(recordRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    if (input.hours && !covers(p.scopes, SCOPE.hosWriteSelf)) {
      throw insufficientScope(SCOPE.hosWrite, c.get("scopePrefix"), [SCOPE.hosWriteSelf]);
    }
    const authority = authorityFor(deps, c, p, SCOPE.checkCallsWriteSelf);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      id === null ? c.req.path : `/v1/trips/${id}/check-calls`,
      async (tx, current) => {
        const reach = checkCallWriteReach(current);
        const row =
          id === null
            ? undefined
            : await recordCheckCall(
                tx,
                current,
                id,
                {
                  ...input,
                  recordedAt: input.recordedAt ? new Date(input.recordedAt) : undefined,
                  hours: input.hours ? toInput(input.hours) : null,
                },
                (t) => inReach(reach, ownersOfTrip(t)),
              );
        if (!row) throw notFound("Trip not found");
        const record = await findCheckCall(tx, row.id);
        if (!record) throw new Error("check call vanished");
        return { status: 201, body: presentCheckCall(current, record, [], true) };
      },
      authority.config,
      authority.current,
    );
    return c.json(body as CheckCallBody, 201);
  });

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const { limit, cursor, tripId, since } = c.req.valid("query");
    const owner = reachFilter<{ driverId: string } | { truckId: string } | "none" | undefined>(
      checkCallReadReach(p),
      {
        all: () => undefined,
        nothing: () => "none",
        driver: (driverId) => ({ driverId }),
        truck: (truckId) => ({ truckId }),
      },
    );
    const rows = await listCheckCalls(deps.db, {
      limit,
      tripId,
      since: since ? new Date(since) : undefined,
      owner,
      ...(cursor ? { after: decodeIdCursor(cursor).id } : {}),
    });
    const { items, nextCursor } = page(rows, limit, (row) => ({ id: row.id }));
    const own = await ownDriverIds(deps.db, p);
    return c.json(
      { items: items.map((row) => presentCheckCall(p, row, own) as CheckCallBody), nextCursor },
      200,
    );
  });

  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findCheckCall(deps.db, id) : undefined;
    if (!row || !canReadCheckCall(p, row)) throw notFound("Check call not found");
    return c.json(presentCheckCall(p, row, await ownDriverIds(deps.db, p)) as CheckCallBody, 200);
  });
}
