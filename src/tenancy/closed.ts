import type { MiddlewareHandler } from "hono";
import type { PrincipalEnv } from "../core/auth/principal.js";
import type { Db } from "../db/client.js";
import { Problem } from "../http/problems.js";
import { honoPath } from "../policy/credentials.js";
import { gonePage } from "../tracking/page.js";
import { linkGone, pageHeaders } from "../tracking/routes.js";
import { currentTenantId, DEFAULT_TENANT_ID } from "./context.js";
import { tenantNow } from "./service.js";
import { stateOf } from "./state.js";

// What still works in a closed company (docs/design/closed-companies.md): its
// people sign in, take the company's records with them, and cut off someone who
// should no longer reach them. Everything else is refused, by a list of what is
// allowed, so a new route is closed until it is added here.

export const EXPORT_PATHS = {
  plan: "/v1/export",
  records: "/v1/export/records",
  files: "/v1/export/files",
} as const;

export const OPEN_WHEN_CLOSED: ReadonlyArray<readonly [method: string, path: string]> = [
  ["GET", EXPORT_PATHS.plan],
  ["GET", EXPORT_PATHS.records],
  ["GET", EXPORT_PATHS.files],
  // The look of the sign-in page.
  ["GET", "/v1/brand"],
  // Who I am, and that the company is closed.
  ["GET", "/v1/me"],
  ["POST", "/v1/me/sign-out-everywhere"],
  // Who of the operator's staff looked, also since it closed.
  ["GET", "/v1/settings/support-access"],
  ["GET", "/v1/system/version"],
  ["GET", "/v1/system/health"],
  // Whoever left must not keep a year's access to the export, and whoever
  // forgot a password must get in. Nobody is added and nobody gets more access.
  ["GET", "/v1/idp/users"],
  ["GET", "/v1/idp/users/{id}"],
  ["POST", "/v1/idp/users/{id}/disable"],
  ["POST", "/v1/idp/users/{id}/sign-out"],
  ["POST", "/v1/idp/users/{id}/password"],
  ["POST", "/v1/idp/users/{id}/links"],
  ["GET", "/v1/users/{id}/credentials"],
  ["DELETE", "/v1/users/{id}/credentials/{credId}"],
  ["GET", "/v1/principals"],
  ["GET", "/v1/principals/{id}"],
  ["POST", "/v1/principals/{id}/disable"],
  ["GET", "/v1/idp/clients"],
  ["GET", "/v1/idp/clients/{clientId}"],
  ["POST", "/v1/idp/clients/{clientId}/disable"],
  ["DELETE", "/v1/idp/clients/{clientId}"],
];

const patterns = OPEN_WHEN_CLOSED.map(([method, path]) => ({
  method,
  pattern: new RegExp(`^${honoPath(path).replaceAll(/:[^/]+/g, "[^/]+")}$`),
}));

export function openWhenClosed(method: string, path: string): boolean {
  if (!path.startsWith("/v1/")) return !path.startsWith("/track/");
  const verb = method === "HEAD" ? "GET" : method;
  return patterns.some((p) => p.method === verb && p.pattern.test(path));
}

export const companyClosed = () =>
  new Problem(
    403,
    "company-closed",
    "Company Closed",
    "This company's account is closed. Its people can sign in and, if they may, export its records; " +
      "everything else works again once the account is switched back on. Nothing was deleted.",
  );

// After CORS, so an app at an address of its own can read the refusal, and
// before the limits, the bodies and the credentials. The sign-in pages, the
// logo and the documents about the API are outside /v1 and /track, and stay.
export function closedCompanyGate(db: Db): MiddlewareHandler<PrincipalEnv> {
  return async (c, next) => {
    const id = currentTenantId();
    if (id === undefined || id === DEFAULT_TENANT_ID || c.req.method === "OPTIONS") return next();
    const row = await tenantNow(db, id);
    if (!row || stateOf(row) !== "closed" || openWhenClosed(c.req.method, c.req.path)) return next();
    // A broker's link, or the page behind it, says no more than an expired one.
    if (c.req.path.startsWith("/track/")) return c.body(gonePage(null, "gone"), 410, pageHeaders(null));
    if (c.req.path.startsWith("/v1/tracking/")) return linkGone().respond(c);
    return companyClosed().respond(c);
  };
}
