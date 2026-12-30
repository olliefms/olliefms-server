import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { IFTA_COVERAGES, TRAILER_OWNERSHIPS, TRAILER_TYPES, TRUCK_OWNERSHIPS } from "../db/schema/index.js";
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
import { canReadAsset, presentTrailer, presentTruck } from "../policy/assets.js";
import { classifyRoute } from "../policy/credentials.js";
import { followTrucks } from "../trips/store.js";
import {
  createTrailer,
  createTruck,
  deleteTrailer,
  deleteTruck,
  findTrailer,
  findTruck,
  listTrailers,
  listTrucks,
  MAX_BACKDATE_DAYS,
  MAX_SEATED,
  MAX_TRAILERS,
  setRoster,
  setTrailers,
  updateTrailer,
  updateTruck,
} from "./store.js";

// Trucks and trailers over HTTP: list, read, create, update and delete, and a
// truck's roster (the drivers seated in it) and trailers (what it pulls). An
// asset no longer used is archived; delete is for one created by mistake,
// before any history.

const assetOut = {
  id: z.string(),
  unitNumber: z.string().openapi({ description: "The fleet's own number for it" }),
  terminalId: z.string().nullable().openapi({ description: "The home terminal" }),
  fleetId: z.string().nullable().openapi({ description: "The fleet it runs with (GET /v1/fleets)" }),
  year: z.number().int().nullable(),
  make: z.string().nullable(),
  vin: z.string().nullable(),
  plate: z.string().nullable(),
  plateState: z.string().nullable(),
  notes: z.string().nullable(),
  inspectionDueOn: z
    .string()
    .nullable()
    .openapi({ description: "When the annual inspection is next due, YYYY-MM-DD" }),
  registrationExpiresOn: z
    .string()
    .nullable()
    .openapi({ description: "When the registration runs out, YYYY-MM-DD" }),
  outOfService: z.boolean().openapi({ description: "Not to be dispatched (a breakdown, an inspection)" }),
  outOfServiceAt: z.string().datetime().nullable(),
  outOfServiceReason: z.string().nullable(),
  archived: z.boolean(),
  archivedAt: z.string().datetime().nullable(),
  createdBy: z.string().openapi({ description: "The principal that created it" }),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
};

const TRUCK_OWNERSHIP =
  "fleet: the fleet's own. leased: leased from a leasing company. owner_operator: the driver's own, driven " +
  "under the fleet's authority.";

const IFTA_COVERAGE =
  "Who reports its fuel tax: own, in this fleet's IFTA return; carrier, a carrier it is leased onto files; " +
  "none, not a qualified motor vehicle (2 axles and 26,000 lb or less).";

const SLEEPER_BERTH =
  "Whether it has a sleeper berth; null when not known. Hours of service plans split no rest in a truck without one.";

const Truck = z
  .object({
    ...assetOut,
    model: z.string().nullable(),
    ownership: z.enum(TRUCK_OWNERSHIPS).openapi({ description: TRUCK_OWNERSHIP }),
    ownerName: z
      .string()
      .nullable()
      .openapi({ description: "Whose it is (the lessor or the owner-operator), when it is not the fleet's" }),
    iftaCoverage: z.enum(IFTA_COVERAGES).openapi({ description: IFTA_COVERAGE }),
    axles: z.number().int().nullable().openapi({ description: "The power unit's axles" }),
    registeredWeightLbs: z
      .number()
      .int()
      .nullable()
      .openapi({ description: "Registered gross (combined) weight in pounds" }),
    sleeperBerth: z.boolean().nullable().openapi({ description: SLEEPER_BERTH }),
    leasedTo: z
      .object({
        leaseId: z.string(),
        carrierId: z.string(),
        carrierName: z.string(),
        endsOn: z.string().nullable().openapi({ description: "Its last day on the lease, when one is set" }),
      })
      .nullable()
      .openapi({ description: "The carrier it is leased to today (GET /v1/leases); null: none" }),
    driverIds: z.array(z.string()).openapi({
      description: `The drivers seated in it now, none, one, or a team of ${MAX_SEATED}: in the order they were seated, and drivers seated together in id order`,
    }),
    trailerIds: z.array(z.string()).openapi({ description: "The trailers hooked to it now, front to back" }),
  })
  .openapi("Truck");

