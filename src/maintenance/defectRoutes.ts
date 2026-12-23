import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { DEFECT_RESOLUTIONS, DEFECT_STATUSES, MAINTENANCE_CATEGORIES } from "../db/schema/index.js";
import { findDocument } from "../documents/store.js";
import { authorityFor, caller, IDEMPOTENT, idField, idOf, keyResponses } from "../fleet/http.js";
import { multiLine, problemResponse } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page } from "../http/pagination.js";
import { notFound } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { assertTabletFeature } from "../policy/devices.js";
import { canReadDocument } from "../policy/documents.js";
import { mayReportOnAnyUnit, presentDefect } from "../policy/maintenance.js";
import {
  acknowledgeDefect,
  closeDefect,
  type DefectRecord,
  findDefect,
  listDefects,
  onOwnEquipment,
  ownEquipment,
  reportDefect,
} from "./defects.js";

// Defects over HTTP (decision MA6). Drivers and truck devices report and
// acknowledge them under /v1/me/defects; the office reads them and closes one
// that needs no repair under /v1/maintenance/defects. A maintenance record
// repairs them (defectIds on /v1/maintenance).

const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const scoped = (...scopes: Scope[]) => ({ kind: "scoped", scopes }) as const;
const route = <T extends Parameters<typeof createRoute>[0]>(r: T, scope: Scope) =>
  classifyRoute(
    createRoute({ tags: ["maintenance"], ...r, middleware: [requireScope(scope)] }),
    scoped(scope),
  );

