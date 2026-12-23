import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { groupBy } from "../accounting/bankSuggest.js";
import { currentAuthority } from "../core/auth/authority.js";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { covers, SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { TIP_ANSWERS, TIP_SOURCES, TIP_TOPIC_NAMES, TIP_TOPICS, TIP_VERDICTS } from "../db/schema/index.js";
import { caller, IDEMPOTENT, idField, idOf, keyResponses } from "../fleet/http.js";
import { multiLine, problemResponse, singleLine } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page } from "../http/pagination.js";
import { forbidden, insufficientScope, notFound } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { isCrew, isTipOffice, presentTip, reachesStops } from "../policy/facilityTips.js";
import { canReadTrip, tripFieldMask } from "../policy/trips.js";
import { findTrip, type TripStopRecord } from "../trips/store.js";
import {
  assertBeenThere,
  createTip,
  findTip,
  listTips,
  mayStillChange,
  shownTips,
  TIPS_PER_HOUR,
  TIPS_SHOWN,
  type TipRecord,
  tellerOf,
  tipsAt,
  updateTip,
  voteOnTip,
} from "./store.js";

// Tips about facilities over HTTP: a driver reads, leaves and votes on them
// through the stops of their own trip; the office works with them all.

const ANSWERS = TIP_TOPIC_NAMES.map((t) => {
  const { answers } = TIP_TOPICS[t];
  return `${t}: ${answers.length ? answers.join(", ") : "none, text only"}`;
}).join(". ");

const Place = z.object({ lat: z.number(), lng: z.number() }).openapi("FacilityTipPlace");
const Tip = z
  .object({
    id: z.string(),
    facilityId: z.string(),
    topic: z.enum(TIP_TOPIC_NAMES),
    answer: z
      .enum(TIP_ANSWERS)
      .nullable()
      .openapi({ description: `The quick answer, by topic. ${ANSWERS}` }),
    text: z.string().nullable(),
    place: Place.nullable().openapi({ description: "The spot it is about, such as the gate" }),
    photoIds: z.array(z.string()).openapi({
      description: "Documents (type photo) to read with GET /v1/documents/{id}/pages/{page}/content",
    }),
    source: z
      .enum(TIP_SOURCES)
      .openapi({ description: "Left by a driver (or a truck's tablet) or the office" }),
    mine: z.boolean().openapi({ description: "The caller left it" }),
    canChange: z.boolean().openapi({ description: "The caller may reword or withdraw it now" }),
    myVote: z.enum(TIP_VERDICTS).nullable().openapi({ description: "What the caller last said of it" }),
    status: z.enum(["current", "disputed", "outdated"]).openapi({
      description:
        "current: nobody doubts it. disputed: see doubts; check before relying on it. outdated: two people since it " +
        "was last confirmed, or the one who left it while nobody else vouches for it, say it is no longer so. A hazard is never outdated by " +
        "votes, only disputed",
    }),
    doubts: z.array(z.enum(["reported", "conflicting", "moved"])).openapi({
      description:
        "reported: someone says it is out of date. conflicting: another tip gives a different answer. moved: the " +
        "facility's address changed since",
    }),
    confirmations: z.number().int().openapi({ description: "Other people who say it is right" }),
    reports: z.number().int().openapi({ description: "People who say it is out of date" }),
    lastConfirmedAt: z
      .string()
      .datetime()
      .openapi({ description: "When someone last vouched for it: its age, for a driver" }),
    checkedAt: z.string().datetime().nullable().openapi({ description: "When the office last checked it" }),
    createdAt: z.string().datetime(),
    facilityName: z
      .string()
      .optional()
      .openapi({ description: "This and what follows: with facilities:read" }),
    needsReview: z.boolean().optional().openapi({
      description: "It is disputed or outdated, or a hazard the office has not checked",
    }),
    tripId: z.string().nullable().optional(),
    driverId: z.string().nullable().optional(),
    createdBy: z.string().optional(),
    onBehalfOf: z.array(z.string()).nullable().optional().openapi({
      description: "A truck device's tip: the drivers seated then",
    }),
    checkedBy: z.string().nullable().optional(),
    hidden: z.object({ reason: z.string(), at: z.string().datetime(), by: z.string() }).nullable().optional(),
    votes: z
      .array(
        z.object({
          verdict: z.enum(TIP_VERDICTS),
          note: z.string().nullable(),
          at: z.string().datetime(),
          counts: z.boolean().openapi({
            description:
              "false: said before the tip was last written or checked, or that person said otherwise since",
          }),
          driverId: z.string().nullable(),
          createdBy: z.string(),
          onBehalfOf: z.array(z.string()).nullable(),
          tripId: z.string().nullable(),
        }),
      )
      .optional(),
    updatedAt: z.string().datetime().optional(),
  })
  .openapi("FacilityTip");

