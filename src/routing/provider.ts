import type { RoutingConfig } from "../config.js";
import { highwayRouter } from "./highways.js";
import { openRouteServiceRouter } from "./openrouteservice.js";
import { osrmRouter } from "./osrm.js";
import type { TruckRouter } from "./router.js";
import { valhallaRouter } from "./valhalla.js";

// Hosts of the hosted openrouteservice, old and new.
const HOSTED_ORS = /(^|\.)(heigit|openrouteservice)\.org$/;

// The hosted openrouteservice takes 40 questions in any 60 seconds on its free
// plan, so it is asked no faster. (Its 2,000 a day are waited out when used up.)
const HOSTED_ORS_EVERY_MS = 1_600;

export function truckRouter(config: RoutingConfig, userAgent: string): TruckRouter {
  if (config.provider === "highways") return highwayRouter();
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
        everyMs: HOSTED_ORS.test(new URL(config.url).hostname) ? HOSTED_ORS_EVERY_MS : 0,
      });
  }
}