const Trailer = z
  .object({
    ...assetOut,
    type: z.enum(TRAILER_TYPES),
    lengthFeet: z.number().nullable(),
    ownership: z.enum(TRAILER_OWNERSHIPS).openapi({
      description:
        "fleet: the fleet's own, owned or leased. carrier: another carrier's, on interchange. customer: a " +
        "shipper's pool trailer. other: anyone else's.",
    }),
    ownerName: z.string().nullable().openapi({ description: "Whose it is, when it is not the fleet's" }),
    addedBy: z.string().nullable().openapi({
      description: "The driver or truck device that added it while hooking it; null: the office",
    }),
    needsReview: z.boolean().openapi({
      description: "Added by a driver and not yet checked by the office; PATCH false once checked",
    }),
    truckId: z.string().nullable().openapi({ description: "The truck it is hooked to now" }),
    droppedAt: z
      .string()
      .datetime()
      .nullable()
      .openapi({ description: "While it is not hooked: when it was last dropped" }),
    droppedFacilityId: z.string().nullable().openapi({
      description: "While it is not hooked: the facility it was dropped at, when the dropper said",
    }),
    droppedFacility: z
      .object({ id: z.string(), name: z.string(), city: z.string(), state: z.string() })
      .nullable()
      .optional()
      .openapi({ description: "The facility of droppedFacilityId. Only with facilities:read" }),
  })
  .openapi("Trailer");

const VIN = z
  .string()
  .trim()
  .regex(/^[A-HJ-NPR-Za-hj-npr-z0-9]{1,17}$/, "must be at most 17 letters and digits, without I, O or Q")
  .transform((v) => v.toUpperCase())
  .nullable();

const assetIn = {
  terminalId: idField
    .nullable()
    .openapi({ description: "An active terminal's id (409 terminal-unavailable otherwise)" }),
  fleetId: idField
    .nullable()
    .openapi({ description: "An active fleet's id (409 fleet-unavailable otherwise); null: none" }),
  year: z.number().int().min(1900).max(2100).nullable(),
  make: optionalLine(100),
  vin: VIN,
  plate: optionalLine(20),
  plateState: regionCode,
  notes: multiLine(10_000).nullable(),
  inspectionDueOn: z.string().date().nullable().openapi({ description: "YYYY-MM-DD", example: "2027-03-31" }),
  registrationExpiresOn: z.string().date().nullable().openapi({ description: "YYYY-MM-DD" }),
  outOfService: z.boolean().openapi({ description: "true: out of service from now; false: back in service" }),
  outOfServiceReason: optionalLine(500).openapi({
    description: "Why it is out of service; needs outOfService",
  }),
};
const unitNumber = singleLine(50).openapi({
  description:
    "Unique among active trucks, ignoring case; a trailer's among active trailers of the same owner (the fleet's " +
    "own, or by ownerName) (409 name-taken)",
});

const TruckCreate = z
  .object({
    unitNumber,
    model: optionalLine(100).optional(),
    ownership: z
      .enum(TRUCK_OWNERSHIPS)
      .optional()
      .openapi({ description: `${TRUCK_OWNERSHIP} fleet when left out.` }),
    ownerName: optionalLine(200).optional(),
    iftaCoverage: z
      .enum(IFTA_COVERAGES)
      .optional()
      .openapi({ description: `${IFTA_COVERAGE} own when left out.` }),
    axles: z.number().int().min(1).max(20).nullable().optional(),
    registeredWeightLbs: z.number().int().min(1).max(200_000).nullable().optional(),
    sleeperBerth: z.boolean().nullable().optional().openapi({ description: SLEEPER_BERTH }),
    terminalId: assetIn.terminalId.optional(),
    fleetId: assetIn.fleetId.optional(),
    year: assetIn.year.optional(),
    make: assetIn.make.optional(),
    vin: assetIn.vin.optional(),
    plate: assetIn.plate.optional(),
    plateState: assetIn.plateState.optional(),
    notes: assetIn.notes.optional(),
    inspectionDueOn: assetIn.inspectionDueOn.optional(),
    registrationExpiresOn: assetIn.registrationExpiresOn.optional(),
    outOfService: assetIn.outOfService.optional(),
    outOfServiceReason: assetIn.outOfServiceReason.optional(),
  })
  .strict()
  .openapi("TruckCreate");