const shapes = {
  topic: z.enum(TIP_TOPIC_NAMES).openapi({
    description:
      "hazard: something dangerous, such as a low wire or a gate trucks can't use; it is shown first, told to the " +
      "office and to every driver on the way there",
  }),
  answer: z
    .enum(TIP_ANSWERS)
    .nullable()
    .openapi({ description: `By topic. ${ANSWERS}` }),
  text: multiLine(1000).nullable().openapi({ description: "Read by every driver sent there" }),
  place: z
    .object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) })
    .strict()
    .nullable()
    .openapi({ description: "The spot it is about, such as the gate" }),
};
const content = {
  topic: shapes.topic,
  answer: shapes.answer.optional(),
  text: shapes.text.optional(),
  place: shapes.place.optional(),
};
const CreateBody = z.object(content).strict().openapi("FacilityTipCreate");
const OfficeCreateBody = z
  .object({ facilityId: idField, ...content })
  .strict()
  .openapi("FacilityTipOfficeCreate");
const VoteBody = z
  .object({
    verdict: z
      .enum(TIP_VERDICTS)
      .openapi({ description: "confirm: still so. outdated: wrong, or no longer so" }),
    note: singleLine(300).optional().openapi({ description: "What is different, for the office only" }),
  })
  .strict()
  .openapi("FacilityTipVote");
const PatchBody = z
  .object({
    topic: shapes.topic.optional().openapi({ description: "facilities:write only" }),
    answer: content.answer,
    text: content.text,
    place: content.place,
    checked: z.literal(true).optional().openapi({
      description: "The office vouches for it as it is: earlier votes no longer count. facilities:write only",
    }),
    hidden: z.boolean().optional().openapi({
      description: "true takes it from drivers; false brings it back (facilities:write only)",
    }),
    hiddenReason: singleLine(300).optional().openapi({
      description: "Why; required with facilities:write",
    }),
  })
  .strict()
  .openapi("FacilityTipPatch");

const TripTips = z
  .object({
    items: z.array(
      z.object({
        facilityId: z.string(),
        facilityName: z.string(),
        stopIds: z.array(z.string()).openapi({ description: "The trip's stops there, in order" }),
        tips: z.array(Tip).openapi({
          description: `Hazards first, then current before disputed before outdated, by topic; at most ${TIPS_SHOWN}`,
        }),
      }),
    ),
  })
  .openapi("TripTips");

const flag = z
  .enum(["true", "false"])
  .transform((v) => v === "true")
  .optional();
const ListQuery = listParamsSchema.extend({
  facilityId: idField.optional(),
  topic: z.enum(TIP_TOPIC_NAMES).optional(),
  hidden: flag.openapi({ description: "true: only hidden tips, which are left out otherwise" }),
  needsReview: z.literal("true").optional().openapi({ description: "Only tips that wait for the office" }),
});

