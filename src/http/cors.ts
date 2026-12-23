import { cors } from "hono/cors";
import { createMiddleware } from "hono/factory";

// The paths a browser client on another origin may call.
export const CORS_PATHS = ["/v1/*", "/openapi.json", "/llms.txt", "/.well-known/*"] as const;

// The methods the API's routes use.
const ALLOW_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
// The request headers a client sets. An MCP client in a browser sends its
// protocol version even while it reads the discovery documents.
const ALLOW_HEADERS = [
  "Authorization",
  "Content-Type",
  "Idempotency-Key",
  "Last-Event-ID",
  "MCP-Protocol-Version",
];
// The response headers a client reads. Content-Disposition names a downloaded
// PDF, CSV or document page.
export const EXPOSE_HEADERS = ["WWW-Authenticate", "Retry-After", "Location", "Content-Disposition"];
const PREFLIGHT_MAX_AGE_SECONDS = 600;

// CORS for the listed origins only (read per request: a tenant's apps have
// their own, src/tenancy/urls.ts), matched exactly against the Origin header.
// Credentials are never allowed: the API's callers send a bearer token. It
// authorises nothing; it only lets a browser page read what it is answered. A
// preflight ends here, whatever its origin, so it is never authenticated. An
// unlisted origin gets no CORS header, so its browser blocks the answer. Every
// answer on these paths varies on Origin, so a cache keeps them apart.
export function corsFor(origins: () => readonly string[], exposeHeaders: readonly string[] = EXPOSE_HEADERS) {
  const grant = cors({
    // Reached only with a listed origin, so what is reflected is a configured value.
    origin: (origin) => (origins().includes(origin) ? origin : null),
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
    if (origin !== undefined && origins().includes(origin)) return grant(c, next);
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

// A request whose Origin a hostile browser page could have sent: an http or
// https origin that is not one of the allowed origins, or "null" (a sandboxed
// frame, a data: or file: page). A repeated, comma-joined or unparsable Origin
// is refused too. Server and device clients send no Origin, and a hybrid
// app's webview sends its own scheme (capacitor://localhost, ionic://localhost,
// tauri://localhost), which no web page can send and no CORS_ORIGINS can
// list: both are not foreign. A non-browser attacker can omit Origin anyway,
// so this is about pages, not authentication. Routes a hostile page could make
// a visitor's browser post to refuse a foreign Origin before any work, and the
// per-network limiter charges nothing for it (docs/design/rate-limiter.md).
const APP_SCHEME_ORIGIN = /^([a-z][a-z0-9+.-]*):\/\/[a-z0-9.-]+(:\d{1,5})?$/i;

export function foreignOrigin(headers: Headers, allowed: readonly string[]): boolean {
  const origin = headers.get("origin");
  if (origin === null) return false;
  const scheme = APP_SCHEME_ORIGIN.exec(origin)?.[1]?.toLowerCase();
  if (scheme === undefined) return true;
  if (scheme !== "http" && scheme !== "https") return false;
  return !allowed.includes(origin);
}
