import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { ALL_FINDINGS, DRIVER_MEASURES, SAFETY_KINDS } from "../db/schema/index.js";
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
import { decodeIdCursor, listParamsSchema, page } from "../http/pagination.js";
import { notFound } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { measureViewOf, safetyRecordViewOf } from "../policy/safety.js";
import {
  createSafetyRecord,
  findSafetyRecord,
  listMeasures,
  listSafetyRecords,
  putMeasures,
  updateSafetyRecord,
  voidSafetyRecord,
} from "./store.js";

// The driver safety record and the monthly driver measures over HTTP.

const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const ok = <T extends z.ZodTypeAny>(description: string, schema: T) => ({
  description,
  content: json(schema),
});
const body = <T extends z.ZodTypeAny>(schema: T) => ({ body: { content: json(schema), required: true } });
const scoped = (scope: Scope) => ({ kind: "scoped", scopes: [scope] }) as const;
const READ = SCOPE.complianceRead;
const WRITE = SCOPE.complianceWrite;
const Id = z.object({ id: z.string() });
const day = z.string().date();
const invalid = { 400: problemResponse("An invalid field (validation)") };
const missing = { 404: problemResponse("No such record (not-found)") };

const fields = {
  occurredOn: day,
  finding: z
    .enum(ALL_FINDINGS)
    .nullable()
    .optional()
    .openapi({
      description:
        "What the company found: preventable or not_preventable for an accident, violations or clean for a roadside " +
        "inspection, upheld or dismissed for a violation or complaint. null: not decided yet",
    }),
  level: z.number().int().min(1).max(8).nullable().optional().openapi({
    description: "A roadside inspection's level",
  }),
  description: multiLine(5000).nullable().optional(),
  reference: optionalLine(100).optional().openapi({ description: "The report's or citation's number" }),
  tripId: idField.nullable().optional(),
  truckId: idField.nullable().optional(),
  documentId: idField.nullable().optional(),
};
const Create = z
  .object({ driverId: idField, kind: z.enum(SAFETY_KINDS), ...fields })
  .strict()
  .openapi("SafetyRecordCreate");
const Patch = z
  .object({ ...fields, occurredOn: day.optional() })
  .strict()
  .openapi("SafetyRecordUpdate");