export const Defect = z
  .object({
    id: z.string(),
    truckId: z.string().nullable(),
    trailerId: z.string().nullable(),
    unitNumber: z.string(),
    category: z.enum(MAINTENANCE_CATEGORIES),
    description: z.string(),
    unsafe: z
      .boolean()
      .openapi({ description: "Unsafe to drive: the unit was put out of service when reported" }),
    odometer: z.number().int().nullable(),
    status: z.enum(DEFECT_STATUSES).openapi({
      description: "open; scheduled (a maintenance record will repair it); resolved",
    }),
    reportedAt: z.string().datetime(),
    reportedBy: z.string().openapi({ description: "The principal that reported it" }),
    reportedByDriverIds: z
      .array(z.string())
      .openapi({ description: "The drivers in the truck when reported" }),
    maintenanceId: z.string().nullable().openapi({ description: "The record that repairs it" }),
    resolved: z
      .object({
        at: z.string().datetime(),
        by: z.string(),
        resolution: z.enum(DEFECT_RESOLUTIONS),
        note: z.string().nullable().openapi({ description: "Why no repair was needed" }),
      })
      .nullable(),
    outOfService: z.boolean().openapi({ description: "This defect is what holds the unit out of service" }),
    documentIds: z.array(z.string()).openapi({ description: "Photos and other documents attached" }),
    acknowledgements: z
      .array(
        z.object({ principalId: z.string(), driverId: z.string().nullable(), at: z.string().datetime() }),
      )
      .openapi({ description: "Drivers who confirmed they saw it before driving (49 CFR 396.13)" }),
    inspectionIds: z
      .array(z.string())
      .openapi({ description: "The inspection reports that list it, first to last" }),
    repeatOfId: z.string().nullable().openapi({
      description: "An earlier defect, certified as dealt with, that an inspection found was still there",
    }),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("Defect");
type DefectBody = z.infer<typeof Defect>;

const ReportBody = z
  .object({
    truckId: idField
      .optional()
      .openapi({ description: "The truck you are in. Exactly one of truckId and trailerId." }),
    trailerId: idField.optional().openapi({ description: "A trailer hooked to the truck you are in" }),
    category: z.enum(MAINTENANCE_CATEGORIES),
    description: multiLine(2000).pipe(z.string().min(1)),
    unsafe: z.boolean().optional().openapi({
      description: "Unsafe to drive. The unit goes out of service at once and the office is told urgently.",
    }),
    odometer: z.number().int().min(0).max(10_000_000).nullable().optional(),
    documentIds: z
      .array(idField)
      .max(20)
      .optional()
      .openapi({ description: "Photos (document type photo) uploaded first, that you may read" }),
  })
  .strict()
  .openapi("DefectReport");

const ListQuery = listParamsSchema.extend({
  status: z.enum(DEFECT_STATUSES).optional(),
  unresolved: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional()
    .openapi({ description: "true: open or scheduled" }),
  unsafe: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  truckId: idField.optional(),
  trailerId: idField.optional(),
  maintenanceId: idField.optional(),
});
const Id = z.object({ id: z.string() });
const CloseBody = z
  .object({
    note: multiLine(2000)
      .pipe(z.string().min(1))
      .openapi({ description: "Why no repair is needed (49 CFR 396.11(a)(3))" }),
  })
  .strict();

const missing = problemResponse("No such defect, or not on equipment you drive (not-found)");

const reportRoute = route(
  {
    method: "post",
    path: "/v1/me/defects",
    operationId: "me.reportDefect",
    summary: "Report a defect on the truck you are in or a trailer hooked to it",
    description:
      "A driver or truck device reports a defect, as on a driver vehicle inspection report. An unsafe defect " +
      "puts the unit out of service at once. The office is told (maintenance.defect_reported). Callers " +
      `holding maintenance:write may report on any unit. ${IDEMPOTENT}`,
    request: { body: { content: json(ReportBody), required: true } },
    responses: {
      201: { description: "The defect", content: json(Defect) },
      400: problemResponse("Neither or both of truckId and trailerId, or an invalid field (validation)"),
      403: problemResponse(
        "A truck's tablet whose company switched defects off (tablet-feature-off), or insufficient_scope",
      ),
      409: problemResponse("idempotency-in-progress"),
      429: problemResponse(
        "A driver or truck device made 30 in the last hour, or too many writes (too-many-requests); wait Retry-After seconds",
      ),
      ...keyResponses,
      422: problemResponse(
        "A unit that is not yours or does not exist, or a document you may not read (link-unavailable), or " +
          "the Idempotency-Key was used for another request (idempotency-mismatch)",
      ),
    },
  },
  SCOPE.maintenanceWriteSelf,
);

const ownGetRoute = route(
  {
    method: "get",
    path: "/v1/me/defects/{id}",
    operationId: "me.getDefect",
    summary: "Read a defect on equipment you drive now",
    request: { params: Id },
    responses: { 200: { description: "The defect", content: json(Defect) }, 404: missing },
  },
  SCOPE.maintenanceReadSelf,
);

const acknowledgeRoute = route(
  {
    method: "post",
    path: "/v1/me/defects/{id}/acknowledge",
    operationId: "me.acknowledgeDefect",
    summary: "Confirm you saw a defect before driving",
    description:
      "The driver taking over equipment confirms they reviewed a defect reported on it (49 CFR 396.13(b)). " +
      `Once per person: again changes nothing. ${IDEMPOTENT}`,
    request: { params: Id },
    responses: {
      200: { description: "The defect", content: json(Defect) },
      404: missing,
      409: problemResponse("idempotency-in-progress"),
      ...keyResponses,
    },
  },
  SCOPE.maintenanceWriteSelf,
);

const listRoute = route(
  {
    method: "get",
    path: "/v1/maintenance/defects",
    operationId: "maintenance.defects.list",
    summary: "List defects, oldest first",
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Defects",
        content: json(z.object({ items: z.array(Defect), nextCursor: z.string().nullable() })),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  },
  SCOPE.maintenanceRead,
);

const getRoute = route(
  {
    method: "get",
    path: "/v1/maintenance/defects/{id}",
    operationId: "maintenance.defects.get",
    summary: "Read one defect",
    request: { params: Id },
    responses: { 200: { description: "The defect", content: json(Defect) }, 404: missing },
  },
  SCOPE.maintenanceRead,
);

const closeRoute = route(
  {
    method: "post",
    path: "/v1/maintenance/defects/{id}/close",
    operationId: "maintenance.defects.close",
    summary: "Close a defect that needs no repair",
    description:
      "Records that the defect needs no repair, who decided and why (49 CFR 396.11(a)(3)). The unit goes back " +
      "in service if this defect took it out. A defect a maintenance record repairs is resolved by completing " +
      `the record instead (409 defect-state). A resolved defect is returned as it is. ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(CloseBody), required: true } },
    responses: {
      200: { description: "The defect", content: json(Defect) },
      404: missing,
      409: problemResponse("A maintenance record repairs it (defect-state), or idempotency-in-progress"),
      ...keyResponses,
    },
  },
  SCOPE.maintenanceWrite,
);

const noSuchDefect = () => notFound("Defect not found");

export const mayAttachFor = (current: SignedIn) => async (tx: Tx, documentId: string) => {
  const doc = await findDocument(tx, documentId);
  return doc !== undefined && (await canReadDocument(tx, current, doc));
};

// Mounted by mountMaintenanceRoutes, before /v1/maintenance/{id}.
export function mountDefectRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const run = async (
    c: Context<PrincipalEnv>,
    scope: Scope,
    method: string,
    status: 200 | 201,
    work: (tx: Tx, current: SignedIn) => Promise<DefectRecord | undefined>,
  ) => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, scope);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      method,
      c.req.path,
      async (tx, current) => {
        const row = await work(tx, current);
        if (row === undefined) throw noSuchDefect();
        return { status, body: presentDefect(current, row) };
      },
      authority.config,
      authority.current,
    );
    return body as DefectBody;
  };

  app.openapi(reportRoute, async (c) => {
    assertTabletFeature(caller(c), "defects");
    const input = c.req.valid("json");
    const body = await run(c, SCOPE.maintenanceWriteSelf, "POST", 201, (tx, current) =>
      reportDefect(
        tx,
        { actor: current, mayAttach: mayAttachFor(current) },
        input,
        mayReportOnAnyUnit(current),
      ),
    );
    return c.json(body, 201);
  });

  app.openapi(ownGetRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findDefect(deps.db, id) : undefined;
    if (!row || !onOwnEquipment(await ownEquipment(deps.db, p), row)) throw noSuchDefect();
    return c.json(presentDefect(p, row) as DefectBody, 200);
  });

  app.openapi(acknowledgeRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const body = await run(c, SCOPE.maintenanceWriteSelf, "POST", 200, async (tx, current) =>
      id ? acknowledgeDefect(tx, current, id) : undefined,
    );
    return c.json(body, 200);
  });

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const q = c.req.valid("query");
    const rows = await listDefects(deps.db, {
      limit: q.limit,
      status: q.status,
      unresolved: q.unresolved,
      unsafe: q.unsafe,
      truckId: q.truckId,
      trailerId: q.trailerId,
      maintenanceId: q.maintenanceId,
      ...(q.cursor ? { after: decodeIdCursor(q.cursor).id } : {}),
    });
    const { items, nextCursor } = page(rows, q.limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((row) => presentDefect(p, row) as DefectBody), nextCursor }, 200);
  });

  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findDefect(deps.db, id) : undefined;
    if (!row) throw noSuchDefect();
    return c.json(presentDefect(p, row) as DefectBody, 200);
  });

  app.openapi(closeRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const { note } = c.req.valid("json");
    const body = await run(c, SCOPE.maintenanceWrite, "POST", 200, async (tx, current) =>
      id ? closeDefect(tx, current, id, note) : undefined,
    );
    return c.json(body, 200);
  });
}
