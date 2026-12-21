import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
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
import { multiLine, problemResponse } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page } from "../http/pagination.js";
import { iftaState, notFound } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { presentDistance, presentIftaProfile, presentTripSheet, presentTruckDays } from "../policy/ifta.js";
import { MAX_QUEUED_RECOMPUTES, MAX_RECOMPUTE_DAYS, queuedRecomputes, queueIftaDistance } from "./job.js";
import {
  badInput,
  createSheet,
  daysFrom,
  distanceFor,
  findProfile,
  findSheet,
  listSheets,
  noSuchSheet,
  putProfile,
  type SheetLine,
  truckDays,
  updateSheet,
} from "./store.js";

// IFTA over HTTP (decisions IF1-IF7): the profile, miles per jurisdiction,
// GPS days and trip sheets. The quarterly return comes with PR 2.

const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const day = (description: string) =>
  z
    .string()
    .date()
    .openapi({ description: `${description}, YYYY-MM-DD` });
const code = z
  .string()
  .regex(/^[A-Za-z]{2,3}$/, "a state, province or Mexican state code")
  .transform((v) => v.toUpperCase());
const miles = z.number().min(0).max(100_000);

// ---- schemas ----

const Profile = z
  .object({
    id: z.string(),
    baseJurisdiction: z.string().openapi({ description: "The US state that issued the licence" }),
    licenseRecordId: z
      .string()
      .nullable()
      .openapi({ description: "The ifta_license compliance record; its number is the licence number" }),
    licenseNumber: z.string().nullable(),
    licenseExpiresOn: z.string().nullable(),
    notes: z.string().nullable(),
    createdBy: z.string(),
    updatedBy: z.string(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("IftaProfile");

const ProfileBody = z
  .object({
    baseJurisdiction: code.openapi({ description: "A US state in IFTA", example: "TN" }),
    licenseRecordId: idField.nullable().optional(),
    notes: multiLine(5000).nullable().optional(),
  })
  .strict();

const Line = z.object({
  jurisdiction: z.string(),
  miles: z.number(),
  exemptMiles: z.number().openapi({ description: "Of miles, those the jurisdiction does not tax" }),
  exemptReason: z.string().nullable(),
});

const LineIn = z
  .object({
    jurisdiction: code,
    miles,
    exemptMiles: miles.default(0),
    exemptReason: optionalLine(500).optional(),
  })
  .strict();

const Sheet = z
  .object({
    id: z.string(),
    truckId: z.string(),
    driverId: z.string().nullable(),
    startOn: z.string(),
    endOn: z.string(),
    origin: z.string().nullable(),
    destination: z.string().nullable(),
    route: z.string().nullable().openapi({ description: "Highways travelled" }),
    odometerStart: z.number().nullable(),
    odometerEnd: z.number().nullable(),
    odometerMiles: z.number().nullable().openapi({ description: "odometerEnd less odometerStart" }),
    miles: z.number().openapi({ description: "The lines' miles added up" }),
    exemptMiles: z.number(),
    lines: z.array(Line),
    notes: z.string().nullable(),
    archived: z.boolean(),
    createdBy: z.string(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("IftaTripSheet");

const sheetFields = {
  driverId: idField.nullable().optional(),
  startOn: day("The first day"),
  endOn: day("The last day; in the same quarter as startOn"),
  origin: optionalLine(200).optional(),
  destination: optionalLine(200).optional(),
  route: optionalLine(1000).optional(),
  odometerStart: z.number().min(0).max(10_000_000).nullable().optional(),
  odometerEnd: z.number().min(0).max(10_000_000).nullable().optional(),
  notes: multiLine(5000).nullable().optional(),
  lines: z.array(LineIn).min(1).max(70),
  archived: z.boolean().optional(),
};
const SheetCreate = z
  .object({ truckId: idField, ...sheetFields })
  .strict()
  .openapi("IftaTripSheetCreate");
const SheetPatch = z
  .object({
    ...sheetFields,
    startOn: sheetFields.startOn.optional(),
    endOn: sheetFields.endOn.optional(),
    lines: sheetFields.lines.optional(),
  })
  .strict()
  .openapi("IftaTripSheetPatch");

const SheetQuery = listParamsSchema.extend({
  truckId: idField.optional(),
  from: day("Sheets ending on or after").optional(),
  to: day("Sheets starting on or before").optional(),
  archived: z.enum(["false", "true", "any"]).default("false"),
});

const Range = z.object({ from: day("From"), to: day("To, inclusive") });
const DistanceQuery = Range.extend({ truckId: idField.optional() });

const JurisdictionMiles_ = z
  .object({
    truckId: z.string(),
    jurisdiction: z.string(),
    member: z
      .boolean()
      .openapi({ description: "An IFTA member (taxed); miles elsewhere count only toward MPG" }),
    miles: z.number(),
    exemptMiles: z.number(),
    taxableMiles: z.number(),
    estimatedMiles: z.number().openapi({
      description:
        "Of miles, across a GPS gap: the split between jurisdictions (and without odometer readings the total) is a straight-line guess",
    }),
    gpsMiles: z.number(),
    tripSheetMiles: z.number(),
    coverage: z.enum(["own", "carrier", "none"]).openapi({
      description: "The truck's iftaCoverage now: only own trucks' miles go on the fleet's return",
    }),
  })
  .openapi("IftaJurisdictionMiles");

const Crossing = z.object({
  at: z.string().datetime().nullable().openapi({ description: "Shown with positions:read" }),
  from: z.string(),
  to: z.string(),
  odometer: z.number().nullable(),
  estimated: z.boolean().openapi({ description: "Placed across a GPS gap" }),
  lat: z.number().nullable().openapi({ description: "Shown with positions:read" }),
  lng: z.number().nullable(),
});

const TruckDay_ = z
  .object({
    day: z.string(),
    source: z
      .enum(["gps", "trip_sheet"])
      .openapi({ description: "trip_sheet: a trip sheet replaces this day" }),
    tripSheetId: z.string().nullable(),
    fixes: z.number().int(),
    gaps: z
      .number()
      .int()
      .openapi({ description: "Stretches of more than 10 minutes with no fix that moved" }),
    jumps: z.number().int().openapi({
      description:
        "Times the track jumped faster than a truck goes (two fixes agreeing on a far place) and restarted there; the jump counts no miles",
    }),
    miles: z.number(),
    estimatedMiles: z.number().openapi({
      description:
        "Of miles, across gaps: the split between jurisdictions, and without odometer readings the total, is a straight-line guess",
    }),
    odometerMiles: z.number().openapi({ description: "Of miles, taken from odometer readings" }),
    odometerStart: z.number().nullable(),
    odometerEnd: z.number().nullable(),
    firstFixAt: z.string().datetime().nullable().openapi({ description: "Shown with positions:read" }),
    lastFixAt: z.string().datetime().nullable().openapi({ description: "Shown with positions:read" }),
    jurisdictions: z.array(
      z.object({ jurisdiction: z.string(), miles: z.number(), estimatedMiles: z.number() }),
    ),
    crossings: z.array(Crossing),
  })
  .openapi("IftaTruckDay");

const Id = z.object({ id: z.string() });

// ---- routes ----

const R = SCOPE.iftaRead;
const W = SCOPE.iftaWrite;
const scoped = (scope: Scope) => ({ kind: "scoped", scopes: [scope] }) as const;
const route = <T extends Parameters<typeof createRoute>[0]>(r: T, scope: Scope) =>
  classifyRoute(createRoute({ tags: ["ifta"], ...r, middleware: [requireScope(scope)] }), scoped(scope));
const rangeProblem = problemResponse(`A bad date or a range over ${MAX_RECOMPUTE_DAYS} days (validation)`);

const profileGet = route(
  {
    method: "get",
    path: "/v1/ifta/profile",
    operationId: "ifta.profile.get",
    summary: "The fleet's IFTA set-up",
    responses: {
      200: { description: "The profile", content: json(Profile) },
      404: problemResponse("IFTA is not set up (not-found)"),
    },
  },
  R,
);
const profilePut = route(
  {
    method: "put",
    path: "/v1/ifta/profile",
    operationId: "ifta.profile.put",
    summary: "Set up IFTA, or change the set-up",
    description:
      "Turns IFTA on for the fleet: miles per jurisdiction are worked out hourly from positions, and the positions " +
      "of trucks reported in the fleet's own return (iftaCoverage own) are kept for the IFTA record period whatever " +
      `POSITION_RETENTION_DAYS says. ${IDEMPOTENT}`,
    request: { body: { content: json(ProfileBody), required: true } },
    responses: {
      200: { description: "The profile", content: json(Profile) },
      400: problemResponse("validation"),
      409: problemResponse("ifta-state, or idempotency-in-progress"),
      ...keyResponses,
      422: problemResponse("No such IFTA licence record (link-unavailable)"),
    },
  },
  W,
);
const distanceGet = route(
  {
    method: "get",
    path: "/v1/ifta/distance",
    operationId: "ifta.distance",
    summary: "Miles per truck and jurisdiction",
    description:
      "GPS days in the range, except days a live trip sheet replaces, plus the live trip sheets that end in the range. " +
      "Miles are worked out hourly; a recompute redoes a range at once.",
    request: { query: DistanceQuery },
    responses: {
      200: { description: "Miles", content: json(z.object({ items: z.array(JurisdictionMiles_) })) },
      400: rangeProblem,
    },
  },
  R,
);
const daysGet = route(
  {
    method: "get",
    path: "/v1/ifta/trucks/{id}/days",
    operationId: "ifta.truckDays",
    summary: "A truck's GPS days: miles per jurisdiction, gaps and border crossings",
    request: { params: Id, query: Range },
    responses: {
      200: { description: "Days with positions", content: json(z.object({ items: z.array(TruckDay_) })) },
      400: rangeProblem,
    },
  },
  R,
);
const recompute = route(
  {
    method: "post",
    path: "/v1/ifta/distance/recompute",
    operationId: "ifta.distance.recompute",
    summary: "Work out GPS days again for a range",
    description:
      "Queues the ifta.distance job for the range (and one truck, if named): after positions were imported late, " +
      `or the fleet's time zone changed. ${IDEMPOTENT}`,
    request: { body: { content: json(DistanceQuery.strict()), required: true } },
    responses: {
      202: { description: "Queued", content: json(z.object({ from: z.string(), to: z.string() })) },
      400: rangeProblem,
      404: problemResponse("IFTA is not set up (not-found)"),
      409: problemResponse(
        `idempotency-in-progress, or ${MAX_QUEUED_RECOMPUTES} recomputes already waiting (ifta-state)`,
      ),
      ...keyResponses,
    },
  },
  W,
);
const sheetList = route(
  {
    method: "get",
    path: "/v1/ifta/trip-sheets",
    operationId: "ifta.tripSheets.list",
    summary: "List trip sheets",
    request: { query: SheetQuery },
    responses: {
      200: {
        description: "Trip sheets",
        content: json(z.object({ items: z.array(Sheet), nextCursor: z.string().nullable() })),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  },
  R,
);
const sheetGet = route(
  {
    method: "get",
    path: "/v1/ifta/trip-sheets/{id}",
    operationId: "ifta.tripSheets.get",
    summary: "Read a trip sheet",
    request: { params: Id },
    responses: { 200: { description: "The sheet", content: json(Sheet) }, 404: problemResponse("not-found") },
  },
  R,
);
const sheetCreate = route(
  {
    method: "post",
    path: "/v1/ifta/trip-sheets",
    operationId: "ifta.tripSheets.create",
    summary: "Record a trip sheet",
    description:
      "A distance record kept by hand: for the days it covers it replaces the truck's GPS days. It lies in one " +
      "quarter, names each jurisdiction once, and gives a reason for exempt miles. Two live sheets of one truck " +
      `never share a day (409 ifta-state). ${IDEMPOTENT}`,
    request: { body: { content: json(SheetCreate), required: true } },
    responses: {
      201: { description: "The sheet", content: json(Sheet) },
      400: problemResponse("validation"),
      409: problemResponse("ifta-state, or idempotency-in-progress"),
      ...keyResponses,
      422: problemResponse("No such truck or driver, or the truck is archived (link-unavailable)"),
    },
  },
  W,
);
const sheetPatch = route(
  {
    method: "patch",
    path: "/v1/ifta/trip-sheets/{id}",
    operationId: "ifta.tripSheets.update",
    summary: "Change a trip sheet",
    description: `Only the fields given change; lines replace the list. archived true takes it out of the miles. ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(SheetPatch), required: true } },
    responses: {
      200: { description: "The sheet", content: json(Sheet) },
      400: problemResponse("validation"),
      404: problemResponse("not-found"),
      409: problemResponse("ifta-state, or idempotency-in-progress"),
      ...keyResponses,
      422: problemResponse("No such driver (link-unavailable)"),
    },
  },
  W,
);

function checkRange(from: string, to: string) {
  if (from > to) throw badInput("to", "must be on or after from");
  if (daysFrom(from, to).length > MAX_RECOMPUTE_DAYS) {
    throw badInput("to", `at most ${MAX_RECOMPUTE_DAYS} days`);
  }
}

const noProfile = () => notFound("IFTA is not set up; PUT /v1/ifta/profile first");

type Line = {
  jurisdiction: string;
  miles: number;
  exemptMiles: number;
  exemptReason?: string | null | undefined;
};
const linesOf = (lines: Line[] | undefined): SheetLine[] | undefined =>
  lines?.map((l) => ({
    jurisdiction: l.jurisdiction,
    miles: l.miles,
    exemptMiles: l.exemptMiles,
    exemptReason: l.exemptReason ?? null,
  }));

export function mountIftaRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const run = async <T>(
    c: Context<PrincipalEnv>,
    method: string,
    status: 200 | 201 | 202,
    work: (tx: Tx, current: SignedIn) => Promise<T | undefined>,
    gone: () => Error,
  ): Promise<T> => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, W);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      method,
      c.req.path,
      async (tx, current) => {
        const out = await work(tx, current);
        if (out === undefined) throw gone();
        return { status, body: out };
      },
      authority.config,
      authority.current,
    );
    return body as T;
  };

  app.openapi(profileGet, async (c) => {
    const row = await findProfile(deps.db);
    if (!row) throw noProfile();
    return c.json(presentIftaProfile(caller(c), row) as z.infer<typeof Profile>, 200);
  });

  app.openapi(profilePut, async (c) => {
    const input = c.req.valid("json");
    const body = await run(
      c,
      "PUT",
      200,
      async (tx, current) => presentIftaProfile(current, await putProfile(tx, current, input)),
      noProfile,
    );
    return c.json(body as z.infer<typeof Profile>, 200);
  });

  app.openapi(distanceGet, async (c) => {
    const q = c.req.valid("query");
    checkRange(q.from, q.to);
    const truckId = q.truckId === undefined ? undefined : idOf(q.truckId);
    const rows =
      truckId === null
        ? []
        : await deps.db.transaction((tx) =>
            distanceFor(tx, q.from, q.to, truckId === undefined ? undefined : [truckId]),
          );
    return c.json({ items: presentDistance(caller(c), rows) }, 200);
  });

  app.openapi(daysGet, async (c) => {
    const q = c.req.valid("query");
    checkRange(q.from, q.to);
    const id = idOf(c.req.valid("param").id);
    const days = id ? await deps.db.transaction((tx) => truckDays(tx, id, q.from, q.to)) : [];
    return c.json({ items: presentTruckDays(caller(c), days) }, 200);
  });

  app.openapi(recompute, async (c) => {
    const input = c.req.valid("json");
    checkRange(input.from, input.to);
    const body = await run(
      c,
      "POST",
      202,
      async (tx) => {
        if (!(await findProfile(tx))) return undefined;
        if ((await queuedRecomputes(tx)) >= MAX_QUEUED_RECOMPUTES)
          throw iftaState(
            `${MAX_QUEUED_RECOMPUTES} recomputes are already waiting; try again when they finish`,
          );
        await queueIftaDistance(tx, {
          from: input.from,
          to: input.to,
          ...(input.truckId ? { truckId: input.truckId } : {}),
        });
        return { from: input.from, to: input.to };
      },
      noProfile,
    );
    deps.jobs?.wake();
    return c.json(body, 202);
  });

  app.openapi(sheetList, async (c) => {
    const q = c.req.valid("query");
    const rows = await deps.db.transaction((tx) =>
      listSheets(tx, {
        limit: q.limit,
        ...(q.cursor ? { after: decodeIdCursor(q.cursor).id } : {}),
        truckId:
          q.truckId === undefined ? undefined : (idOf(q.truckId) ?? "00000000-0000-0000-0000-000000000000"),
        from: q.from,
        to: q.to,
        archived: q.archived === "any" ? undefined : q.archived === "true",
      }),
    );
    const { items, nextCursor } = page(rows, q.limit, (r) => ({ id: r.id }));
    const p = caller(c);
    return c.json(
      { items: items.map((r) => presentTripSheet(p, r) as z.infer<typeof Sheet>), nextCursor },
      200,
    );
  });

  app.openapi(sheetGet, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findSheet(deps.db, id) : undefined;
    if (!row) throw noSuchSheet();
    return c.json(presentTripSheet(caller(c), row) as z.infer<typeof Sheet>, 200);
  });

  app.openapi(sheetCreate, async (c) => {
    const input = c.req.valid("json");
    const body = await run(
      c,
      "POST",
      201,
      async (tx, current) =>
        presentTripSheet(
          current,
          await createSheet(tx, current, {
            ...input,
            truckId: input.truckId,
            lines: linesOf(input.lines) as SheetLine[],
          }),
        ),
      noSuchSheet,
    );
    return c.json(body as z.infer<typeof Sheet>, 201);
  });

  app.openapi(sheetPatch, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const body = await run(
      c,
      "PATCH",
      200,
      async (tx, current) => {
        if (id === null) return undefined;
        const row = await updateSheet(tx, current, id, { ...input, lines: linesOf(input.lines) });
        return row ? presentTripSheet(current, row) : undefined;
      },
      noSuchSheet,
    );
    return c.json(body as z.infer<typeof Sheet>, 200);
  });
}
