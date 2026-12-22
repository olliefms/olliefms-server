import { setTimeout as sleep } from "node:timers/promises";
import type { Point } from "./legs.js";
import { lineOf } from "./line.js";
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

// openrouteservice: the hosted one with a key (ORS_API_KEY), or one the
// deployer runs (ORS_URL).

// Its codes that say there is no such route: farther than it routes (2004), no
// path (2009), no road near a place (2010).
const NO_ROUTE = new Set([2004, 2009, 2010]);

type Answer = {
  error?: { code?: unknown } | string | null;
  routes?: Array<{ summary?: { distance?: unknown }; geometry?: unknown }>;
} | null;

// everyMs: the least time between two questions, for a service that counts
// them by the minute.
export function openRouteServiceRouter(
  opts: RouterOptions & { apiKey: string | null; everyMs?: number },
): TruckRouter {
  const place = (p: Point) => [p.lng, p.lat];
  let next = 0;
  return {
    provider: "openrouteservice",
    async route(from, to, hazmat) {
      const wait = next - Date.now();
      next = Math.max(next, Date.now()) + (opts.everyMs ?? 0);
      if (wait > 0) await sleep(wait);
      const { res, body } = await askService(opts, "/v2/directions/driving-hgv/json", {
        method: "POST",
        ...(opts.apiKey ? { headers: { authorization: opts.apiKey } } : {}),
        body: {
          coordinates: [place(from), place(to)],
          radiuses: [OFF_ROAD_METERS, OFF_ROAD_METERS],
          units: "mi",
          instructions: false,
          options: {
            vehicle_type: "hgv",
            profile_params: {
              restrictions: {
                height: TRUCK.height,
                width: TRUCK.width,
                length: TRUCK.length,
                weight: TRUCK.weight,
                axleload: TRUCK.axleLoad,
                hazmat,
              },
            },
          },
        },
      });
      const answer = body as Answer;
      if (!res.ok) {
        const error = answer?.error;
        const code = typeof error === "object" ? error?.code : undefined;
        if ((res.status === 400 || res.status === 404) && NO_ROUTE.has(Number(code))) return null;
        throw refused(res, "openrouteservice", code);
      }
      const route = answer?.routes?.[0];
      if (!route?.summary) throw unreadable();
      // A distance of nothing is left out of its answer.
      return { miles: milesOf(route.summary.distance ?? 0), line: lineOf(route.geometry, 5) };
    },
  };
}