const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const scoped = (...scopes: Scope[]) => ({ kind: "scoped", scopes }) as const;
const stopReads = [SCOPE.stopsRead, SCOPE.stopsReadSelf] as const;
const stopWrites = [SCOPE.stopsWrite, SCOPE.stopsWriteSelf] as const;
const changes = [SCOPE.facilitiesWrite, SCOPE.stopsWriteSelf] as const;
const TripId = z.object({ id: z.string() });
const StopId = TripId.extend({ stopId: z.string() });
const noTrip = "No such trip or stop, or not the caller's trip (not-found)";
const notCrew = problemResponse(
  "Someone other than the trip's driver or truck, without facilities:write (insufficient_scope)",
);
const state = problemResponse(
  "The trip was never dispatched, skipped the stop, or was there over 30 days ago (tip-state), or idempotency-in-progress",
);
const flood = problemResponse(
  `The caller left ${TIPS_PER_HOUR} tips and votes in the last hour, or made too many writes (too-many-requests)`,
);

const tripTipsRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/trips/{id}/tips",
    tags: ["facility tips"],
    operationId: "trips.tips",
    summary: "Read what drivers say of the places a trip goes to",
    description:
      "For whoever reads the trip's stops: drivers on their own trips, a truck device on its truck's. Who left a " +
      "tip is shown only with facilities:read. Facilities with no tips are listed with none.",
    middleware: [requireScope(...stopReads)],
    request: { params: TripId },
    responses: {
      200: { description: "Tips by facility, in the order of the stops", content: json(TripTips) },
      404: problemResponse("No such trip, or its stops are not the caller's to read (not-found)"),
    },
  }),
  scoped(...stopReads),
);

const leaveRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/trips/{id}/stops/{stopId}/tips",
    tags: ["facility tips"],
    operationId: "trips.leaveTip",
    summary: "Leave a tip about a stop's facility for the drivers after you",
    description:
      "Give an answer, a text, a place, or several. An answer alone that is already there confirms that tip, and " +
      "a different answer from the same person takes their old one back. Add a photo after: POST /v1/documents " +
      `with type photo and the link {kind: facilityTip, id}. ${IDEMPOTENT}`,
    middleware: [requireScope(...stopWrites)],
    request: { params: StopId, body: { content: json(CreateBody), required: true } },
    responses: {
      200: { description: "The tip already there, now confirmed", content: json(Tip) },
      201: { description: "The new tip", content: json(Tip) },
      400: problemResponse("An invalid field, or an answer the topic does not take (validation)"),
      403: notCrew,
      404: problemResponse(noTrip),
      409: state,
      429: flood,
      ...keyResponses,
    },
  }),
  scoped(...stopWrites),
);

const voteRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/trips/{id}/stops/{stopId}/tips/{tipId}/votes",
    tags: ["facility tips"],
    operationId: "trips.voteOnTip",
    summary: "Confirm a tip about a stop's facility, or say it is out of date",
    description: `A person's last vote counts; the same one again within a day changes nothing, unless someone disagreed or the facility moved since. ${IDEMPOTENT}`,
    middleware: [requireScope(...stopWrites)],
    request: {
      params: StopId.extend({ tipId: z.string() }),
      body: { content: json(VoteBody), required: true },
    },
    responses: {
      200: { description: "The tip as it stands now", content: json(Tip) },
      400: problemResponse("An invalid field (validation)"),
      403: notCrew,
      404: problemResponse(`${noTrip}; or no such tip there`),
      409: state,
      429: flood,
      ...keyResponses,
    },
  }),
  scoped(...stopWrites),
);

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/facility-tips",
    tags: ["facility tips"],
    operationId: "facilityTips.list",
    summary: "List tips, oldest first",
    middleware: [requireScope(SCOPE.facilitiesRead)],
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Tips",
        content: json(z.object({ items: z.array(Tip), nextCursor: z.string().nullable() })),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  }),
  scoped(SCOPE.facilitiesRead),
);

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/facility-tips/{id}",
    tags: ["facility tips"],
    operationId: "facilityTips.get",
    summary: "Read one tip",
    middleware: [requireScope(SCOPE.facilitiesRead)],
    request: { params: TripId },
    responses: {
      200: { description: "The tip", content: json(Tip) },
      404: problemResponse("No such tip (not-found)"),
    },
  }),
  scoped(SCOPE.facilitiesRead),
);

const officeRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/facility-tips",
    tags: ["facility tips"],
    operationId: "facilityTips.create",
    summary: "Leave a tip from the office",
    description:
      "Counts as checked. An answer alone that is already there checks that tip (200). A facility's own " +
      `driverInstructions are the place for what the office tells every driver at length. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.facilitiesWrite)],
    request: { body: { content: json(OfficeCreateBody), required: true } },
    responses: {
      200: { description: "The tip already there, now confirmed", content: json(Tip) },
      201: { description: "The new tip", content: json(Tip) },
      400: problemResponse("An invalid field, or an answer the topic does not take (validation)"),
      404: problemResponse("No such facility (not-found)"),
      409: problemResponse("idempotency-in-progress"),
      ...keyResponses,
    },
  }),
  scoped(SCOPE.facilitiesWrite),
);

const patchRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/facility-tips/{id}",
    tags: ["facility tips"],
    operationId: "facilityTips.update",
    summary: "Correct, check, hide or restore a tip",
    description:
      "facilities:write changes any tip, and a correction counts as a check. The one who left a tip rewords it or " +
      "withdraws it (hidden: true) for 24 hours, until the office checks it (canChange). New words start with no " +
      `votes. A tip is never deleted. ${IDEMPOTENT}`,
    middleware: [requireScope(...changes)],
    request: { params: TripId, body: { content: json(PatchBody), required: true } },
    responses: {
      200: { description: "The tip as it is now", content: json(Tip) },
      400: problemResponse("An invalid field, or no hiddenReason (validation)"),
      403: problemResponse(
        "The caller left it but may no longer change it (forbidden), or a field that needs facilities:write (insufficient_scope)",
      ),
      404: problemResponse("No such tip, or not one the caller left (not-found)"),
      409: problemResponse("idempotency-in-progress"),
      ...keyResponses,
    },
  }),
  scoped(...changes),
);

type TipBody = z.infer<typeof Tip>;
const noSuchTip = () => notFound("Tip not found");
const placed = <T extends { place?: { lat: number; lng: number } | null | undefined }>({
  place,
  ...rest
}: T) => ({
  ...rest,
  ...(place === undefined ? {} : { lat: place?.lat ?? null, lng: place?.lng ?? null }),
});

export function mountFacilityTipRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const run = async (
    c: Context<PrincipalEnv>,
    method: string,
    scopes: readonly [Scope, ...Scope[]],
    work: (tx: Tx, current: SignedIn) => Promise<{ status: number; tip: TipRecord } | undefined>,
  ) => {
    const out = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      caller(c),
      method,
      c.req.path,
      async (tx, current) => {
        const done = await work(tx, current);
        if (!done) throw noSuchTip();
        const { person } = await tellerOf(tx, current);
        return { status: done.status, body: presentTip(current, done.tip, person) };
      },
      { isolationLevel: "read committed" },
      async (tx: Tx) => {
        const current = await currentAuthority(tx, deps.builtin, caller(c));
        if (!scopes.some((s) => covers(current.scopes, s))) {
          throw insufficientScope(scopes[0], c.get("scopePrefix"), scopes.slice(1));
        }
        return current;
      },
    );
    deps.jobs?.wake();
    return { status: out.status as 200 | 201, body: out.body as TipBody };
  };

  // The stop, for a caller who may tell of it, and as whom.
  const stopFor = async (c: Context<PrincipalEnv>, tx: Tx, current: SignedIn) => {
    const tripId = idOf(c.req.param("id") ?? "");
    const stopId = idOf(c.req.param("stopId") ?? "");
    const row = tripId ? await findTrip(tx, tripId) : undefined;
    const stop = row?.stops.find((s) => s.id === stopId);
    if (!row || !stop || !reachesStops(current, row)) throw notFound("Trip or stop not found");
    const crew = isCrew(current, row);
    if (!crew && !isTipOffice(current)) throw insufficientScope(SCOPE.facilitiesWrite, c.get("scopePrefix"));
    assertBeenThere(row, stop, new Date());
    return { tripId: row.id, facilityId: stop.place.id, source: crew ? "crew" : "office" } as const;
  };

  app.openapi(tripTipsRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findTrip(deps.db, id) : undefined;
    if (!row || !canReadTrip(p, row) || !tripFieldMask(p, row, true).has("stops")) {
      throw notFound("Trip not found");
    }
    const places = groupBy(row.stops, (s: TripStopRecord) => s.place.id);
    const byPlace = groupBy(await tipsAt(deps.db, [...places.keys()]), (t) => t.facilityId);
    const { person } = await tellerOf(deps.db, p);
    const items = [...places].map(([facilityId, stops]) => ({
      facilityId,
      facilityName: stops[0]?.place.name ?? "",
      stopIds: stops.map((s) => s.id),
      tips: shownTips(byPlace.get(facilityId) ?? [])
        .slice(0, TIPS_SHOWN)
        .map((t) => presentTip(p, t, person) as TipBody),
    }));
    return c.json({ items }, 200);
  });

  app.openapi(leaveRoute, async (c) => {
    const input = c.req.valid("json");
    const { status, body } = await run(c, "POST", stopWrites, async (tx, current) => {
      const at = await stopFor(c, tx, current);
      const done = await createTip(tx, current, { ...placed(input), ...at });
      return done && { status: done.created ? 201 : 200, tip: done.tip };
    });
    return c.json(body, status);
  });

  app.openapi(voteRoute, async (c) => {
    const said = c.req.valid("json");
    const tipId = idOf(c.req.valid("param").tipId);
    const { body } = await run(c, "POST", stopWrites, async (tx, current) => {
      const at = await stopFor(c, tx, current);
      const tip = tipId ? await voteOnTip(tx, current, { ...at, tipId }, said) : undefined;
      return tip && { status: 200, tip };
    });
    return c.json(body, 200);
  });

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const { cursor, needsReview, ...q } = c.req.valid("query");
    const rows = await listTips(deps.db, {
      ...q,
      ...(needsReview ? { needsReview: true } : {}),
      ...(cursor ? { after: decodeIdCursor(cursor).id } : {}),
    });
    const { items, nextCursor } = page(rows, q.limit, (row) => ({ id: row.id }));
    const { person } = await tellerOf(deps.db, p);
    return c.json({ items: items.map((t) => presentTip(p, t, person) as TipBody), nextCursor }, 200);
  });

  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const tip = id ? await findTip(deps.db, id) : undefined;
    if (!tip) throw noSuchTip();
    return c.json(presentTip(p, tip, (await tellerOf(deps.db, p)).person) as TipBody, 200);
  });

  app.openapi(officeRoute, async (c) => {
    const input = c.req.valid("json");
    const { status, body } = await run(c, "POST", [SCOPE.facilitiesWrite], async (tx, current) => {
      const done = await createTip(tx, current, { ...placed(input), tripId: null, source: "office" });
      if (!done) throw notFound("Facility not found");
      return { status: done.created ? 201 : 200, tip: done.tip };
    });
    return c.json(body, status);
  });

  app.openapi(patchRoute, async (c) => {
    const patch = c.req.valid("json");
    const id = idOf(c.req.valid("param").id);
    const { body } = await run(c, "PATCH", changes, async (tx, current) => {
      const office = isTipOffice(current);
      const { person } = await tellerOf(tx, current);
      if (!office && (patch.topic || patch.checked || patch.hidden === false)) {
        throw insufficientScope(SCOPE.facilitiesWrite, c.get("scopePrefix"));
      }
      const tip = id
        ? await updateTip(tx, current, id, placed(patch), office, (was) => {
            if (office) return;
            // Someone else's is not there, for a caller who can't open tips.
            if (!presentTip(current, was, person).mine) throw noSuchTip();
            if (!mayStillChange(was, person)) {
              throw forbidden("Only for 24 hours after leaving it, and until the office checks or hides it");
            }
          })
        : undefined;
      return tip && { status: 200, tip };
    });
    return c.json(body, 200);
  });
}
