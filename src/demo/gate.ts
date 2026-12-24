import type { MiddlewareHandler } from "hono";
import type { PrincipalEnv } from "../core/auth/principal.js";
import type { Db } from "../db/client.js";
import { Problem } from "../http/problems.js";
import { honoPath } from "../policy/credentials.js";
import { currentTenantId, DEFAULT_TENANT_ID } from "../tenancy/context.js";
import { tenantNow } from "../tenancy/service.js";

// What a demo company can't do, whoever asks (docs/design/demo-company.md, DM15).
// The jobs that would reach outside already do nothing in one (JobHandler.outside);
// these are refused so that nobody waits for what won't come, and so that a
// stranger can't shut out the next person or use the server as their own.
//
// By area, since a route added to one is as unfit for strangers as its others.
// test/unit/demo-gate.test.ts lists every write that is let through.

// In every demo: what sends to addresses or runs programs of the caller's choosing.
const NOWHERE = [
  "/v1/webhooks",
  "/v1/admin",
  "/v1/push",
  "/v1/modules",
  "/v1/instance",
  "/v1/system/email",
  "/v1/customers/{id}/tracking/webhooks",
  "/v1/loads/{id}/tracking/webhooks",
  "/v1/tracking/{token}/webhooks",
  "/track/{token}/updates/webhook",
];
// In a visitor's own demo, whose accounts anybody can sign in to: also the
// accounts, the programs and the company's name, and another system's records.
const SHARED = ["/v1/imports", "/v1/idp", "/v1/users", "/v1/principals", "/v1/system"];
// A tablet joins with a pairing code, as in the apps. A secret handed out for a
// device of one's own is for programs.
const SHARED_EXACT = ["/v1/devices", "/v1/devices/{id}/rotate-secret"];
// Reading it is heavy, and nobody needs made-up records.
const SHARED_READS = ["/v1/export"];

const patternOf = (path: string, tail: string) =>
  new RegExp(`^${honoPath(path).replaceAll(/:[^/]+/g, "[^/]+")}${tail}$`);
const under = (paths: readonly string[]) => paths.map((p) => patternOf(p, "(/.*)?"));
const nowhere = under(NOWHERE);
const shared = [...under(SHARED), ...SHARED_EXACT.map((p) => patternOf(p, "/?"))];
const sharedReads = under(SHARED_READS);

export function blockedInDemo(method: string, path: string, visitor: boolean): boolean {
  const any = (list: readonly RegExp[]) => list.some((p) => p.test(path));
  if (visitor && any(sharedReads)) return true;
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  return any(nowhere) || (visitor && any(shared));
}

// After CORS, so that an app at an address of its own can read why.
export function demoGate(db: Db): MiddlewareHandler<PrincipalEnv> {
  return async (c, next) => {
    const id = currentTenantId();
    if (id === undefined || id === DEFAULT_TENANT_ID) return next();
    const row = await tenantNow(db, id);
    if (!row?.demo || !blockedInDemo(c.req.method, c.req.path, row.demoEndsAt !== null)) return next();
    return new Problem(
      403,
      "demo-blocked",
      "Not in the Demo",
      "This is switched off in the demo. In a company of your own it works.",
    ).respond(c);
  };
}
