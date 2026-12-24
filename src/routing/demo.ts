import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import { demoNow } from "../tenancy/service.js";
import { DEMO_ROUTES_BY, type RouteProvider } from "./router.js";

// Who works out the routes of the company the code runs as; null: nobody does.
export async function routesBy(deps: { db: Db; config: Config }): Promise<RouteProvider | null> {
  if (!deps.config.routing) return null;
  return (await demoNow(deps.db)) ? DEMO_ROUTES_BY : deps.config.routing.provider;
}
