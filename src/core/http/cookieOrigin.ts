import { createMiddleware } from "hono/factory";
import { forbidden } from "../../http/problems.js";
import { bearerValue, type PrincipalEnv } from "../auth/principal.js";

// A built-in session can travel as a cookie, which a browser attaches to a
// request a page on another site makes, even one SameSite=Lax lets through
// (a sibling subdomain is the same site). So on every /v1 route, a write
// whose credential is that cookie is refused (403) when the request says it
// came from elsewhere: an Origin that is neither a CORS origin, nor the API's
// own (PUBLIC_BASE_URL's origin, or the request's own Host with
// PUBLIC_BASE_URL's scheme), or Fetch Metadata
// that says cross-site or same-site without such an Origin vouching for it.
//
// Unaffected: reads (GET, HEAD, OPTIONS); a bearer, which a browser never
// attaches by itself; a client that sends neither Origin nor Fetch Metadata,
// which is no browser; external mode, which never reads a cookie; and the
// forwarded /v1/auth/* routes, which keep their own checks.

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
const OTHER_SITE = new Set(["cross-site", "same-site"]);
const REFUSED = "A write with a session cookie must come from this API's origin or a CORS origin";

export function cookieOriginGuard(config: { corsOrigins: readonly string[]; publicBaseUrl: string }) {
  const own = new URL(config.publicBaseUrl);
  const listed = new Set([...config.corsOrigins, own.origin]);
  // The request's own Host counts only with PUBLIC_BASE_URL's scheme.
  const allowed = (origin: string, host: string | undefined) => {
    if (listed.has(origin)) return true;
    try {
      const url = new URL(origin);
      return (
        host !== undefined &&
        url.origin === origin &&
        url.protocol === own.protocol &&
        url.host === host.toLowerCase()
      );
    } catch {
      return false;
    }
  };
  return createMiddleware<PrincipalEnv>(async (c, next) => {
    if (SAFE.has(c.req.method.toUpperCase()) || c.req.path.startsWith("/v1/auth/")) return next();
    // Only a session is ever read from a cookie, and only when no bearer is sent.
    if (c.get("principal").kind !== "user" || bearerValue(c.req.header("authorization")) !== null) {
      return next();
    }
    const origin = c.req.header("origin");
    const vouched = origin !== undefined && allowed(origin, c.req.header("host"));
    if (origin !== undefined && !vouched) throw forbidden(REFUSED);
    const site = c.req.header("sec-fetch-site")?.toLowerCase();
    if (site !== undefined && OTHER_SITE.has(site) && !vouched) throw forbidden(REFUSED);
    return next();
  });
}
