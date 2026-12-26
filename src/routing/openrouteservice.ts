import { setTimeout as sleep } from "node:timers/promises";
import { noteAllowance } from "../usage/meter.js";
import type { Point } from "./legs.js";
import { lineOf } from "./line.js";
import { kmhOf, OPEN_ROAD_KMH, paceOf, type Step, stepsOf } from "./pace.js";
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
  routes?: Array<{
    summary?: { distance?: unknown };
    geometry?: unknown;
    segments?: Array<{ steps?: unknown }>;
  }>;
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

// Says once in each period of the allowance that little of it is left, so that
// whoever runs the server can act before roads stop coming.
const LITTLE_LEFT = 0.25;

function allowanceWatch(warn: (message: string) => void): (res: Response) => void {
  let warnedUntil = 0;
  // Two answers in a row: a single wrong count has been seen from the service.
  let low = 0;
  const count = (res: Response, name: string) => Number(res.headers.get(`x-ratelimit-${name}`) ?? Number.NaN);
  return (res) => {
    const limit = count(res, "limit");
    const left = count(res, "remaining");
    const reset = count(res, "reset") * 1000;
    if (limit > 0 && left >= 0 && reset > 0 && reset < 8e15)
      noteAllowance({
        limit: Math.round(limit),
        remaining: Math.round(left),
        resetsAt: new Date(reset).toISOString(),
        at: new Date().toISOString(),
      });
    low = left <= limit * LITTLE_LEFT && reset > Date.now() ? low + 1 : 0;
    if (low < 2 || Date.now() < warnedUntil) return;
    // A clock set wrong there must not silence this for good.
    warnedUntil = Math.min(reset, Date.now() + 86_400_000);
    warn(
      `openrouteservice's allowance is running out: ${left} of ${limit} requests left ` +
        `until ${new Date(warnedUntil).toISOString()}. Without any, new routes come from the built-in map, if it is on.`,
    );
  };
}

// It takes trucks to drive at 80 km/h at most, as in Europe, on motorways and
// trunk roads, and at 60 on the main roads below them, whatever is posted. What
// it says of a road faster than those is stretched to what a truck does here.
const ITS_TOP_KMH = 80;
const ITS_MAIN_ROAD_KMH = 60;
const STRETCH = (OPEN_ROAD_KMH - ITS_MAIN_ROAD_KMH) / (ITS_TOP_KMH - ITS_MAIN_ROAD_KMH);
// Miles on one main road without a turn are in the country, where one posted at
// 55 or 65 mph is timed by it like a street in town: taken as 50 mph.
const COUNTRY_MILES = 5;
const COUNTRY_FROM_KMH = 55;
const COUNTRY_KMH = 80;

function here(step: Step): Step {
  const kmh = kmhOf(step);
  const stretched = Math.min(OPEN_ROAD_KMH, ITS_MAIN_ROAD_KMH + (kmh - ITS_MAIN_ROAD_KMH) * STRETCH);
  const country = step.miles >= COUNTRY_MILES && kmh >= COUNTRY_FROM_KMH ? COUNTRY_KMH : 0;
  const real = Math.max(kmh, stretched, country);
  return real > kmh ? { ...step, seconds: (step.seconds * kmh) / real } : step;
}

// everyMs: the least time between two questions, for the hosted service, which
// counts them by the minute and by the day; 0 for one's own.
export function openRouteServiceRouter(
  opts: RouterOptions & {
    apiKey: string | null;
    everyMs?: number;
    warn?: (message: string) => void;
  },
): TruckRouter {
  const place = (p: Point) => [p.lng, p.lat];
  let next = 0;
  // Every company on the server shares the allowance, so one's refusal holds
  // the questions of all.
  let heldUntil = 0;
  let heldFor = "";
  const watch = allowanceWatch(opts.warn ?? console.warn);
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
          instructions: true,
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
      if (opts.everyMs) watch(res);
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
      return {
        miles: milesOf(route.summary.distance ?? 0),
        line: lineOf(route.geometry, 5),
        // Two places make one segment. Nothing is left out here too.
        pace: paceOf(
          stepsOf(route.segments?.[0]?.steps, (s) =>
            here({ miles: Number(s.distance ?? 0), seconds: Number(s.duration ?? 0) }),
          ),
        ),
      };
    },
  };
}
