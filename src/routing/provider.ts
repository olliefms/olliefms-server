import { DEFAULT_ORS_URL, type RoutingConfig } from "../config.js";
import { openRouteServiceRouter } from "./openrouteservice.js";
import { osrmRouter } from "./osrm.js";
import type { TruckRouter } from "./router.js";
import { valhallaRouter } from "./valhalla.js";

// The hosted openrouteservice counts requests by the minute (40 on its free
// plan), so it is asked no faster.
const HOSTED_ORS_EVERY_MS = 1_600;

export function truckRouter(config: RoutingConfig, userAgent: string): TruckRouter {
  const opts = { baseUrl: config.url, userAgent };
  switch (config.provider) {
    case "valhalla":
      return valhallaRouter(opts);
    case "osrm":
      return osrmRouter(opts);
    case "openrouteservice":
      return openRouteServiceRouter({
        ...opts,
        apiKey: config.apiKey,
        everyMs: config.url === DEFAULT_ORS_URL ? HOSTED_ORS_EVERY_MS : 0,
      });
  }
}
