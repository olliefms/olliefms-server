import { setTimeout as sleep } from "node:timers/promises";
import type { Point } from "./legs.js";
import { lineOf } from "./line.js";
import {
  askService,
  milesOf,
  OFF_ROAD_METERS,
  type RouterOptions,
  RouterUnavailable,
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

// How long to ask the hosted service nothing after it refuses for its limits: an
// hour at most, as an allowance raised or a clock set wrong would otherwise
// cost a day.
const HOLD_MOST_MS = 3_600_000;
const HOLD_DAY_MS = 15 * 60_000;
const HOLD_MINUTE_MS = 60_000;

// Undefined when it was refused for something else.
function limitedFor(res: Response, retryAfterMs: number | undefined): number | undefined {
  if (res.status !== 403 && res.status !== 429) return undefined;
  if (retryAfterMs) return Math.min(retryAfterMs, HOLD_MOST_MS);
  if (res.status === 429) return HOLD_MINUTE_MS;
  // 403 is a day's allowance used up, or a key it does not take. The header is
  // when the day's count starts afresh, in Unix seconds, and not always there.
  const reset = Number(res.headers.get("x-ratelimit-reset") ?? Number.NaN) * 1000 - Date.now();
  return reset > 0 ? Math.min(reset, HOLD_MOST_MS) : HOLD_DAY_MS;
}

// everyMs: the least time between two questions, for the hosted service, which
// counts them by the minute and by the day; 0 for one's own.
export function openRouteServiceRouter(
  opts: RouterOptions & { apiKey: string | null; everyMs?: number },
): TruckRouter {
  const place = (p: Point) => [p.lng, p.lat];
  let next = 0;
  // Every company on the server shares the allowance, so one's refusal holds
  // the questions of all.
  let heldUntil = 0;
  let heldFor = "";
  const assertNotHeld = () => {
    const left = heldUntil - Date.now();
    if (left > 0) throw new RouterUnavailable(`asking nothing since ${heldFor}`, left);
  };
  return {
    provider: "openrouteservice",
    async route(from, to, hazmat) {
      assertNotHeld();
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
        const failure = refused(res, "openrouteservice", code);
        // One's own has no allowance to wait for.
        const hold = opts.everyMs ? limitedFor(res, failure.retryAfterMs) : undefined;
        if (hold === undefined) throw failure;
        heldUntil = Date.now() + hold;
        heldFor = failure.message;
        throw new RouterUnavailable(failure.message, hold);
      }
      const route = answer?.routes?.[0];
      if (!route?.summary) throw unreadable();
      // A distance of nothing is left out of its answer.
      return { miles: milesOf(route.summary.distance ?? 0), line: lineOf(route.geometry, 5) };
    },
  };
}
