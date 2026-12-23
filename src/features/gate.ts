import type { MiddlewareHandler } from "hono";
import type { PrincipalEnv } from "../core/auth/principal.js";
import type { Db } from "../db/client.js";
import { featureOff } from "../http/problems.js";
import { type Feature, featureAsked } from "./catalog.js";
import { featureOn } from "./store.js";

export async function assertFeature(db: Pick<Db, "select">, feature: Feature): Promise<void> {
  if (!(await featureOn(db, feature))) throw featureOff(feature);
}

// Refuses writes to a feature the company switched off. After the resolver: a
// caller who is not signed in gets the 401 of the route, and the public
// tracking routes answer for themselves (a link is paused).
export function featureGate(db: Db): MiddlewareHandler<PrincipalEnv> {
  return async (c, next) => {
    const feature = featureAsked(c.req.method, c.req.path);
    if (feature && c.get("principal").kind !== "anonymous") await assertFeature(db, feature);
    return next();
  };
}