const archived = z
  .boolean()
  .optional()
  .openapi({
    description:
      "true archives it, false restores it. A truck with drivers seated, trailers hooked or a device not revoked, or a trailer hooked " +
      "to a truck, cannot be archived (409 asset-in-use).",
  });

const TruckPatch = TruckCreate.partial().extend({ archived }).strict().openapi("TruckPatch");

const trailerType = z.enum(TRAILER_TYPES);
const ownership = z.enum(TRAILER_OWNERSHIPS);

const TrailerCreate = z
  .object({
    unitNumber,
    type: trailerType,
    lengthFeet: z.number().gt(0).max(100).nullable().optional(),
    ownership: ownership.optional().openapi({ description: "fleet when left out" }),
    ownerName: optionalLine(200).optional(),
    terminalId: assetIn.terminalId.optional(),
    fleetId: assetIn.fleetId.optional(),
    year: assetIn.year.optional(),
    make: assetIn.make.optional(),
    vin: assetIn.vin.optional(),
    plate: assetIn.plate.optional(),
    plateState: assetIn.plateState.optional(),
    notes: assetIn.notes.optional(),
    inspectionDueOn: assetIn.inspectionDueOn.optional(),
    registrationExpiresOn: assetIn.registrationExpiresOn.optional(),
    outOfService: assetIn.outOfService.optional(),
    outOfServiceReason: assetIn.outOfServiceReason.optional(),
  })
  .strict()
  .openapi("TrailerCreate");

const TrailerPatch = TrailerCreate.partial()
  .extend({
    archived,
    needsReview: z
      .boolean()
      .optional()
      .openapi({ description: "false: the office has checked a driver's trailer" }),
  })
  .strict()
  .openapi("TrailerPatch");

const effectiveAt = z
  .string()
  .datetime({ offset: true })
  .optional()
  .openapi({
    description:
      `When the change took effect, for one entered late: up to ${MAX_BACKDATE_DAYS} days back, and not before ` +
      "the last change already recorded for this truck or anyone or anything named (409 roster-history-conflict). " +
      "Now when left out. A time in the future is refused (400).",
  });

const RosterBody = z
  .object({
    driverIds: z
      .array(idField)
      .max(MAX_SEATED)
      .openapi({
        description:
          `Every driver to be seated, none to ${MAX_SEATED}. A driver seated in another truck moves to this one; ` +
          "a driver left out is unseated.",
      }),
    effectiveAt,
  })
  .strict()
  .openapi("TruckRoster");

const TrailersBody = z
  .object({
    trailerIds: z
      .array(idField)
      .max(MAX_TRAILERS)
      .openapi({
        description:
          `Every trailer to be hooked, front to back, none to ${MAX_TRAILERS}. A trailer hooked to another truck ` +
          "moves to this one; a trailer left out is dropped.",
      }),
    effectiveAt,
    dropFacilityId: idField.optional().openapi({
      description:
        "Where the trailers this change drops (left out, not moved to another truck) were left: an active " +
        "facility (409 facility-unavailable otherwise). Shown on each as droppedFacilityId until it is hooked again.",
    }),
  })
  .strict()
  .openapi("TruckTrailers");

const outOfServiceFilter = z
  .enum(["true", "false"])
  .transform((v) => v === "true")
  .optional()
  .openapi({ description: "true: out of service only; false: in service only" });

const listQuery = listParamsSchema.extend({
  sort: sortParam(["unitNumber", "inspectionDueOn", "registrationExpiresOn"]),
  archived: archivedFilter,
  q: singleLine(100)
    .optional()
    .openapi({ description: "Text found in the unit number, VIN or plate, ignoring case" }),
  terminalId: idField.optional().openapi({ description: "Only assets based at this terminal" }),
  fleetId: idField.optional().openapi({ description: "Only assets in this fleet" }),
  outOfService: outOfServiceFilter,
  complianceDueBy: z.string().date().optional().openapi({
    description: "Only those whose inspection is due or registration runs out on or before this date",
  }),
});
const TruckListQuery = listQuery.extend({
  ownership: z.enum(TRUCK_OWNERSHIPS).optional().openapi({ description: "Only trucks owned this way" }),
  carrierId: idField.optional().openapi({ description: "Only trucks leased to this carrier today" }),
});
const TrailerListQuery = listQuery.extend({
  type: trailerType.optional(),
  droppedFacilityId: idField
    .optional()
    .openapi({ description: "Only trailers dropped at this facility and not hooked since" }),
});
const AssetId = z.object({ id: z.string() });

