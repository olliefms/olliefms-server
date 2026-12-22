import type { Point } from "./legs.js";

// The routing service: how many miles a truck drives between two places.
// Valhalla (MIT, on OpenStreetMap data), which the deployer runs and names in
// VALHALLA_URL. Only coordinates and whether the freight is hazardous are
// sent. It answers a drive time too, which is not read: plans go by the
// fleet's average speed, and routed drive times are a premium module's (ADR
// 0002).

// The miles, or null when the service answered that no truck route joins them.
// Throws RouterUnavailable when it could not answer.
export type TruckRouter = { miles(from: Point, to: Point, hazmat: boolean): Promise<number | null> };

export class RouterUnavailable extends Error {
  constructor(
    message: string,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 20_000;

// A five-axle tractor and 53-foot trailer at the federal limits, in metres and
// metric tons: 13'6" high, 8'6" wide, 71' long, 80,000 lb.
const TRUCK = {
  height: 4.11,
  width: 2.6,
  length: 21.64,
  weight: 36.29,
  axle_load: 9.07,
  axle_count: 5,
};

// How far from a road a place may be, in metres. Valhalla's own 35 km would
// quietly route from the wrong town.
const OFF_ROAD_METERS = 5_000;

// Valhalla's codes that say there is no such route, with HTTP 400: too far
// (154), roads that never meet (170), no road near a place (171), no path (442).
const NO_ROUTE = new Set([154, 170, 171, 442]);

function retryAfterMs(res: Response): number | undefined {
  const raw = res.headers.get("retry-after");
  if (!raw) return undefined;
  const at = Number.isFinite(Number(raw)) ? Date.now() + Number(raw) * 1000 : Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

export function valhallaRouter(opts: { baseUrl: string; userAgent: string; fetch?: Fetch }): TruckRouter {
  const fetch = opts.fetch ?? globalThis.fetch;
  const url = `${opts.baseUrl.replace(/\/+$/, "")}/route`;
  const place = (p: Point) => ({ lat: p.lat, lon: p.lng, search_cutoff: OFF_ROAD_METERS });
  return {
    async miles(from, to, hazmat) {
      let res: Response;
      let body: unknown;
      try {
        res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": opts.userAgent },
          body: JSON.stringify({
            locations: [place(from), place(to)],
            costing: "truck",
            costing_options: { truck: { ...TRUCK, hazmat } },
            units: "miles",
            directions_type: "none",
          }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (err) {
        throw new RouterUnavailable(err instanceof Error ? err.message : "request failed");
      }
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      if (!res.ok) {
        const code = (body as { error_code?: unknown } | null)?.error_code;
        if (res.status === 400 && NO_ROUTE.has(Number(code))) return null;
        throw new RouterUnavailable(
          `HTTP ${res.status}${typeof code === "number" ? ` (Valhalla error ${code})` : ""}`,
          retryAfterMs(res),
        );
      }
      const trip = (body as { trip?: { units?: unknown; summary?: { length?: unknown } } } | null)?.trip;
      const length = trip?.summary?.length;
      if (typeof length !== "number" || !Number.isFinite(length) || length < 0 || trip?.units !== "miles") {
        throw new RouterUnavailable("an unreadable answer");
      }
      return length;
    },
  };
}
