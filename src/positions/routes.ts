import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { type PrincipalEnv, requireScope } from "../core/auth/principal.js";
import { reachOf } from "../core/auth/reach.js";
import { SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { POSITION_SOURCES } from "../db/schema/index.js";
import { DEMO_POSITIONS_PER_HOUR, isDemoCompany } from "../demo/codes.js";
import { authorityFor, caller, idField, keyResponses } from "../fleet/http.js";
import { placeNearAgain } from "../geocoding/places.js";
import { problemResponse } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeCursor, encodeCursor } from "../http/pagination.js";
import { insufficientScope, Problem } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { canReadPositions, positionWriteAs, presentPosition } from "../policy/positions.js";
import { queueGeofenceChecks } from "./geofence.js";
import { latestOnOwnTrips, latestTruckPositions, listPositions, recordPositions } from "./store.js";

// Positions over HTTP: send a batch, read a truck's or driver's history, and
// read every truck's latest point. Nothing here writes an event.

const MAX_BATCH = 1000;
// How far ahead of the server's clock a point may be (device clocks drift).
const FUTURE_SLACK_MS = 15 * 60_000;

const Position = z
  .object({
    id: z.string(),
    truckId: z.string().nullable(),
    driverId: z.string().nullable(),
    recordedAt: z.string().datetime(),
    receivedAt: z.string().datetime(),
    lat: z.number(),
    lng: z.number(),
    accuracyMeters: z.number().nullable(),
    headingDegrees: z.number().nullable(),
    speedMph: z.number().nullable(),
    odometerMiles: z.number().nullable(),
    source: z.enum(POSITION_SOURCES).openapi({
      description:
        "device: a truck device; driver: a driver's own app; integration: a telematics service account",
    }),
  })
  .openapi("Position");

const PointIn = z
  .object({
    recordedAt: z.string().datetime({ offset: true }).openapi({
      description: "When the point was taken; not more than 15 minutes ahead of the server",
    }),
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    accuracyMeters: z.number().min(0).max(100_000).nullable().optional(),
    headingDegrees: z.number().min(0).lt(360).nullable().optional(),
    speedMph: z.number().min(0).max(200).nullable().optional(),
    odometerMiles: z.number().min(0).max(99_999_999).nullable().optional(),
    truckId: idField.optional().openapi({ description: "positions:write only: the truck the point is for" }),
    driverId: idField
      .optional()
      .openapi({ description: "positions:write only: the driver the point is for" }),
  })
  .strict()
  .refine((p) => !(p.lat === 0 && p.lng === 0), { message: "0, 0 is not a position", path: ["lat"] });

const Batch = z
  .object({ positions: z.array(PointIn).min(1).max(MAX_BATCH) })
  .strict()
  .openapi("PositionBatch");

const HistoryQuery = z
  .object({
    truckId: idField.optional(),
    driverId: idField.optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    limit: z.coerce.number().int().min(1).max(1000).default(500),
    cursor: z.string().optional(),
  })
  .refine((q) => (q.truckId === undefined) !== (q.driverId === undefined), {
    message: "give truckId or driverId, not both",
    path: ["truckId"],
  });

const LatestQuery = z.object({ truckId: idField.optional().openapi({ description: "Only this truck" }) });

const scoped = (...scopes: Scope[]) => ({ kind: "scoped", scopes }) as const;
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

const sendRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/positions",
    tags: ["positions"],
    operationId: "positions.send",
    summary: "Send positions, up to 1,000 at a time",
    description:
      "positions:write:self sends the caller's own: a truck device's truck, or a driver's own position (with the " +
      "truck they were seated in then). positions:write (telematics service accounts) names truckId or driverId " +
      "on every point. A point the same sender already sent for the same recordedAt is ignored, so a batch can be " +
      "sent again safely; so is one within POSITION_MIN_INTERVAL_SECONDS (default 5) of another the sender has for " +
      "that truck or driver, and both count as duplicates. Older points than ones already held are kept. Points inside a trip's current stop's " +
      "geofence can record its arrival and departure a moment later (GEOFENCE).",
    middleware: [requireScope(SCOPE.positionsWrite, SCOPE.positionsWriteSelf)],
    request: { body: { content: json(Batch), required: true } },
    responses: {
      200: {
        description: "How many were stored, and how many were repeats or too close to another",
        content: json(z.object({ accepted: z.number().int(), duplicates: z.number().int() })),
      },
      400: problemResponse("An invalid point (validation)"),
      403: problemResponse("insufficient_scope"),
      409: problemResponse("No truck or driver has an id given (asset-unavailable, driver-unavailable)"),
      429: problemResponse(
        "A :self caller had POSITION_HOURLY_LIMIT points stored in the last hour, or too many writes (too-many-requests); wait Retry-After seconds and send the batch again",
      ),
      ...keyResponses,
      422: problemResponse(
        "A :self caller named a truck or driver, a caller with no driver profile or device, or a positions:write point naming neither (position-subject); or idempotency-mismatch",
      ),
    },
  }),
  scoped(SCOPE.positionsWrite, SCOPE.positionsWriteSelf),
);

const historyRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/positions",
    tags: ["positions"],
    operationId: "positions.list",
    summary: "A truck's or a driver's positions, oldest first",
    middleware: [requireScope(SCOPE.positionsRead)],
    request: { query: HistoryQuery },
    responses: {
      200: {
        description: "Positions",
        content: json(z.object({ items: z.array(Position), nextCursor: z.string().nullable() })),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  }),
  scoped(SCOPE.positionsRead),
);

const latestRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/positions/latest",
    tags: ["positions"],
    operationId: "positions.latest",
    summary: "The latest position of every active truck, or of the caller's own",
    description:
      "For a fleet map. A truck that never reported is left out. With positions:read:self, only the truck of the " +
      "caller's own trip (as driver or co-driver) while the trip is dispatched or in transit, and only a position " +
      "from since it was dispatched with this truck and these drivers, never one of another driver's phone; otherwise " +
      "the list is empty.",
    middleware: [requireScope(SCOPE.positionsRead, SCOPE.positionsReadSelf)],
    request: { query: LatestQuery },
    responses: {
      200: {
        description: "One entry per truck",
        content: json(
          z.object({
            items: z.array(
              z.object({
                truck: z.object({ id: z.string(), unitNumber: z.string() }),
                position: Position,
                near: z.string().nullable().openapi({
                  description:
                    'The town the truck is in or nearest to, such as "Jackson, TN"; null with none within 50 miles',
                }),
              }),
            ),
          }),
        ),
      },
    },
  }),
  scoped(SCOPE.positionsRead, SCOPE.positionsReadSelf),
);

const subjectProblem = (detail: string) =>
  new Problem(422, "position-subject", "Unprocessable Content", detail);

const cursorOf = (s: string) => {
  const c = decodeCursor<{ at?: unknown; id?: unknown }>(s);
  if (typeof c.at !== "string" || typeof c.id !== "number" || Number.isNaN(Date.parse(c.at))) {
    throw new Problem(400, "invalid-cursor", "Invalid Cursor", "The cursor could not be decoded");
  }
  return { at: new Date(c.at), id: c.id };
};

type PositionBody = z.infer<typeof Position>;