const read = { kind: "scoped", scopes: [SCOPE.assetsRead] } as const;
const write = { kind: "scoped", scopes: [SCOPE.assetsWrite] } as const;
const remove = { kind: "scoped", scopes: [SCOPE.assetsDelete] } as const;
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const listOf = <T extends z.ZodTypeAny>(item: T) => sortedPageSchema(item);

const writeConflicts =
  "Another active one has the unit number (name-taken), the terminal or fleet is missing or archived " +
  "(terminal-unavailable, fleet-unavailable), or idempotency-in-progress";

type Thing = "truck" | "trailer";
const things = (t: Thing) => `${t}s`;

function crudRoutes<
  Out extends z.ZodTypeAny,
  Create extends z.ZodTypeAny,
  Patch extends z.ZodTypeAny,
  Q extends z.ZodObject,
>(t: Thing, schemas: { out: Out; create: Create; patch: Patch; query: Q }) {
  const base = `/v1/${things(t)}`;
  const tag = [things(t)];
  const missing = problemResponse(`No such ${t} (not-found)`);
  return {
    list: classifyRoute(
      createRoute({
        method: "get",
        path: base,
        tags: tag,
        operationId: `${things(t)}.list`,
        summary: `List ${things(t)}, oldest first`,
        middleware: [requireScope(SCOPE.assetsRead)],
        request: { query: schemas.query },
        responses: {
          200: { description: `${things(t)}`, content: json(listOf(schemas.out)) },
          400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
        },
      }),
      read,
    ),
    get: classifyRoute(
      createRoute({
        method: "get",
        path: `${base}/{id}`,
        tags: tag,
        operationId: `${things(t)}.get`,
        summary: `Read one ${t}`,
        middleware: [requireScope(SCOPE.assetsRead)],
        request: { params: AssetId },
        responses: { 200: { description: `The ${t}`, content: json(schemas.out) }, 404: missing },
      }),
      read,
    ),
    create: classifyRoute(
      createRoute({
        method: "post",
        path: base,
        tags: tag,
        operationId: `${things(t)}.create`,
        summary: `Create a ${t}`,
        description: `With no terminalId, it is based at the default terminal, if there is one. ${IDEMPOTENT}`,
        middleware: [requireScope(SCOPE.assetsWrite)],
        request: { body: { content: json(schemas.create), required: true } },
        responses: {
          201: { description: `The new ${t}`, content: json(schemas.out) },
          400: problemResponse("An invalid field (validation)"),
          409: problemResponse(writeConflicts),
          ...keyResponses,
        },
      }),
      write,
    ),
    update: classifyRoute(
      createRoute({
        method: "patch",
        path: `${base}/{id}`,
        tags: tag,
        operationId: `${things(t)}.update`,
        summary: `Change a ${t}`,
        description:
          "Only the fields given change; null clears an optional one. A patch that changes nothing writes " +
          `nothing and answers with the ${t}. ${IDEMPOTENT}`,
        middleware: [requireScope(SCOPE.assetsWrite)],
        request: { params: AssetId, body: { content: json(schemas.patch), required: true } },
        responses: {
          200: { description: `The ${t} as it is now`, content: json(schemas.out) },
          400: problemResponse("An invalid field (validation)"),
          404: missing,
          409: problemResponse(`It is in use and cannot be archived (asset-in-use), ${writeConflicts}`),
          ...keyResponses,
        },
      }),
      write,
    ),
    delete: classifyRoute(
      createRoute({
        method: "delete",
        path: `${base}/{id}`,
        tags: tag,
        operationId: `${things(t)}.delete`,
        summary: `Delete a ${t}`,
        description:
          `For a ${t} created by mistake: one with history (a seat, a hitch, ${t === "truck" ? "a device, " : ""}later a trip) is ` +
          `refused (409 asset-in-use), and should be archived instead. ${IDEMPOTENT}`,
        middleware: [requireScope(SCOPE.assetsDelete)],
        request: { params: AssetId },
        responses: {
          204: { description: "Deleted" },
          404: missing,
          409: problemResponse("It has history (asset-in-use), or idempotency-in-progress"),
          ...keyResponses,
        },
      }),
      remove,
    ),
  };
}

