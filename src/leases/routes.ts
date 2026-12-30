import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { complianceClock, writerOf } from "../compliance/routes.js";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { covers, SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { Carrier } from "../customers/fields.js";
import type { Tx } from "../db/client.js";
import {
  authorityFor,
  caller,
  IDEMPOTENT,
  idField,
  idOf,
  keyResponses,
  optionalLine,
} from "../fleet/http.js";
import { archivedFilter, multiLine, problemResponse } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page, pageSchema } from "../http/pagination.js";
import { insufficientScope, notFound } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { presentLease } from "../policy/leases.js";
import {
  addTrucks,
  createLease,
  findLease,
  LEASE_STATUSES,
  type LeaseClock,
  type LeaseRecord,
  listLeases,
  removeTruck,
  updateLease,
} from "./store.js";

// Leases of the company's trucks to a carrier over HTTP (docs/design/leases.md).
// There is no delete: one entered by mistake is archived.

const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const day = (description: string) =>
  z
    .string()
    .date()
    .openapi({ description: `${description}, YYYY-MM-DD` });

const Lease = z
  .object({
    id: z.string(),
    carrier: Carrier,
    number: z.string().nullable().openapi({ description: "The carrier's number for it" }),
    startsOn: z.string(),
    endsOn: z.string().nullable().openapi({ description: "The last day; null: no end agreed" }),
    status: z.enum(LEASE_STATUSES).openapi({
      description:
        "Where the company is today: upcoming, active, ending (within the longest COMPLIANCE_NOTICE_DAYS), " +
        "ended, archived",
    }),
    trucks: z
      .array(
        z.object({
          id: z.string().openapi({ description: "The entry, for taking it off" }),
          truckId: z.string(),
          unitNumber: z.string(),
          iftaCoverage: z.string().openapi({
            description: "Who reports its fuel tax now (trucks.update); usually carrier for a leased truck",
          }),
          addedOn: z.string(),
          removedOn: z.string().nullable().openapi({ description: "Off the lease from this day" }),
        }),
      )
      .openapi({ description: "Every truck it has named, earliest first; not only those on it today" }),
    agreementInCab: z.boolean().openapi({
      description:
        "The crew's permit book shows the lease_agreement too, and with it what the carrier pays. A " +
        "lease_statement is always shown",
    }),
    notes: z.string().nullable(),
    documentIds: z.array(z.string()),
    archived: z.boolean(),
    createdBy: z.string(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("Lease");

const MAX_TRUCKS = 200;
const truckIds = z.array(idField).max(MAX_TRUCKS);
const shapes = {
  number: optionalLine(100).optional(),
  endsOn: day("The last day; null: no end agreed").nullable().optional(),
  agreementInCab: z.boolean().optional().openapi({
    description:
      "Let the crew see the agreement in their permit book, pay terms included. Turning it on needs rates:read. Default false",
  }),
  notes: multiLine(10_000).nullable().optional(),
  documentIds: z.array(idField).max(20).optional().openapi({
    description:
      "Documents the caller can read: a lease_agreement, amendments, a lease_statement. Replaces the list",
  }),
};
const CreateBody = z
  .object({
    carrierId: idField.openapi({ description: "The customer that is the carrier; it never changes" }),
    startsOn: day("The first day"),
    truckIds: truckIds.optional().openapi({ description: "Trucks on it from the first day" }),
    ...shapes,
  })
  .strict()
  .openapi("LeaseCreate");
const PatchBody = z
  .object({ startsOn: day("The first day").optional(), ...shapes, archived: z.boolean().optional() })
  .strict()
  .openapi("LeasePatch");
const AddBody = z
  .object({
    truckIds: truckIds.min(1),
    addedOn: day("On it from; default today, or the lease's first day when later").optional(),
  })
  .strict()
  .openapi("LeaseTrucksAdd");
const RemoveBody = z
  .object({
    removedOn: day("Off it from; default today. On the day it was added, the entry goes").optional(),
  })
  .strict();

const ListQuery = listParamsSchema.extend({
  carrierId: idField.optional(),
  truckId: idField.optional().openapi({ description: "Leases that name this truck, over ones too" }),
  status: z.enum(LEASE_STATUSES).optional(),
  archived: archivedFilter,
});
const Id = z.object({ id: z.string() });

const R = SCOPE.complianceRead;
const W = SCOPE.complianceWrite;
const route = <T extends Parameters<typeof createRoute>[0]>(r: T, scope: Scope) =>
  classifyRoute(createRoute({ tags: ["leases"], ...r, middleware: [requireScope(scope)] }), {
    kind: "scoped",
    scopes: [scope],
  });
const one = (description: string) => ({ description, content: json(Lease) });
const missing = problemResponse("No such lease (not-found)");
const state = problemResponse(
  "A truck on another lease those days, or a lease that is archived or over (lease-state), or idempotency-in-progress",
);
const link = problemResponse(
  "A customer, truck or document that does not exist, is archived or is not the caller's (link-unavailable), or idempotency-mismatch",
);
const written = {
  403: problemResponse(
    "Without the scope, or agreementInCab turned on without rates:read (insufficient_scope)",
  ),
  400: problemResponse("An invalid field (validation)"),
  409: state,
  ...keyResponses,
  422: link,
};

const listRoute = route(
  {
    method: "get",
    path: "/v1/leases",
    operationId: "leases.list",
    summary: "List leases to carriers, oldest first",
    description:
      "A lease puts the company's trucks under a carrier's authority. While a truck is on one, the permits, " +
      "filings and insurance held by that carrier (carrierId on a compliance record) count for it.",
    request: { query: ListQuery },
    responses: {
      200: { description: "Leases", content: json(pageSchema(Lease)) },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  },
  R,
);
const getRoute = route(
  {
    method: "get",
    path: "/v1/leases/{id}",
    operationId: "leases.get",
    summary: "Read one lease",
    request: { params: Id },
    responses: { 200: one("The lease"), 404: missing },
  },
  R,
);
const createLeaseRoute = route(
  {
    method: "post",
    path: "/v1/leases",
    operationId: "leases.create",
    summary: "Record a lease of trucks to a carrier",
    description: `A truck is on one lease at a time. ${IDEMPOTENT}`,
    request: { body: { content: json(CreateBody), required: true } },
    responses: { 201: one("The new lease"), ...written },
  },
  W,
);
const updateRoute = route(
  {
    method: "patch",
    path: "/v1/leases/{id}",
    operationId: "leases.update",
    summary: "Change or end a lease",
    description:
      "Only the fields given change. To end it, set endsOn. archived is for one entered by mistake: it counts " +
      `for nothing any more. ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(PatchBody), required: true } },
    responses: { 200: one("The lease as it is now"), 404: missing, ...written },
  },
  W,
);
const addRoute = route(
  {
    method: "post",
    path: "/v1/leases/{id}/trucks",
    operationId: "leases.addTrucks",
    summary: "Put trucks on a lease",
    description: `All of them or none. ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(AddBody), required: true } },
    responses: { 200: one("The lease as it is now"), 404: missing, ...written },
  },
  W,
);
const removeRoute = route(
  {
    method: "post",
    path: "/v1/leases/{id}/trucks/{entryId}/remove",
    operationId: "leases.removeTruck",
    summary: "Take a truck off a lease, or change the day it comes off",
    description: `The entry stays as history, with removedOn. ${IDEMPOTENT}`,
    request: {
      params: z.object({ id: z.string(), entryId: z.string() }),
      body: { content: json(RemoveBody), required: true },
    },
    responses: {
      200: one("The lease as it is now"),
      404: problemResponse("No such lease or entry (not-found)"),
      400: written[400],
      409: state,
      ...keyResponses,
    },
  },
  W,
);

type Body = z.infer<typeof Lease>;
// The agreement says what the carrier pays, so only who may see that shows it to a crew.
const mayShowAgreement = (c: Context<PrincipalEnv>, p: SignedIn) => {
  if (!covers(p.scopes, SCOPE.ratesRead)) throw insufficientScope(SCOPE.ratesRead, c.get("scopePrefix"));
};
const noSuchLease = () => notFound("Lease not found");

export function mountLeaseRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const run = async (
    c: Context<PrincipalEnv>,
    status: 200 | 201,
    work: (tx: Tx, current: SignedIn, clock: LeaseClock) => Promise<LeaseRecord | undefined>,
  ): Promise<Body> => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, W);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      c.req.method,
      c.req.path,
      async (tx, current) => {
        const row = await work(tx, current, await complianceClock(tx));
        if (!row) throw noSuchLease();
        return { status, body: presentLease(current, row) };
      },
      authority.config,
      authority.current,
    );
    return body as Body;
  };

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const { cursor, ...q } = c.req.valid("query");
    const rows = await deps.db.transaction(async (tx) =>
      listLeases(
        tx,
        { ...q, ...(cursor ? { after: decodeIdCursor(cursor).id } : {}) },
        await complianceClock(tx),
      ),
    );
    const { items, ...more } = page(rows, q.limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((row) => presentLease(p, row) as Body), ...more }, 200);
  });

  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id
      ? await deps.db.transaction(async (tx) => findLease(tx, id, await complianceClock(tx)))
      : undefined;
    if (!row) throw noSuchLease();
    return c.json(presentLease(p, row) as Body, 200);
  });

  app.openapi(createLeaseRoute, async (c) => {
    const input = c.req.valid("json");
    return c.json(
      await run(c, 201, (tx, current, clock) => {
        if (input.agreementInCab) mayShowAgreement(c, current);
        return createLease(tx, writerOf(current), input, clock);
      }),
      201,
    );
  });

  app.openapi(updateRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const patch = c.req.valid("json");
    return c.json(
      await run(c, 200, async (tx, current, clock) => {
        if (!id) return undefined;
        if (patch.agreementInCab && !(await findLease(tx, id, clock))?.agreementInCab) {
          mayShowAgreement(c, current);
        }
        return updateLease(tx, writerOf(current), id, patch, clock);
      }),
      200,
    );
  });

  app.openapi(addRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    return c.json(
      await run(c, 200, async (tx, current, clock) =>
        id ? addTrucks(tx, current, id, input, clock) : undefined,
      ),
      200,
    );
  });

  app.openapi(removeRoute, async (c) => {
    const { id: given, entryId } = c.req.valid("param");
    const id = idOf(given);
    const entry = idOf(entryId);
    const { removedOn } = c.req.valid("json");
    return c.json(
      await run(c, 200, async (tx, current, clock) =>
        id && entry ? removeTruck(tx, current, id, entry, removedOn, clock) : undefined,
      ),
      200,
    );
  });
}
