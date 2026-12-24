import { and, eq, gt } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import type { Principal, PrincipalEnv } from "../core/auth/principal.js";
import type { Db } from "../db/client.js";
import { idempotencyKeys } from "../db/schema/index.js";
import { IDEMPOTENCY_TTL_MS, principalKey } from "../http/idempotency.js";
import { featureOff } from "../http/problems.js";
import { type Feature, featureAsked } from "./catalog.js";
import { featureOn } from "./store.js";

export async function assertFeature(db: Pick<Db, "select">, feature: Feature): Promise<void> {
  if (!(await featureOn(db, feature))) throw featureOff(feature);
}

// A key this caller has an answer for: the request is a repeat of one that
// counted, and hears so (replayOrRun), whatever was switched off since.
async function answeredBefore(db: Db, key: string | undefined, p: Principal): Promise<boolean> {
  if (!key) return false;
  const [row] = await db
    .select({ status: idempotencyKeys.status })
    .from(idempotencyKeys)
    .where(
      and(
        eq(idempotencyKeys.key, key),
        eq(idempotencyKeys.principalId, principalKey(p)),
        // Well inside its lifetime, so that it is still there to replay.
        gt(idempotencyKeys.createdAt, new Date(Date.now() - IDEMPOTENCY_TTL_MS + 60_000)),
      ),
    );
  return row !== undefined;
}

// Refuses writes to a feature the company switched off. After the resolver: a
// caller who is not signed in gets the 401 of the route, and the public
// tracking routes answer for themselves (a link is paused).
export function featureGate(db: Db): MiddlewareHandler<PrincipalEnv> {
  return async (c, next) => {
    const feature = featureAsked(c.req.method, c.req.path);
    const p = c.get("principal");
    if (feature && p.kind !== "anonymous" && !(await featureOn(db, feature))) {
      if (!(await answeredBefore(db, c.req.header("idempotency-key"), p))) throw featureOff(feature);
    }
    return next();
  };
}
