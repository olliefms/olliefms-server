import { noteUsage } from "../usage/meter.js";
import type { Point } from "./legs.js";
import type { Pace } from "./pace.js";

// The routing service: the way a truck drives between two places, and how
// long it is. One the deployer runs or names (src/config.ts), Valhalla, OSRM or
// openrouteservice, all on OpenStreetMap data, or else the server's own map of
// main roads (highways.ts), which asks nobody. Of the others, only coordinates, the truck's size and whether the freight is hazardous are sent.
// Each gives its time too (pace.ts), for how long is left to the next stop;
// plans go by the fleet's average speed.

export const ROUTE_PROVIDERS = ["valhalla", "osrm", "openrouteservice", "highways"] as const;
export type RouteProvider = (typeof ROUTE_PROVIDERS)[number];

// Whether a provider routes hazardous freight as such. OSRM's roads are fixed
// when its map is built, for any freight; the built-in map knows no restriction.
export const ROUTES_HAZMAT: Record<RouteProvider, boolean> = {
  valhalla: true,
  osrm: false,
  openrouteservice: true,
  highways: false,
};

// Who is to be credited wherever a route is shown.
export const ROUTE_CREDIT: Record<RouteProvider, string> = {
  valhalla: "© OpenStreetMap contributors",
  osrm: "© OpenStreetMap contributors",
  openrouteservice: "© openrouteservice.org by HeiGIT | Map data © OpenStreetMap contributors",
  highways: "Main roads: U.S. Census Bureau, USGS",
};

// Who works out a demo company's routes: the server's own map, so that strangers
// use up nobody's allowance (docs/design/demo-company.md, DM14).
export const DEMO_ROUTES_BY = "highways" satisfies RouteProvider;

export type RoadRoute = { miles: number; line: Point[]; pace: Pace };

export type TruckRouter = {
  provider: RouteProvider;
  // Null when the service answered that no truck route joins them. Throws
  // RouterUnavailable when it could not answer.
  route(from: Point, to: Point, hazmat: boolean): Promise<RoadRoute | null>;
};

export class RouterUnavailable extends Error {
  constructor(
    message: string,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
export type RouterOptions = { baseUrl: string; userAgent: string; fetch?: Fetch };

const TIMEOUT_MS = 20_000;

// A five-axle tractor and 53-foot trailer at the federal limits, in metres and
// metric tons: 13'6" high, 8'6" wide, 71' long, 80,000 lb. Rounded down, so a
// road signed at just these is open to it.
export const TRUCK = { height: 4.11, width: 2.59, length: 21.64, weight: 36.28, axleLoad: 9.07, axles: 5 };

// How far from a road a place may be, in metres. The services' own limits
// (Valhalla's is 35 km) would quietly route from the wrong town.
export const OFF_ROAD_METERS = 5_000;

export const METERS_PER_MILE = 1609.344;

function retryAfterMs(res: Response): number | undefined {
  const raw = res.headers.get("retry-after");
  if (!raw) return undefined;
  const at = Number.isFinite(Number(raw)) ? Date.now() + Number(raw) * 1000 : Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

// The service's answer, whatever its status; body null when it is not JSON.
export async function askService(
  opts: RouterOptions,
  path: string,
  init: { method: "GET" } | { method: "POST"; body: unknown; headers?: Record<string, string> },
): Promise<{ res: Response; body: unknown }> {
  const fetch = opts.fetch ?? globalThis.fetch;
  noteUsage("map_requests");
  let res: Response;
  try {
    res = await fetch(`${opts.baseUrl.replace(/\/+$/, "")}${path}`, {
      method: init.method,
      headers: {
        "user-agent": opts.userAgent,
        ...(init.method === "POST" ? { "content-type": "application/json", ...init.headers } : {}),
      },
      ...(init.method === "POST" ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new RouterUnavailable(err instanceof Error ? err.message : "request failed");
  }
  try {
    return { res, body: await res.json() };
  } catch {
    return { res, body: null };
  }
}

export const refused = (res: Response, name: string, code: unknown) =>
  new RouterUnavailable(
    `HTTP ${res.status}${typeof code === "number" || typeof code === "string" ? ` (${name} error ${String(code).slice(0, 40)})` : ""}`,
    retryAfterMs(res),
  );

export const unreadable = () => new RouterUnavailable("an unreadable answer");

// No road is longer: an answer past it is garbled.
const MAX_MILES = 20_000;

// A length in the service's own unit, as miles.
export function milesOf(length: unknown, perMile = 1): number {
  if (typeof length !== "number" || !Number.isFinite(length) || length < 0 || length / perMile > MAX_MILES) {
    throw unreadable();
  }
  return length / perMile;
}
