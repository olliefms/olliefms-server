import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import {
  COMPLIANCE_ENFORCEMENTS,
  COMPLIANCE_KINDS,
  COMPLIANCE_STATUSES,
  COMPLIANCE_TYPES,
  COVERAGE_TYPES,
  type CoverageType,
} from "../db/schema/index.js";
import { findDocument } from "../documents/store.js";
import { fleetToday } from "../fleet/common.js";
import {
  authorityFor,
  caller,
  IDEMPOTENT,
  idField,
  idOf,
  keyResponses,
  optionalLine,
} from "../fleet/http.js";
import { multiLine, problemResponse } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page } from "../http/pagination.js";
import { notFound } from "../http/problems.js";
import { presentCompliance } from "../policy/compliance.js";
import { classifyRoute } from "../policy/credentials.js";
import { canReadDocument } from "../policy/documents.js";
import { tenantTunables } from "../tenancy/settings.js";
import { catalog, HOLDER_KINDS } from "./catalog.js";
import {
  type Clock,
  type ComplianceFields,
  type ComplianceRecordView,
  type ComplianceWriter,
  createComplianceRecord,
  findComplianceRecord,
  listComplianceRecords,
  noticeWindow,
  renewComplianceRecord,
  updateComplianceRecord,
} from "./store.js";

// Permits, filings and insurance policies over HTTP (decisions PI1-PI15).

const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const day = (description: string) =>
  z
    .string()
    .date()
    .openapi({ description: `${description}, YYYY-MM-DD` });
const amount = z.number().min(0).max(1_000_000_000_000).multipleOf(0.01).nullable();

// ---- schemas ----

const Coverage = z.object({
  type: z.enum(COVERAGE_TYPES),
  limit: z.number().nullable().openapi({ description: "US dollars per occurrence" }),
  aggregate: z.number().nullable().openapi({ description: "US dollars a policy term" }),
  deductible: z.number().nullable().openapi({ description: "US dollars" }),
});