export function mountPositionRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(sendRoute, async (c) => {
    const p = caller(c);
    const { positions } = c.req.valid("json");
    const now = Date.now();
    for (const [i, point] of positions.entries()) {
      if (Date.parse(point.recordedAt) > now + FUTURE_SLACK_MS) {
        throw new Problem(
          400,
          "validation",
          "Bad Request",
          `positions[${i}].recordedAt: must not be in the future`,
        );
      }
    }
    const authority = authorityFor(deps, c, p, SCOPE.positionsWriteSelf);
    let queued = false;
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      "/v1/positions",
      async (tx, current) => {
        const names = positions.some((x) => x.truckId !== undefined || x.driverId !== undefined);
        const as = positionWriteAs(current, names);
        if ("deny" in as) {
          if (as.status === 403)
            throw insufficientScope(SCOPE.positionsWriteSelf, c.get("scopePrefix"), [SCOPE.positionsWrite]);
          throw subjectProblem(as.deny);
        }
        if (as.source === "integration" && positions.some((x) => !x.truckId && !x.driverId)) {
          throw subjectProblem("With positions:write every point names a truckId or a driverId");
        }
        const { hourlyLimit } = deps.config.positions;
        const limits = (await isDemoCompany(tx))
          ? {
              ...deps.config.positions,
              hourlyLimit: Math.min(hourlyLimit || DEMO_POSITIONS_PER_HOUR, DEMO_POSITIONS_PER_HOUR),
            }
          : deps.config.positions;
        const recorded = await recordPositions(
          tx,
          current,
          as.source,
          positions.map((x) => ({
            ...x,
            recordedAt: new Date(x.recordedAt),
            truckId: as.source === "integration" ? (x.truckId ?? null) : as.truckId,
            driverId: as.source === "integration" ? (x.driverId ?? null) : as.driverId,
          })),
          limits,
        );
        queued = await queueGeofenceChecks(tx, deps.config.positions, recorded);
        return { status: 200, body: { accepted: recorded.accepted, duplicates: recorded.duplicates } };
      },
      authority.config,
      authority.current,
    );
    if (queued) deps.jobs?.wake();
    return c.json(body as { accepted: number; duplicates: number }, 200);
  });

  app.openapi(historyRoute, async (c) => {
    const p = caller(c);
    const q = c.req.valid("query");
    const rows = await listPositions(deps.db, {
      limit: q.limit,
      truckId: q.truckId,
      driverId: q.driverId,
      from: q.from ? new Date(q.from) : undefined,
      to: q.to ? new Date(q.to) : undefined,
      after: q.cursor ? cursorOf(q.cursor) : undefined,
    });
    const items = rows.slice(0, q.limit);
    const last = items.at(-1);
    const nextCursor =
      rows.length > q.limit && last ? encodeCursor({ at: last.recordedAt.toISOString(), id: last.id }) : null;
    return c.json({ items: items.map((row) => presentPosition(p, row) as PositionBody), nextCursor }, 200);
  });

  app.openapi(latestRoute, async (c) => {
    const p = caller(c);
    const { truckId } = c.req.valid("query");
    if (!canReadPositions(p)) {
      const reach = reachOf(p, SCOPE.positionsRead);
      const driverId = reach.kind === "own" ? reach.driverProfileId : null;
      const own = driverId ? await latestOnOwnTrips(deps.db, driverId, truckId) : [];
      const items = own.map((r) => ({
        truck: r.truck,
        position: presentPosition(p, r.position, true) as PositionBody,
        near: placeNearAgain(r.position.lat, r.position.lng),
      }));
      return c.json({ items }, 200);
    }
    const rows = await latestTruckPositions(deps.db, truckId ? [truckId] : undefined);
    return c.json(
      {
        items: rows.map((r) => ({
          truck: { id: r.truck_id, unitNumber: r.unit_number },
          near: placeNearAgain(r.lat, r.lng),
          position: presentPosition(p, {
            id: r.id,
            truckId: r.truck_id,
            driverId: r.driver_id,
            recordedAt: r.recorded_at,
            receivedAt: r.received_at,
            lat: r.lat,
            lng: r.lng,
            accuracyMeters: r.accuracy_meters,
            headingDegrees: r.heading_degrees,
            speedMph: r.speed_mph,
            odometerMiles: r.odometer_miles,
            source: r.source,
          }) as PositionBody,
        })),
      },
      200,
    );
  });
}
