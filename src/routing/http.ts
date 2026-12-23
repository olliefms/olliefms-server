import { z } from "@hono/zod-openapi";
import type { Tx } from "../db/client.js";
import { latestTruckPositions } from "../positions/store.js";
import { LEG_PROGRESS, ROUTE_ISSUES, ROUTE_STATUSES, type TruckFix } from "./route.js";
import { ROUTE_PROVIDERS } from "./router.js";

// How a trip's and a load's route look over HTTP.

const Line = z
  .object({
    type: z.literal("LineString"),
    coordinates: z.array(z.tuple([z.number(), z.number()])).openapi({
      type: "array",
      items: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
      description: "[longitude, latitude], two or more",
    }),
  })
  .openapi("RouteLine", { description: "A GeoJSON LineString" });

const Leg = z
  .object({
    fromStopId: z
      .string()
      .nullable()
      .openapi({
        description:
          "Null for a trip's first leg. It starts where the trip before ended; with none named, or a cancelled one, and " +
          "while the trip is dispatched or in transit, where the truck was first seen after dispatch (or after a change " +
          "of truck or driver), to about a kilometer, for a caller shown truck",
      }),
    stopId: z.string().openapi({ description: "The stop this leg ends at" }),
    loaded: z.boolean().openapi({ description: "Freight is aboard" }),
    kind: z
      .enum(["road", "straight"])
      .nullable()
      .openapi({
        description:
          "road: the way a truck drives. straight: a straight line between the two, where the road is not known " +
          "(draw it differently). Null when one end is not known: no line",
      }),
    provider: z
      .enum(ROUTE_PROVIDERS)
      .nullable()
      .openapi({
        description:
          "Who gave this road, which can be a service the server used before, or highways while the server's own can't " +
          "answer; null for a straight line. highways: the " +
          "server's own map of US main roads, which knows no truck restriction (low bridges, weight limits, hazmat)",
      }),
    progress: z.enum(LEG_PROGRESS).openapi({
      description: "done: its stop, or a later one, was reached. current: being driven. ahead: not begun",
    }),
    miles: z.number().nullable().openapi({
      description: "By road; null when not known, and on a trip without trips:read",
    }),
    hazmat: z.enum(["none", "routed", "not_checked"]).openapi({
      description:
        "none: no hazardous freight aboard. routed: the road was chosen for hazardous freight. not_checked: there " +
        "is some aboard, and the line does not take it into account",
    }),
    issue: z
      .enum(ROUTE_ISSUES)
      .nullable()
      .openapi({
        description:
          "Why there is no road. waiting: the routing service has yet to answer. no_previous_trip: where the truck " +
          "comes from is not known: no trip before it is named, and the truck sent no position between dispatch and its first stop " +
          "(or the caller isn't shown it). no_coordinates: a facility has none. no_route: no " +
          "truck route joins the two. not_known: the trip or load was closed before the road was known",
      }),
    // A union, so that what is said of each is not said of every RouteLine.
    driven: z
      .union([Line, z.null()])
      .openapi({ description: "The part behind the truck: all of a leg that is done" }),
    ahead: z.union([Line, z.null()]).openapi({
      description:
        "The part still to drive. A current leg is split where the truck is, for a caller shown truck, with a position " +
        "near the road since it left the stop before; otherwise all of it is ahead",
    }),
  })
  .openapi("RouteLeg");

export const Route = z
  .object({
    provider: z
      .enum(ROUTE_PROVIDERS)
      .nullable()
      .openapi({
        description:
          "The server's routing service; null when it has none, and every line is straight. highways: its own map of " +
          "US main roads, which knows no truck restriction (low bridges, weight limits, hazmat)",
      }),
    status: z.enum(ROUTE_STATUSES).openapi({
      description:
        "ready: every leg follows the road. pending: the routing service has yet to answer for a leg; read it " +
        "again shortly. incomplete: a leg has no road (issue). off: the server has no routing service",
    }),
    attribution: z.string().nullable().openapi({
      description: "The credit to show with the lines by road; null when there are none",
    }),
    truck: z
      .object({
        recordedAt: z.string().datetime(),
        onRoute: z.boolean().openapi({ description: "Within a mile of the current leg's line" }),
        milesFromRoute: z.number().openapi({ description: "In a straight line" }),
        milesToNextStop: z.number().nullable().openapi({
          description: "By road along the line; null when the truck is over 5 miles off it",
        }),
        minutesToNextStop: z
          .number()
          .int()
          .nullable()
          .openapi({
            description:
              "What those miles take a truck, driving, from recordedAt: no breaks, rests or stops, and no traffic. " +
              "Null with milesToNextStop, and when the routing service gave no time for this road",
          }),
      })
      .nullable()
      .openapi({
        description:
          "Where the truck last was along the current leg. Null with no current leg by road, with no position " +
          "since it began. Needs positions:read; on a trip dispatched or in transit, positions:read:self is enough " +
          "for its own drivers, and positions:write:self for its truck's device, and both are shown only positions " +
          "from since the trip had this truck and these drivers",
      }),
    legs: z.array(Leg).openapi({ description: "In driving order" }),
  })
  .openapi("Route", {
    description: "For drawing on a map, and no substitute for a truck navigator or the signs on the road.",
  });

// Where the truck was last.
export async function lastFix(db: Pick<Tx, "execute">, truckId: string | null): Promise<TruckFix | null> {
  if (!truckId) return null;
  const [row] = await latestTruckPositions(db, [truckId]);
  return row ? { lat: row.lat, lng: row.lng, recordedAt: new Date(row.recorded_at) } : null;
}
