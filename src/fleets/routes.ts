import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { assertStillHolds, currentAuthority } from "../core/auth/authority.js";
import { type PrincipalEnv, requireScope } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { authorityFor, caller, IDEMPOTENT, idField, idOf, keyResponses } from "../fleet/http.js";
import { archivedFilter, multiLine, problemResponse, singleLine } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page } from "../http/pagination.js";
import { notFound } from "../http/problems.js";
import { fleetChangesPlan } from "../payPlans/store.js";
import { classifyRoute } from "../policy/credentials.js";
import { canReadFleet, presentFleet } from "../policy/fleets.js";
import { addToFleet, createFleet, findFleet, listFleets, updateFleet } from "./store.js";

// Fleets over HTTP: list, read, create, update, and put many drivers, trucks
// and trailers in one at once. There is no delete: a fleet no longer used is
// archived.

const Fleet = z
  .object({
    id: z.string(),
    name: z.string(),
    notes: z.string().nullable(),
    drivers: z.number().int().openapi({ description: "Active drivers in it now" }),
    trucks: z.number().int().openapi({ description: "Active trucks in it now" }),
    trailers: z.number().int().openapi({ description: "Active trailers in it now" }),
    payPlanId: z.string().nullable().optional().openapi({
      description:
        "The pay plan of its drivers who have none of their own; null: the company's. With pay:read only.",
    }),
    archived: z.boolean(),
    archivedAt: z.string().datetime().nullable(),
    createdBy: z.string().openapi({ description: "The principal that created it" }),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("Fleet");

const name = singleLine(200).openapi({ description: "Unique among fleets, ignoring case" });
const notes = multiLine(10_000).nullable();

const payPlanId = idField.nullable().openapi({
  description:
    "The pay plan of its drivers who have none of their own; null: the company's. Setting it needs pay:write as " +
    "well. One archived or missing is 409 pay-plan-unavailable",
});

const CreateBody = z
  .object({ name, notes: notes.optional(), payPlanId: payPlanId.optional() })
  .strict()
  .openapi("FleetCreate");
const PatchBody = z
  .object({
    name: name.optional(),
    notes: notes.optional(),
    payPlanId: payPlanId.optional(),
    archived: z
      .boolean()
      .optional()
      .openapi({
        description:
          "true archives it, false restores it. One with active drivers, trucks or trailers cannot be archived " +
          "(409 fleet-in-use).",
      }),
  })
  .strict()
  .openapi("FleetPatch");

const MAX_MEMBERS = 200;
const ids = (what: string) =>
  z
    .array(idField)
    .max(MAX_MEMBERS)
    .optional()
    .openapi({ description: `Ids of ${what}, at most ${MAX_MEMBERS}` });
const MembersBody = z
  .object({
    driverIds: ids("drivers; needs drivers:write"),
    truckIds: ids("trucks; needs assets:write"),
    trailerIds: ids("trailers; needs assets:write"),
  })
  .strict()
  .refine((b) => b.driverIds?.length || b.truckIds?.length || b.trailerIds?.length, "name at least one")
  .openapi("FleetMembers");
const Moved = z
  .object({ drivers: z.number().int(), trucks: z.number().int(), trailers: z.number().int() })
  .openapi("FleetMoved");

const ListQuery = listParamsSchema.extend({ archived: archivedFilter });
const FleetId = z.object({ id: z.string() });
const read = { kind: "scoped", scopes: [SCOPE.terminalsRead] } as const;
const write = { kind: "scoped", scopes: [SCOPE.terminalsWrite] } as const;
const MEMBER_WRITES = [SCOPE.driversWrite, SCOPE.assetsWrite] as const;
const missing = problemResponse("No such fleet (not-found)");
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/fleets",
    tags: ["fleets"],
    operationId: "fleets.list",
    summary: "List fleets, oldest first",
    description:
      "A fleet groups the drivers, trucks and trailers that run together, such as over the road or one " +
      "customer's dedicated trucks. It is optional, and apart from the terminal, which says where they are based.",
    middleware: [requireScope(SCOPE.terminalsRead)],
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Fleets",
        content: json(z.object({ items: z.array(Fleet), nextCursor: z.string().nullable() })),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  }),
  read,
);

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/fleets/{id}",
    tags: ["fleets"],
    operationId: "fleets.get",
    summary: "Read one fleet",
    middleware: [requireScope(SCOPE.terminalsRead)],
    request: { params: FleetId },
    responses: { 200: { description: "The fleet", content: json(Fleet) }, 404: missing },
  }),
  read,
);

const createFleetRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/fleets",
    tags: ["fleets"],
    operationId: "fleets.create",
    summary: "Create a fleet",
    description: IDEMPOTENT,
    middleware: [requireScope(SCOPE.terminalsWrite)],
    request: { body: { content: json(CreateBody), required: true } },
    responses: {
      201: { description: "The new fleet", content: json(Fleet) },
      400: problemResponse("An invalid field (validation)"),
      409: problemResponse("Another fleet has the name (name-taken), or idempotency-in-progress"),
      ...keyResponses,
    },
  }),
  write,
);

const updateRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/fleets/{id}",
    tags: ["fleets"],
    operationId: "fleets.update",
    summary: "Change a fleet",
    description:
      "Only the fields given change; null clears an optional one. A patch that changes nothing writes " +
      `nothing and answers with the fleet. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.terminalsWrite)],
    request: { params: FleetId, body: { content: json(PatchBody), required: true } },
    responses: {
      200: { description: "The fleet as it is now", content: json(Fleet) },
      400: problemResponse("An invalid field (validation)"),
      404: missing,
      409: problemResponse(
        "Another fleet has the name (name-taken), active drivers or assets are in it (fleet-in-use), or " +
          "idempotency-in-progress",
      ),
      ...keyResponses,
    },
  }),
  write,
);

const membersRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/fleets/{id}/members",
    tags: ["fleets"],
    operationId: "fleets.addMembers",
    summary: "Put drivers, trucks and trailers in a fleet",
    description:
      "Each leaves the fleet it was in. All of them move or none does; one already in this fleet is left as it " +
      "is. To take one out, clear its fleetId (PATCH /v1/drivers/{id}, /v1/trucks/{id} or /v1/trailers/{id}). " +
      IDEMPOTENT,
    middleware: [requireScope(...MEMBER_WRITES)],
    request: { params: FleetId, body: { content: json(MembersBody), required: true } },
    responses: {
      200: { description: "How many of each moved", content: json(Moved) },
      400: problemResponse("An invalid field (validation)"),
      403: problemResponse(
        "Drivers without drivers:write, assets without assets:write, or drivers whose pay plan changes with the " +
          "fleet without pay:write (insufficient_scope)",
      ),
      404: missing,
      409: problemResponse(
        "The fleet is archived (fleet-unavailable), no such driver (driver-unavailable) or asset " +
          "(asset-unavailable), or idempotency-in-progress",
      ),
      ...keyResponses,
    },
  }),
  { kind: "scoped", scopes: [...MEMBER_WRITES] },
);

const noSuchFleet = () => notFound("Fleet not found");
type FleetBody = z.infer<typeof Fleet>;

export function mountFleetRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const { limit, cursor, archived } = c.req.valid("query");
    const rows = await listFleets(deps.db, {
      limit,
      archived,
      ...(cursor ? { after: decodeIdCursor(cursor).id } : {}),
    });
    const { items, nextCursor } = page(rows, limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((row) => presentFleet(p, row) as FleetBody), nextCursor }, 200);
  });

  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id && canReadFleet(p) ? await findFleet(deps.db, id) : undefined;
    if (!row) throw noSuchFleet();
    return c.json(presentFleet(p, row) as FleetBody, 200);
  });

  app.openapi(createFleetRoute, async (c) => {
    const p = caller(c);
    const input = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.terminalsWrite);
    const { status, body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      "/v1/fleets",
      async (tx, current) => {
        if (input.payPlanId !== undefined) assertStillHolds(current, SCOPE.payWrite, c.get("scopePrefix"));
        return { status: 201, body: presentFleet(current, await createFleet(tx, current, input)) };
      },
      authority.config,
      authority.current,
    );
    return c.json(body as FleetBody, status as 201);
  });

  app.openapi(updateRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const patch = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.terminalsWrite);
    const { status, body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "PATCH",
      id === null ? c.req.path : `/v1/fleets/${id}`,
      async (tx, current) => {
        if (patch.payPlanId !== undefined) assertStillHolds(current, SCOPE.payWrite, c.get("scopePrefix"));
        const row = id === null ? undefined : await updateFleet(tx, current, id, patch);
        if (!row) throw noSuchFleet();
        return { status: 200, body: presentFleet(current, row) };
      },
      authority.config,
      authority.current,
    );
    return c.json(body as FleetBody, status as 200);
  });

  app.openapi(membersRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const { driverIds = [], truckIds = [], trailerIds = [] } = c.req.valid("json");
    const { status, body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      id === null ? c.req.path : `/v1/fleets/${id}/members`,
      async (tx, current) => {
        if (id !== null && (await fleetChangesPlan(tx, driverIds, id)))
          assertStillHolds(current, SCOPE.payWrite, c.get("scopePrefix"));
        const moved =
          id === null ? undefined : await addToFleet(tx, current, id, { driverIds, truckIds, trailerIds });
        if (!moved) throw noSuchFleet();
        return { status: 200, body: moved };
      },
      { isolationLevel: "read committed" },
      async (tx) => {
        const current = await currentAuthority(tx, deps.builtin, p);
        const prefix = c.get("scopePrefix");
        if (driverIds.length) assertStillHolds(current, SCOPE.driversWrite, prefix);
        if (truckIds.length || trailerIds.length) assertStillHolds(current, SCOPE.assetsWrite, prefix);
        return current;
      },
    );
    return c.json(body as z.infer<typeof Moved>, status as 200);
  });
}
