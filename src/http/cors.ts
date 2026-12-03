import { cors } from "hono/cors";
import { createMiddleware } from "hono/factory";

// The paths a browser client on another origin may call.
export const CORS_PATHS = ["/v1/*", "/openapi.json", "/llms.txt", "/.well-known/*"] as const;

// The methods the API's routes use.
const ALLOW_METHODS = ["GET", "HEAD", "POST", "PUT", "DELETE"];
// The request headers a client sets.
const ALLOW_HEADERS = ["Authorization", "Content-Type", "Idempotency-Key", "Last-Event-ID"];
// The response headers a client reads.
export const EXPOSE_HEADERS = ["WWW-Authenticate", "Retry-After", "Location"];
const PREFLIGHT_MAX_AGE_SECONDS = 600;

// CORS for the listed origins only, matched exactly against the Origin header.
// Credentials are never allowed: the API's callers send a bearer token. It
// authorises nothing; it only lets a browser page read what it is answered. A
// preflight ends here, whatever its origin, so it is never authenticated. An
// unlisted origin gets no CORS header, so its browser blocks the answer. Every
// answer on these paths varies on Origin, so a cache keeps them apart.
export function corsFor(origins: readonly string[], exposeHeaders: readonly string[] = EXPOSE_HEADERS) {
  const listed = new Set(origins);
  const grant = cors({
    // Reached only with a listed origin, so what is reflected is a configured value.
    origin: (origin) => (listed.has(origin) ? origin : null),
    allowMethods: ALLOW_METHODS,
    allowHeaders: ALLOW_HEADERS,
    exposeHeaders: [...exposeHeaders],
    maxAge: PREFLIGHT_MAX_AGE_SECONDS,
    credentials: false,
  });
  // Hono's middleware sends some CORS headers to any origin, so an unlisted one
  // is kept away from it.
  return createMiddleware(async (c, next) => {
    const origin = c.req.header("origin");
    if (origin !== undefined && listed.has(origin)) return grant(c, next);
    const preflight =
      c.req.method === "OPTIONS" &&
      origin !== undefined &&
      c.req.header("access-control-request-method") !== undefined;
    if (preflight) return c.body(null, 204, { vary: "Origin" });
    await next();
    // Some handlers name their own exposed headers; an unlisted origin gets none.
    c.header("access-control-expose-headers", undefined);
    c.header("vary", "Origin", { append: true });
  });
}

// A request whose Origin is present but neither one of the allowed origins:
// a browser page on another site, which a server or device client never is
// (they send no Origin). "null" is foreign. Routes a hostile page could make
// a visitor's browser post to refuse it before any work, and the per-network
// limiter charges nothing for it (docs/design/rate-limiter.md).
export function foreignOrigin(headers: Headers, allowed: readonly string[]): boolean {
  const origin = headers.get("origin");
  return origin !== null && !allowed.includes(origin);
}
