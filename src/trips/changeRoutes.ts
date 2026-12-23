import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { covers, SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { trip } from "../db/schema/index.js";
import { authorityFor, caller, idField, idOf } from "../fleet/http.js";
import { problemResponse } from "../http/fields.js";
import { notFound, Problem } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { toConfirmView } from "../policy/trips.js";
import { confirmPlan, waitingTrips } from "./plans.js";
import { planVersion, toConfirmShape } from "./routes.js";

// A driver reads what changed on their trips, the old beside the new, and says
// they know (docs/design/trip-changes.md). On a truck's tablet, for the
// drivers of the trips its truck has.

const TripChanges = z
  .object({
    items: z.array(
      z
        .object({
          tripId: z.string(),
          tripNumber: z.string(),
          driver: z.object({ id: z.string(), name: z.string() }).openapi({
            description: "Who is to confirm: the caller, or on a tablet a driver of the trip",
          }),
          version: z.number().int().openapi({ description: "What to send back to confirm all of this" }),
          ...toConfirmShape,
        })
        .openapi("TripToConfirm"),
    ),
  })
  .openapi("TripsToConfirm");
const answer = (description: string) => ({
  description,
  content: { "application/json": { schema: TripChanges } },
});

const route = <T extends Parameters<typeof createRoute>[0]>(r: T, scope: Scope) =>
  classifyRoute(createRoute({ tags: ["me"], ...r, middleware: [requireScope(scope)] }), {
    kind: "scoped",
    scopes: [scope],
  });

const listRoute = route(
  {
    method: "get",
    path: "/v1/me/trip-changes",
    operationId: "me.tripChanges",
    summary: "What changed on the caller's trips and waits for their confirmation",
    description:
      "One item for each trip and driver, by trip. Worked out from the version the driver last knew: several " +
      "changes are one item, and a change taken back is none. A trip canceled, taken back or given to another " +
      "driver is here too, for 7 days, though the caller may no longer be able to open it.",
    responses: { 200: answer("Trips to confirm; none for a caller who drives nothing") },
  },
  SCOPE.tripsReadSelf,
);

const confirmRoute = route(
  {
    method: "put",
    path: "/v1/me/trip-changes/{tripId}",
    operationId: "me.confirmTrip",
    summary: "Say the caller knows of a trip's changes",
    description:
      "Up to the version the driver was shown, so a change made meanwhile still waits: it comes back in the " +
      "answer. Safe to send late or again: an older version than one confirmed changes nothing. The office sees it.",
    request: {
      params: z.object({ tripId: z.string() }),
      body: {
        required: true,
        content: {
          "application/json": {
            schema: z
              .object({
                version: planVersion,
                driverId: idField.optional().openapi({
                  description:
                    "On a tablet: which driver tapped. Needed when the trip has two (validation); a person " +
                    "leaves it out",
                }),
              })
              .strict()
              .openapi("TripConfirm"),
          },
        },
      },
    },
    responses: {
      200: answer(
        "What still waits on this trip for the same driver; empty when they know it all, or without trips:read:self",
      ),
      400: problemResponse(
        "A version the trip has not reached, or a tablet that must say which driver (validation)",
      ),
      404: problemResponse("The trip was never sent to this driver, or is not this truck's (not-found)"),
    },
  },
  SCOPE.stopsWriteSelf,
);

type Waiting = Awaited<ReturnType<typeof waitingTrips>>;
// Only what the caller may read of the trip; the changes name the stops too.
const itemsOf = (p: SignedIn, trips: Waiting) =>
  (covers(p.scopes, SCOPE.tripsReadSelf) ? trips : []).flatMap((t) =>
    t.standings.flatMap((s) =>
      s.news
        ? [
            {
              tripId: t.id,
              tripNumber: t.tripNumber,
              driver: s.driver,
              version: s.version,
              ...toConfirmView(s.news),
              ...(covers(p.scopes, SCOPE.stopsReadSelf) ? {} : { changes: [] }),
            },
          ]
        : [],
    ),
  );

const ownOf = (p: SignedIn) =>
  p.kind === "device"
    ? { truckId: p.truckId }
    : p.driverProfileId
      ? { driverId: p.driverProfileId }
      : undefined;

const noTrip = () => notFound("Trip not found");

// Whose confirmation it is: a person's own; on a tablet the trip's one driver,
// or the one of a team it names. Never both from one tap: the other may be asleep.
async function confirmingDriver(tx: Tx, p: SignedIn, tripId: string, named: string | undefined) {
  if (p.kind !== "device") {
    if (!p.driverProfileId || (named && named !== p.driverProfileId)) throw noTrip();
    return p.driverProfileId;
  }
  const [t] = await tx
    .select({ truckId: trip.truckId, driverId: trip.driverId, coDriverId: trip.coDriverId })
    .from(trip)
    .where(eq(trip.id, tripId));
  if (!t || t.truckId !== p.truckId) throw noTrip();
  const crew = [t.driverId, t.coDriverId].filter((d): d is string => d !== null);
  if (named) {
    if (!crew.includes(named)) throw noTrip();
    return named;
  }
  const [only] = crew;
  if (!only) throw noTrip();
  if (crew.length > 1)
    throw new Problem(400, "validation", "Bad Request", "driverId: the trip has two drivers; say which one");
  return only;
}

export function mountTripChangeRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(listRoute, async (c) => {
    const of = ownOf(caller(c));
    const trips = of ? await waitingTrips(deps.db, of, new Date()) : [];
    return c.json({ items: itemsOf(caller(c), trips) }, 200);
  });

  app.openapi(confirmRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").tripId);
    const { version, driverId: named } = c.req.valid("json");
    if (!id) throw noTrip();
    const { config, current } = authorityFor(deps, c, p, SCOPE.stopsWriteSelf);
    const items = await deps.db.transaction(async (tx) => {
      const now = await current(tx);
      const driverId = await confirmingDriver(tx, now, id, named?.toLowerCase());
      const via = now.kind === "device" ? "tablet" : "app";
      if (!(await confirmPlan(tx, now, { tripId: id, driverId, version, via }))) throw noTrip();
      return itemsOf(now, await waitingTrips(tx, { driverId }, new Date(), id));
    }, config);
    return c.json({ items }, 200);
  });
}