const Record_ = z
  .object({
    id: z.string(),
    driverId: z.string(),
    kind: z.enum(SAFETY_KINDS),
    occurredOn: z.string(),
    finding: z.enum(ALL_FINDINGS).nullable(),
    level: z.number().int().nullable(),
    description: z.string().nullable(),
    reference: z.string().nullable(),
    tripId: z.string().nullable(),
    truckId: z.string().nullable(),
    documentId: z.string().nullable(),
    voided: z.object({ reason: z.string(), at: z.string().datetime(), by: z.string() }).nullable(),
    createdBy: z.string(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("SafetyRecord");

const month = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "must be a month such as 2026-12")
  .openapi({ example: "2026-12" });
const Measures = z
  .object({
    month: z.string(),
    items: z.array(
      z.object({
        driverId: z.string(),
        measure: z.enum(DRIVER_MEASURES),
        value: z.number(),
        updatedBy: z.string(),
        updatedAt: z.string().datetime(),
      }),
    ),
  })
  .openapi("DriverMeasures");
const MeasuresPut = z
  .object({
    month,
    items: z
      .array(
        z
          .object({
            driverId: idField,
            measure: z.enum(DRIVER_MEASURES).openapi({
              description:
                "fuel_mpg: miles per gallon. idle_percent: 0 to 100. speeding_events, hard_braking_events: how many. " +
                "safety_score: 0 to 100, higher is better",
            }),
            value: z
              .number()
              .min(0)
              .max(1_000_000)
              .refine((n) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6, "at most two decimal places")
              .nullable()
              .openapi({ description: "null: takes the value away" }),
          })
          .strict(),
      )
      .min(1)
      .max(1000),
  })
  .strict()
  .openapi("DriverMeasuresPut");

const route = {
  list: classifyRoute(
    createRoute({
      tags: ["safety"],
      middleware: [requireScope(READ)],
      method: "get",
      path: "/v1/safety-records",
      operationId: "safetyRecords.list",
      summary: "List the driver safety record",
      description: "Accidents, roadside inspections, violations and complaints, the last recorded first.",
      request: {
        query: listParamsSchema.extend({
          driverId: idField.optional(),
          kind: z.enum(SAFETY_KINDS).optional(),
          from: day.optional(),
          to: day.optional(),
          undecided: z
            .enum(["true", "false"])
            .transform((v) => v === "true")
            .optional()
            .openapi({ description: "true: only those with no finding yet" }),
        }),
      },
      responses: {
        200: ok("The records", z.object({ items: z.array(Record_), nextCursor: z.string().nullable() })),
        400: problemResponse("A bad query (validation) or cursor (invalid-cursor)"),
      },
    }),
    scoped(READ),
  ),
  create: classifyRoute(
    createRoute({
      tags: ["safety"],
      middleware: [requireScope(WRITE)],
      method: "post",
      path: "/v1/safety-records",
      operationId: "safetyRecords.create",
      summary: "Add to the driver safety record",
      description: IDEMPOTENT,
      request: body(Create),
      responses: {
        201: ok("The record", Record_),
        ...invalid,
        ...keyResponses,
        409: problemResponse("idempotency-in-progress"),
      },
    }),
    scoped(WRITE),
  ),
  get: classifyRoute(
    createRoute({
      tags: ["safety"],
      middleware: [requireScope(READ)],
      method: "get",
      path: "/v1/safety-records/{id}",
      operationId: "safetyRecords.get",
      summary: "Read a safety record",
      request: { params: Id },
      responses: { 200: ok("The record", Record_), ...missing },
    }),
    scoped(READ),
  ),
  update: classifyRoute(
    createRoute({
      tags: ["safety"],
      middleware: [requireScope(WRITE)],
      method: "patch",
      path: "/v1/safety-records/{id}",
      operationId: "safetyRecords.update",
      summary: "Change a safety record, or say what was found",
      description: IDEMPOTENT,
      request: { params: Id, ...body(Patch) },
      responses: {
        200: ok("The record", Record_),
        ...invalid,
        ...keyResponses,
        ...missing,
        409: problemResponse("safety-record-void, or idempotency-in-progress"),
      },
    }),
    scoped(WRITE),
  ),
  void: classifyRoute(
    createRoute({
      tags: ["safety"],
      middleware: [requireScope(WRITE)],
      method: "post",
      path: "/v1/safety-records/{id}/void",
      operationId: "safetyRecords.void",
      summary: "Void a safety record entered by mistake",
      description: `It stays on file and counts for nothing. ${IDEMPOTENT}`,
      request: { params: Id, ...body(z.object({ reason: singleLine(500) }).strict()) },
      responses: {
        200: ok("The record", Record_),
        ...invalid,
        ...keyResponses,
        ...missing,
        409: problemResponse("safety-record-void, or idempotency-in-progress"),
      },
    }),
    scoped(WRITE),
  ),
  measures: classifyRoute(
    createRoute({
      tags: ["safety"],
      middleware: [requireScope(READ)],
      method: "get",
      path: "/v1/driver-measures",
      operationId: "driverMeasures.list",
      summary: "Read a month's driver measures",
      description: "Fuel economy, idling, driving events and safety scores, by driver.",
      request: { query: z.object({ month, driverId: idField.optional() }) },
      responses: { 200: ok("The month's values", Measures), ...invalid },
    }),
    scoped(READ),
  ),
  putMeasures: classifyRoute(
    createRoute({
      tags: ["safety"],
      middleware: [requireScope(WRITE)],
      method: "put",
      path: "/v1/driver-measures",
      operationId: "driverMeasures.put",
      summary: "Set driver measures of a month",
      description: `Typed in, or sent by another system. Values not named stay as they are. ${IDEMPOTENT}`,
      request: body(MeasuresPut),
      responses: {
        200: ok("The month's values", Measures),
        ...invalid,
        ...keyResponses,
        409: problemResponse("idempotency-in-progress"),
      },
    }),
    scoped(WRITE),
  ),
};

const noSuch = () => notFound("Safety record not found");

export function mountSafetyRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const write = async <T>(
    c: Context<PrincipalEnv>,
    work: (tx: Tx, current: SignedIn) => Promise<T | undefined>,
    status = 200,
  ): Promise<T> => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, WRITE);
    const out = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      c.req.method,
      c.req.path,
      async (tx, current) => {
        const done = await work(tx, current);
        if (done === undefined) throw noSuch();
        return { status, body: done };
      },
      authority.config,
      authority.current,
    );
    return out.body as T;
  };
  const need = (given: string) => {
    const id = idOf(given);
    if (!id) throw noSuch();
    return id;
  };

  app.openapi(route.list, async (c) => {
    const { cursor, ...q } = c.req.valid("query");
    const rows = await listSafetyRecords(deps.db, {
      ...q,
      after: cursor ? decodeIdCursor(cursor).id : undefined,
    });
    const out = page(rows, q.limit, (r) => ({ id: r.id }));
    return c.json({ items: out.items.map(safetyRecordViewOf), nextCursor: out.nextCursor }, 200);
  });
  app.openapi(route.create, async (c) => {
    const input = c.req.valid("json");
    const out = await write(
      c,
      async (tx, p) => safetyRecordViewOf(await createSafetyRecord(tx, p, input)),
      201,
    );
    return c.json(out, 201);
  });
  app.openapi(route.get, async (c) => {
    const found = await findSafetyRecord(deps.db, need(c.req.valid("param").id));
    if (!found) throw noSuch();
    return c.json(safetyRecordViewOf(found), 200);
  });
  app.openapi(route.update, async (c) => {
    const id = need(c.req.valid("param").id);
    const input = c.req.valid("json");
    const out = await write(c, async (tx, p) => {
      const row = await updateSafetyRecord(tx, p, id, input);
      return row && safetyRecordViewOf(row);
    });
    return c.json(out, 200);
  });
  app.openapi(route.void, async (c) => {
    const id = need(c.req.valid("param").id);
    const { reason } = c.req.valid("json");
    const out = await write(c, async (tx, p) => {
      const row = await voidSafetyRecord(tx, p, id, reason);
      return row && safetyRecordViewOf(row);
    });
    return c.json(out, 200);
  });
  app.openapi(route.measures, async (c) => {
    const q = c.req.valid("query");
    const rows = await listMeasures(deps.db, { month: `${q.month}-01`, driverId: q.driverId });
    return c.json({ month: q.month, items: rows.map(measureViewOf) }, 200);
  });
  app.openapi(route.putMeasures, async (c) => {
    const input = c.req.valid("json");
    const out = await write(c, async (tx, p) => {
      const rows = await putMeasures(tx, p, `${input.month}-01`, input.items);
      return { month: input.month, items: rows.map(measureViewOf) };
    });
    return c.json(out, 200);
  });
}
