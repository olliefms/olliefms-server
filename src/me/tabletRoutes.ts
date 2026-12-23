import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { reportHealth } from "../core/auth/devices.js";
import {
  type DevicePrincipal,
  type PrincipalEnv,
  requireScope,
  type SignedIn,
} from "../core/auth/principal.js";
import { SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { serveStream } from "../events/sse.js";
import { caller } from "../fleet/http.js";
import { problemResponse, singleLine } from "../http/fields.js";
import { forbidden } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { changesSource, versionsFor } from "./changes.js";

// What only a truck's tablet asks of /v1/me: whether something it shows has
// changed, and telling the office how the tablet itself is doing
// (docs/operations/truck-tablets.md).

const route = <T extends Parameters<typeof createRoute>[0]>(r: T, scope: Scope) =>
  classifyRoute(createRoute({ tags: ["me"], ...r, middleware: [requireScope(scope)] }), {
    kind: "scoped",
    scopes: [scope],
  });

const version = (what: string) => z.string().nullable().openapi({ description: what });
const Versions = z
  .object({
    trip: version(
      "The truck's trips not yet completed, their crew, trailers, stops, loads, facilities and origin; null while the tablet may not see trips. Read GET /v1/trips again",
    ),
    tips: version(
      "What drivers say of the stops of those trips; null as for trip. Read GET /v1/trips/{id}/tips again",
    ),
    choices: version("Its settings. Read GET /v1/me again"),
    crew: version("The drivers seated, the truck's number and the time zone. Read GET /v1/me again"),
    equipment: version(
      "The truck and the trailers hooked, their open defects and, once a day, the maintenance due. Read GET /v1/me/equipment again, and GET /v1/me/inspections/form where the tablet does inspections",
    ),
    brand: version("The company's name, logo and color. Read GET /v1/me again"),
  })
  .openapi("TabletVersions", {
    description:
      "Short versions of what a tablet shows. Compare each with the one you kept: when it differs, read that part " +
      "again. They mean nothing else, and cover nothing else: the permit book, check calls, hours, scale tickets and " +
      "documents have none, so read those when their screen opens.",
  });

const notDevice = problemResponse("Not a truck's tablet (forbidden)");

const versionsRoute = route(
  {
    method: "get",
    path: "/v1/me/changes",
    operationId: "me.changes",
    summary: "Whether anything the tablet shows has changed",
    description: "For a truck device. The stream sends the same as it changes.",
    responses: {
      200: { description: "The versions now", content: { "application/json": { schema: Versions } } },
      403: notDevice,
    },
  },
  SCOPE.meRead,
);

const streamRoute = route(
  {
    method: "get",
    path: "/v1/me/changes/stream",
    operationId: "me.changesStream",
    summary: "Told as something the tablet shows changes",
    description:
      "For a truck device. Server-sent events named versions, whose data is TabletVersions: one as the stream " +
      "opens, then one each time a version differs, a trip's within about a second and settings' and the brand's " +
      "within 20. Reconnecting sends them all again, so nothing is missed and Last-Event-ID is not needed. The " +
      "stream ends when the bearer expires, or when a feature is switched off: connect again. " +
      "A tablet has one of these at a time: a new one ends the last.",
    responses: {
      200: { description: "Server-sent events", content: { "text/event-stream": { schema: z.string() } } },
      403: notDevice,
      429: problemResponse(
        "The caller has too many streams open on this server (too-many-streams): ask GET /v1/me/changes instead",
      ),
    },
  },
  SCOPE.meRead,
);

const Health = z
  .object({
    batteryPercent: z.number().int().min(0).max(100).nullable().optional(),
    onPower: z.boolean().nullable().optional().openapi({ description: "On a charger or the mount's power" }),
    appVersion: singleLine(40),
    osVersion: singleLine(40).nullable().optional().openapi({ example: "Android 16" }),
    unsent: z.number().int().min(0).max(1_000_000).optional().openapi({
      description: "Things saved on the tablet that the server has not had yet",
    }),
  })
  .strict()
  .openapi("TabletHealth");

const healthRoute = route(
  {
    method: "put",
    path: "/v1/me/health",
    operationId: "me.reportHealth",
    summary: "How the tablet is doing",
    description:
      "For a truck device. Replaces its last report, which the office sees on the device (GET /v1/devices). Send it " +
      "about every 5 minutes, and when power is connected or lost. Only the last one is kept.",
    request: { body: { required: true, content: { "application/json": { schema: Health } } } },
    responses: {
      204: { description: "Noted" },
      403: notDevice,
      400: problemResponse("A bad body (validation)"),
    },
  },
  SCOPE.positionsWriteSelf,
);

function tablet(p: SignedIn): DevicePrincipal {
  if (p.kind !== "device") throw forbidden("Only a truck's tablet has this");
  return p;
}

export function mountTabletMeRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(versionsRoute, async (c) => {
    const { versions } = await versionsFor(deps.db, tablet(caller(c)));
    return c.json(versions, 200, { "cache-control": "no-store" });
  });

  app.openapi(streamRoute, async (c) => {
    const p = tablet(caller(c));
    return serveStream(c, deps, () => changesSource(deps, p));
  });

  app.openapi(healthRoute, async (c) => {
    const p = tablet(caller(c));
    const h = c.req.valid("json");
    await reportHealth(deps.db, p.deviceId, {
      batteryPercent: h.batteryPercent ?? null,
      onPower: h.onPower ?? null,
      appVersion: h.appVersion,
      osVersion: h.osVersion ?? null,
      unsent: h.unsent ?? null,
    });
    return c.body(null, 204);
  });
}