const truckRoutes = crudRoutes("truck", {
  out: Truck,
  create: TruckCreate,
  patch: TruckPatch,
  query: TruckListQuery,
});
const trailerRoutes = crudRoutes("trailer", {
  out: Trailer,
  create: TrailerCreate,
  patch: TrailerPatch,
  query: TrailerListQuery,
});

const crewRoute = (what: "roster" | "trailers", body: z.ZodTypeAny, summary: string, description: string) =>
  classifyRoute(
    createRoute({
      method: "put",
      path: `/v1/trucks/{id}/${what}`,
      tags: ["trucks"],
      operationId: `trucks.${what === "roster" ? "setRoster" : "setTrailers"}`,
      summary,
      description: `${description} ${IDEMPOTENT}`,
      middleware: [requireScope(SCOPE.assetsWrite)],
      request: { params: AssetId, body: { content: json(body), required: true } },
      responses: {
        200: { description: "The truck as it is now", content: json(Truck) },
        400: problemResponse("An invalid field (validation)"),
        404: problemResponse("No such truck (not-found)"),
        409: problemResponse(
          what === "roster"
            ? "The truck is archived (asset-unavailable), a driver is missing, archived or terminated " +
                "(driver-unavailable), effectiveAt is before a recorded change (roster-history-conflict), or " +
                "idempotency-in-progress"
            : "The truck or a trailer is missing or archived (asset-unavailable), the drop facility is missing or " +
                "archived (facility-unavailable), effectiveAt is before a recorded change (roster-history-conflict), " +
                "or idempotency-in-progress",
        ),
        ...keyResponses,
      },
    }),
    write,
  );

const rosterRoute = crewRoute(
  "roster",
  RosterBody,
  "Seat drivers in a truck",
  "Sets who is seated in the truck now: nobody, one driver, or a team. Each change is kept as history (from " +
    "when to when each driver sat in it), and a truck device's actions are credited to the drivers seated at " +
    "the time. A driver who stays seated keeps their seat.",
);

const trailersRoute = crewRoute(
  "trailers",
  TrailersBody,
  "Hook trailers to a truck",
  "Sets the trailers the truck pulls now, front to back. Each change is kept as history. A trailer that stays " +
    "in the same place keeps its hitch.",
);

type TruckBody = z.infer<typeof Truck>;
type TrailerBody = z.infer<typeof Trailer>;