const Record_ = z
  .object({
    id: z.string(),
    kind: z.enum(COMPLIANCE_KINDS),
    type: z.string().openapi({ description: "From GET /v1/compliance/types for its kind" }),
    name: z.string().nullable().openapi({ description: "The fleet's own name; required for type other" }),
    label: z.string().openapi({ description: "name, else the type's label" }),
    number: z.string().nullable(),
    issuer: z.string().nullable(),
    jurisdictions: z.array(z.string()).openapi({ description: "State or province codes, or US (federal)" }),
    holder: z.object({
      kind: z.enum(HOLDER_KINDS),
      id: z.string().nullable(),
      label: z.string(),
    }),
    tripId: z.string().nullable().openapi({ description: "A permit for this one move" }),
    validFrom: z.string().nullable(),
    expiresOn: z.string().nullable().openapi({ description: "Null: does not run out" }),
    status: z.enum(COMPLIANCE_STATUSES).openapi({
      description:
        "Derived where the fleet is today: pending (starts later), active, expiring (within the longest " +
        "COMPLIANCE_NOTICE_DAYS and nothing replaces it yet), expired, renewed (expired, and a later record of " +
        "the same paper for the same holder replaces it), archived",
    }),
    carryInCab: z.boolean().openapi({ description: "Belongs in the driver's permit book" }),
    enforcement: z.enum(COMPLIANCE_ENFORCEMENTS).openapi({
      description:
        "block: run out with nothing replacing it, it refuses dispatch (409 compliance-expired); warn: dispatch warns",
    }),
    renewedFromId: z.string().nullable(),
    renewedById: z.string().nullable(),
    insurance: z
      .object({
        namedInsured: z.string().nullable(),
        agentName: z.string().nullable(),
        agentEmail: z.string().nullable(),
        agentPhone: z.string().nullable(),
        premium: z.number().nullable().openapi({ description: "US dollars a term" }),
        fmcsaFiling: z
          .boolean()
          .nullable()
          .openapi({ description: "The insurer's BMC-91X filing is on file" }),
        coverages: z.array(Coverage),
      })
      .nullable(),
    notes: z.string().nullable(),
    documentIds: z.array(z.string()),
    archived: z.boolean(),
    createdBy: z.string(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("ComplianceRecord");

const CoverageBody = z
  .object({
    type: z.enum(COVERAGE_TYPES),
    limit: amount.optional(),
    aggregate: amount.optional(),
    deductible: amount.optional(),
  })
  .strict();

const jurisdiction = z
  .string()
  .regex(/^[A-Za-z]{2,3}$/, "a state or province code, or US")
  .transform((v) => v.toUpperCase());

const fieldShapes = {
  name: optionalLine(200),
  number: optionalLine(100),
  issuer: optionalLine(200),
  jurisdictions: z.array(jurisdiction).max(70).openapi({ description: "Replaces the list" }),
  tripId: idField.nullable().openapi({ description: "Oversize, trip and fuel permits: the move it is for" }),
  validFrom: day("The first day it is good").nullable(),
  expiresOn: day("The last day it is good; null: does not run out").nullable(),
  carryInCab: z.boolean(),
  enforcement: z.enum(COMPLIANCE_ENFORCEMENTS),
  namedInsured: optionalLine(200),
  agentName: optionalLine(200),
  agentEmail: z.string().trim().max(254).email().nullable(),
  agentPhone: optionalLine(40),
  premium: amount,
  fmcsaFiling: z.boolean().nullable(),
  notes: multiLine(10_000).nullable(),
  coverages: z
    .array(CoverageBody)
    .max(COVERAGE_TYPES.length)
    .openapi({ description: "Insurance: each coverage type once; replaces the list" }),
  documentIds: z
    .array(idField)
    .max(20)
    .openapi({ description: "Documents the caller can read (the scan, the certificate); replaces the list" }),
  archived: z.boolean(),
};
const optionalShapes = Object.fromEntries(Object.entries(fieldShapes).map(([k, v]) => [k, v.optional()])) as {
  [K in keyof typeof fieldShapes]: z.ZodOptional<(typeof fieldShapes)[K]>;
};

const CreateBody = z
  .object({
    kind: z.enum(COMPLIANCE_KINDS),
    type: z.enum(COMPLIANCE_TYPES),
    truckId: idField.optional(),
    trailerId: idField.optional(),
    driverId: idField.optional(),
    ...optionalShapes,
  })
  .strict()
  .openapi("ComplianceRecordCreate");

const PatchBody = z.object(optionalShapes).strict().openapi("ComplianceRecordPatch");

const { tripId: _t, jurisdictions: _j, enforcement: _e, archived: _a, ...renewShapes } = optionalShapes;
const RenewBody = z.object(renewShapes).strict().openapi("ComplianceRecordRenew");

const bool = z
  .enum(["true", "false"])
  .transform((v) => v === "true")
  .optional();
const ListQuery = listParamsSchema.extend({
  kind: z.enum(COMPLIANCE_KINDS).optional(),
  type: z.enum(COMPLIANCE_TYPES).optional(),
  status: z.enum(COMPLIANCE_STATUSES).optional(),
  company: bool.openapi({ description: "true: the company's own (no truck, trailer or driver)" }),
  truckId: idField.optional(),
  trailerId: idField.optional(),
  driverId: idField.optional(),
  tripId: idField.optional(),
  expiresBy: day("Runs out on or before").optional(),
  archived: z.enum(["false", "true", "any"]).default("false"),
});

const TypeEntry = z
  .object({
    kind: z.enum(COMPLIANCE_KINDS),
    type: z.string(),
    label: z.string(),
    holders: z.array(z.enum(HOLDER_KINDS)),
    carryInCab: z.boolean(),
    enforcement: z.enum(COMPLIANCE_ENFORCEMENTS),
    forTrip: z.boolean().openapi({ description: "May name the trip it is for" }),
    requiredIn: z
      .string()
      .nullable()
      .openapi({ description: "A trip stopping in this state without one is warned about at dispatch" }),
  })
  .openapi("ComplianceType");

const Id = z.object({ id: z.string() });

// ---- routes ----

const R = SCOPE.complianceRead;
const W = SCOPE.complianceWrite;
const scoped = (...scopes: Scope[]) => ({ kind: "scoped", scopes }) as const;
const route = <T extends Parameters<typeof createRoute>[0]>(r: T, scope: Scope) =>
  classifyRoute(
    createRoute({ tags: ["compliance"], ...r, middleware: [requireScope(scope)] }),
    scoped(scope),
  );
const one = (description: string) => ({ description, content: json(Record_) });
const missing = problemResponse("No such record (not-found)");
const linkProblem = problemResponse(
  "A truck, trailer, driver, trip or document that does not exist, is archived or is not the caller's (link-unavailable), or idempotency-mismatch",
);

const typesRoute = route(
  {
    method: "get",
    path: "/v1/compliance/types",
    operationId: "compliance.types",
    summary: "The kinds of permit, filing and insurance a record can be",
    responses: { 200: { description: "Types", content: json(z.object({ items: z.array(TypeEntry) })) } },
  },
  R,
);

const listRoute = route(
  {
    method: "get",
    path: "/v1/compliance/records",
    operationId: "compliance.records.list",
    summary: "List permits, filings and insurance policies, oldest first",
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Records",
        content: json(z.object({ items: z.array(Record_), nextCursor: z.string().nullable() })),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  },
  R,
);

const getRoute = route(
  {
    method: "get",
    path: "/v1/compliance/records/{id}",
    operationId: "compliance.records.get",
    summary: "Read one compliance record",
    request: { params: Id },
    responses: { 200: one("The record"), 404: missing },
  },
  R,
);

const createRecordRoute = route(
  {
    method: "post",
    path: "/v1/compliance/records",
    operationId: "compliance.records.create",
    summary: "Record a permit, filing or insurance policy",
    description:
      "Held by the company (name no holder), or by one truckId, trailerId or driverId, as the type allows " +
      "(GET /v1/compliance/types); the holder never changes. carryInCab and enforcement default from the type. " +
      `Insurance fields and coverages are for kind insurance only. ${IDEMPOTENT}`,
    request: { body: { content: json(CreateBody), required: true } },
    responses: {
      201: one("The new record"),
      400: problemResponse(
        "An invalid field, a type not of that kind, or a holder it does not allow (validation)",
      ),
      409: problemResponse("idempotency-in-progress"),
      ...keyResponses,
      422: linkProblem,
    },
  },
  W,
);

const updateRoute = route(
  {
    method: "patch",
    path: "/v1/compliance/records/{id}",
    operationId: "compliance.records.update",
    summary: "Change a compliance record",
    description:
      "Only the fields given change; kind, type and holder never do. archived true takes it out of lists, " +
      `scans and dispatch checks; nothing is deleted. To record the next term, renew it instead. ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(PatchBody), required: true } },
    responses: {
      200: one("The record as it is now"),
      400: problemResponse("An invalid field (validation)"),
      404: missing,
      409: problemResponse("compliance-state, or idempotency-in-progress"),
      ...keyResponses,
      422: linkProblem,
    },
  },
  W,
);

const renewRoute = route(
  {
    method: "post",
    path: "/v1/compliance/records/{id}/renew",
    operationId: "compliance.records.renew",
    summary: "Record the next term of a permit, filing or policy",
    description:
      "A new record with the same kind, type, holder, trip, jurisdictions, enforcement and (unless given) " +
      "coverages and details, naming this one in renewedFromId. validFrom defaults to the day after this one " +
      "runs out. This one stays, as renewed history. An archived record, or one already renewed, is refused " +
      `(409 compliance-state). ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(RenewBody), required: true } },
    responses: {
      201: one("The new record"),
      400: problemResponse("An invalid field (validation)"),
      404: missing,
      409: problemResponse("compliance-state, or idempotency-in-progress"),
      ...keyResponses,
      422: linkProblem,
    },
  },
  W,
);

type Body = z.infer<typeof Record_>;
const noSuchRecord = () => notFound("Compliance record not found");

const writerOf = (current: SignedIn): ComplianceWriter => ({
  actor: current,
  mayAttach: async (tx, documentId) => {
    const doc = await findDocument(tx, documentId);
    return doc !== undefined && (await canReadDocument(tx, current, doc));
  },
});

export async function complianceClock(tx: Pick<Tx, "select">, now = new Date()): Promise<Clock> {
  const today = await fleetToday(tx, now);
  const { complianceNoticeDays } = await tenantTunables(tx);
  return { today, noticeDays: noticeWindow(complianceNoticeDays) };
}

const toFields = (input: Record<string, unknown>): ComplianceFields => {
  const { kind: _k, type: _y, truckId: _t, trailerId: _r, driverId: _d, coverages, ...rest } = input;
  return {
    ...(rest as ComplianceFields),
    ...(coverages === undefined
      ? {}
      : {
          coverages: (coverages as Array<Record<string, number | null | undefined>>).map((c) => ({
            type: c.type as unknown as CoverageType,
            limit: c.limit ?? null,
            aggregate: c.aggregate ?? null,
            deductible: c.deductible ?? null,
          })),
        }),
  };
};

export function mountComplianceRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const run = async (
    c: Context<PrincipalEnv>,
    method: string,
    status: 200 | 201,
    work: (tx: Tx, current: SignedIn, clock: Clock) => Promise<ComplianceRecordView | undefined>,
  ): Promise<Body> => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, W);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      method,
      c.req.path,
      async (tx, current) => {
        const row = await work(tx, current, await complianceClock(tx));
        if (row === undefined) throw noSuchRecord();
        return { status, body: presentCompliance(current, row) };
      },
      authority.config,
      authority.current,
    );
    return body as Body;
  };

  app.openapi(typesRoute, (c) => c.json({ items: catalog() }, 200));

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const q = c.req.valid("query");
    const rows = await deps.db.transaction(async (tx) =>
      listComplianceRecords(
        tx,
        {
          limit: q.limit,
          kind: q.kind,
          type: q.type,
          status: q.status,
          company: q.company,
          truckId: q.truckId,
          trailerId: q.trailerId,
          driverId: q.driverId,
          tripId: q.tripId,
          expiresBy: q.expiresBy,
          archived: q.archived,
          ...(q.cursor ? { after: decodeIdCursor(q.cursor).id } : {}),
        },
        await complianceClock(tx),
      ),
    );
    const { items, nextCursor } = page(rows, q.limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((row) => presentCompliance(p, row) as Body), nextCursor }, 200);
  });

  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id
      ? await deps.db.transaction(async (tx) => findComplianceRecord(tx, id, await complianceClock(tx)))
      : undefined;
    if (!row) throw noSuchRecord();
    return c.json(presentCompliance(p, row) as Body, 200);
  });

  app.openapi(createRecordRoute, async (c) => {
    const input = c.req.valid("json");
    const body = await run(c, "POST", 201, (tx, current, clock) =>
      createComplianceRecord(
        tx,
        writerOf(current),
        {
          ...toFields(input),
          kind: input.kind,
          type: input.type,
          truckId: input.truckId,
          trailerId: input.trailerId,
          driverId: input.driverId,
        },
        clock,
      ),
    );
    return c.json(body, 201);
  });

  app.openapi(updateRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const patch = c.req.valid("json");
    const body = await run(c, "PATCH", 200, async (tx, current, clock) =>
      id === null ? undefined : updateComplianceRecord(tx, writerOf(current), id, toFields(patch), clock),
    );
    return c.json(body, 200);
  });

  app.openapi(renewRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const body = await run(c, "POST", 201, async (tx, current, clock) =>
      id === null ? undefined : renewComplianceRecord(tx, writerOf(current), id, toFields(input), clock),
    );
    return c.json(body, 201);
  });
}
