import type { Point } from "./legs.js";
import { lineOf } from "./line.js";
import { paceOf } from "./pace.js";
import {
  askService,
  METERS_PER_MILE,
  milesOf,
  OFF_ROAD_METERS,
  type RouterOptions,
  refused,
  type TruckRouter,
} from "./router.js";

// OSRM (BSD), which the deployer runs and names in OSRM_URL. What it routes is
// decided when its map is built: a truck of a fixed size with
// deploy/osrm/truck.lua, a car with OSRM's own profile. It can't be asked for a
// size or for hazardous freight, so hazmat is not used.

const NO_ROUTE = new Set(["NoRoute", "NoSegment"]);

type Answer = {
  code?: unknown;
  routes?: Array<{
    distance?: unknown;
    geometry?: unknown;
    legs?: Array<{ steps?: Array<{ distance?: unknown; duration?: unknown }> }>;
  }>;
} | null;

export function osrmRouter(opts: RouterOptions): TruckRouter {
  const place = (p: Point) => `${p.lng},${p.lat}`;
  return {
    provider: "osrm",
    async route(from, to) {
      const { res, body } = await askService(
        opts,
        // osrm-routed serves one profile and ignores the name in the path.
        `/route/v1/driving/${place(from)};${place(to)}?overview=full&geometries=polyline6&steps=true` +
          `&radiuses=${OFF_ROAD_METERS};${OFF_ROAD_METERS}`,
        { method: "GET" },
      );
      const answer = body as Answer;
      if (!res.ok || answer?.code !== "Ok") {
        if (res.status === 400 && NO_ROUTE.has(String(answer?.code))) return null;
        throw refused(res, "OSRM", answer?.code);
      }
      const route = answer.routes?.[0];
      return {
        miles: milesOf(route?.distance, METERS_PER_MILE),
        line: lineOf(route?.geometry, 6),
        pace: paceOf(
          (route?.legs?.[0]?.steps ?? []).map((s) => ({
            miles: Number(s.distance) / METERS_PER_MILE,
            seconds: Number(s.duration),
          })),
        ),
      };
    },
  };
}