export function mountAssetRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const noSuch = (t: Thing) => notFound(`${t === "truck" ? "Truck" : "Trailer"} not found`);

  // A write in one transaction with the caller's authority now, under an
  // Idempotency-Key when one is given.
  const run = async <T>(
    c: Parameters<Parameters<typeof app.openapi>[1]>[0],
    scope: typeof SCOPE.assetsWrite | typeof SCOPE.assetsDelete,
    method: string,
    path: string,
    fn: (tx: Tx, current: SignedIn) => Promise<{ status: number; body: unknown }>,
  ) => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, scope);
    return (await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      method,
      path,
      fn,
      authority.config,
      authority.current,
    )) as { status: number; body: T };
  };

  app.openapi(truckRoutes.list, async (c) => {
    const p = caller(c);
    const { limit, offset, total, cursor, sort, ...q } = c.req.valid("query");
    const rows = await listTrucks(deps.db, {
      limit,
      offset,
      total,
      ...q,
      ...placeOf({ cursor, sort }),
    });
    const { items, ...more } = page(rows, limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((row) => presentTruck(p, row) as TruckBody), ...more }, 200);
  });

  app.openapi(truckRoutes.get, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id && canReadAsset(p) ? await findTruck(deps.db, id) : undefined;
    if (!row) throw noSuch("truck");
    return c.json(presentTruck(p, row) as TruckBody, 200);
  });

  app.openapi(truckRoutes.create, async (c) => {
    const input = c.req.valid("json");
    const { status, body } = await run<TruckBody>(
      c,
      SCOPE.assetsWrite,
      "POST",
      "/v1/trucks",
      async (tx, current) => ({
        status: 201,
        body: presentTruck(current, await createTruck(tx, current, input)),
      }),
    );
    return c.json(body, status as 201);
  });

  app.openapi(truckRoutes.update, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const patch = c.req.valid("json");
    const path = id === null ? c.req.path : `/v1/trucks/${id}`;
    const { status, body } = await run<TruckBody>(
      c,
      SCOPE.assetsWrite,
      "PATCH",
      path,
      async (tx, current) => {
        const row = id === null ? undefined : await updateTruck(tx, current, id, patch);
        if (!row) throw noSuch("truck");
        return { status: 200, body: presentTruck(current, row) };
      },
    );
    return c.json(body, status as 200);
  });

  app.openapi(truckRoutes.delete, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const path = id === null ? c.req.path : `/v1/trucks/${id}`;
    await run(c, SCOPE.assetsDelete, "DELETE", path, async (tx, current) => {
      if (id === null || !(await deleteTruck(tx, current, id))) throw noSuch("truck");
      return { status: 204, body: {} };
    });
    return c.body(null, 204);
  });

  app.openapi(rosterRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const { driverIds, effectiveAt } = c.req.valid("json") as z.infer<typeof RosterBody>;
    const path = id === null ? c.req.path : `/v1/trucks/${id}/roster`;
    const { status, body } = await run<TruckBody>(c, SCOPE.assetsWrite, "PUT", path, async (tx, current) => {
      const row =
        id === null
          ? undefined
          : await setRoster(tx, current, id, driverIds, {
              effectiveAt: effectiveAt === undefined ? undefined : new Date(effectiveAt),
            });
      if (!row) throw noSuch("truck");
      return { status: 200, body: presentTruck(current, row) };
    });
    return c.json(body, status as 200);
  });

  app.openapi(trailersRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const { trailerIds, effectiveAt, dropFacilityId } = c.req.valid("json") as z.infer<typeof TrailersBody>;
    const path = id === null ? c.req.path : `/v1/trucks/${id}/trailers`;
    const { status, body } = await run<TruckBody>(c, SCOPE.assetsWrite, "PUT", path, async (tx, current) => {
      const row =
        id === null
          ? undefined
          : await setTrailers(tx, current, id, trailerIds, {
              effectiveAt: effectiveAt === undefined ? undefined : new Date(effectiveAt),
              dropFacilityId,
            });
      if (!row) throw noSuch("truck");
      await followTrucks(tx, current, row.id, row.trailerIds);
      return { status: 200, body: presentTruck(current, row) };
    });
    return c.json(body, status as 200);
  });

  app.openapi(trailerRoutes.list, async (c) => {
    const p = caller(c);
    const { limit, offset, total, cursor, sort, ...q } = c.req.valid("query");
    const rows = await listTrailers(deps.db, {
      limit,
      offset,
      total,
      ...q,
      ...placeOf({ cursor, sort }),
    });
    const { items, ...more } = page(rows, limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((row) => presentTrailer(p, row) as TrailerBody), ...more }, 200);
  });

  app.openapi(trailerRoutes.get, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id && canReadAsset(p) ? await findTrailer(deps.db, id) : undefined;
    if (!row) throw noSuch("trailer");
    return c.json(presentTrailer(p, row) as TrailerBody, 200);
  });

  app.openapi(trailerRoutes.create, async (c) => {
    const input = c.req.valid("json");
    const { status, body } = await run<TrailerBody>(
      c,
      SCOPE.assetsWrite,
      "POST",
      "/v1/trailers",
      async (tx, current) => ({
        status: 201,
        body: presentTrailer(current, await createTrailer(tx, current, input)),
      }),
    );
    return c.json(body, status as 201);
  });

  app.openapi(trailerRoutes.update, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const patch = c.req.valid("json");
    const path = id === null ? c.req.path : `/v1/trailers/${id}`;
    const { status, body } = await run<TrailerBody>(
      c,
      SCOPE.assetsWrite,
      "PATCH",
      path,
      async (tx, current) => {
        const row = id === null ? undefined : await updateTrailer(tx, current, id, patch);
        if (!row) throw noSuch("trailer");
        return { status: 200, body: presentTrailer(current, row) };
      },
    );
    return c.json(body, status as 200);
  });

  app.openapi(trailerRoutes.delete, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const path = id === null ? c.req.path : `/v1/trailers/${id}`;
    await run(c, SCOPE.assetsDelete, "DELETE", path, async (tx, current) => {
      if (id === null || !(await deleteTrailer(tx, current, id))) throw noSuch("trailer");
      return { status: 204, body: {} };
    });
    return c.body(null, 204);
  });
}
