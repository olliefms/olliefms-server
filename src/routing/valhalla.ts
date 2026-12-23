import type { Point } from "./legs.js";
import { lineOf } from "./line.js";
import { kmhOf, OPEN_ROAD_KMH, paceOf, type Step, stepsOf } from "./pace.js";
import {
  askService,
  milesOf,
  OFF_ROAD_METERS,
  type RouterOptions,
  refused,
  TRUCK,
  type TruckRouter,
  unreadable,
} from "./router.js";

// Valhalla (MIT), which the deployer runs and names in VALHALLA_URL.

// Valhalla's codes that say there is no such route, with HTTP 400: too far
// (154), roads that never meet (170), no road near a place (171), no path (442).
const NO_ROUTE = new Set([154, 170, 171, 442]);

type Answer = {
  error_code?: unknown;
  trip?: {
    units?: unknown;
    summary?: { length?: unknown };
    legs?: Array<{ shape?: unknown; maneuvers?: unknown }>;
  };
} | null;

// It has trucks do up to 120 km/h. Told a lower top speed it would also keep them
// off the freeways, so its time is held to that here instead.
const held = (s: Step): Step =>
  kmhOf(s) > OPEN_ROAD_KMH ? { ...s, seconds: (s.seconds * kmhOf(s)) / OPEN_ROAD_KMH } : s;

export function valhallaRouter(opts: RouterOptions): TruckRouter {
  const place = (p: Point) => ({ lat: p.lat, lon: p.lng, search_cutoff: OFF_ROAD_METERS });
  return {
    provider: "valhalla",
    async route(from, to, hazmat) {
      const { res, body } = await askService(opts, "/route", {
        method: "POST",
        body: {
          locations: [place(from), place(to)],
          costing: "truck",
          costing_options: {
            truck: {
              height: TRUCK.height,
              width: TRUCK.width,
              length: TRUCK.length,
              weight: TRUCK.weight,
              axle_load: TRUCK.axleLoad,
              axle_count: TRUCK.axles,
              hazmat,
            },
          },
          units: "miles",
          directions_type: "maneuvers",
        },
      });
      const answer = body as Answer;
      if (!res.ok) {
        if (res.status === 400 && NO_ROUTE.has(Number(answer?.error_code))) return null;
        throw refused(res, "Valhalla", answer?.error_code);
      }
      if (answer?.trip?.units !== "miles") throw unreadable();
      const leg = answer.trip.legs?.[0];
      return {
        miles: milesOf(answer.trip.summary?.length),
        line: lineOf(leg?.shape, 6),
        pace: paceOf(
          stepsOf(leg?.maneuvers, (m) => held({ miles: Number(m.length), seconds: Number(m.time) })),
        ),
      };
    },
  };
}
