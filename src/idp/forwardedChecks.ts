import type { Auth } from "./betterAuth.js";

// What better-auth 1.7.29 refuses on the forwarded password routes before it
// checks a password, mirrored here so such a request is answered, uncharged,
// before any limiter write: an attempt that is refused anyway never takes the
// identifier's pace, however many arrive at once.
//
//   media type  better-call's getBody: sign-in/username takes only
//               application/json (the router default); sign-in/email takes
//               application/json and application/x-www-form-urlencoded. Any
//               other type with a body is a 415; such a request is forwarded
//               unparsed and uncharged, and the library answers it.
//   origin      originCheckMiddleware (every POST): with a Cookie header, the
//               Origin (else Referer) must be a trusted origin, never missing
//               or "null"; then callbackURL, from the body or the query, must
//               be a trusted origin or a relative path.
//   form CSRF   formCsrfMiddleware (sign-in/email): with a Cookie, the origin
//               rule; without one, Fetch Metadata saying cross-site navigation
//               is refused, any other Fetch Metadata or an Origin or Referer
//               must pass the origin rule.
//
// The library's own skip flags are honoured as it honours them (its checks are
// off in a test environment, or with disableOriginCheck / disableCSRFCheck), so
// this refuses exactly what it would.

export type ForwardedField = "username" | "email";

const MEDIA_TYPES: Record<ForwardedField, readonly string[]> = {
  username: ["application/json"],
  email: ["application/json", "application/x-www-form-urlencoded"],
};

// The request's media type, as better-call compares it.
export const mediaTypeOf = (req: Request): string =>
  (req.headers.get("content-type") ?? "").toLowerCase().split(";")[0]?.trim() ?? "";

// Whether the library takes this body's media type on this route at all.
export const acceptedMediaType = (field: ForwardedField, req: Request): boolean =>
  MEDIA_TYPES[field].includes(mediaTypeOf(req));

function refusal(status: 400 | 403, code: string | undefined, message: string): Response {
  return new Response(JSON.stringify(code ? { code, message } : { message }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

type LibraryContext = Awaited<Auth["$context"]>;

function skips(ctx: LibraryContext) {
  const skipOrigin = ctx.skipOriginCheck === true;
  const csrfOption = (ctx.options.advanced as { disableCSRFCheck?: boolean } | undefined)?.disableCSRFCheck;
  const skipCsrf = ctx.skipCSRFCheck || (skipOrigin && csrfOption === undefined);
  return { skipOrigin, skipCsrf };
}

// validateOrigin: forced, or only when the request carries a cookie.
function originRefusal(ctx: LibraryContext, req: Request, force: boolean): Response | null {
  const { skipOrigin, skipCsrf } = skips(ctx);
  if (skipCsrf || skipOrigin) return null;
  const headers = req.headers;
  if (!(force || headers.has("cookie"))) return null;
  const origin = headers.get("origin");
  let candidate = origin || headers.get("referer") || "";
  // A same-origin request whose Origin the browser hid: the request's own origin.
  if (origin === "null" && headers.get("sec-fetch-site") === "same-origin")
    candidate = new URL(req.url).origin;
  if (!candidate || candidate === "null")
    return refusal(403, "MISSING_OR_NULL_ORIGIN", "Missing or null Origin");
  if (!ctx.isTrustedOrigin(candidate)) return refusal(403, "INVALID_ORIGIN", "Invalid origin");
  return null;
}

// What the library refuses ahead of the password check for this request and
// its parsed body, answered as it answers, or null.
export async function libraryRefusal(
  auth: Auth,
  field: ForwardedField,
  req: Request,
  body: Record<string, unknown> | undefined,
): Promise<Response | null> {
  const ctx = await auth.$context;
  const origin = originRefusal(ctx, req, false);
  if (origin) return origin;
  if (!skips(ctx).skipOrigin) {
    const query = new URL(req.url).searchParams.getAll("callbackURL");
    const callbackURL = body?.callbackURL || (query.length > 1 ? query : query[0]);
    if (callbackURL) {
      if (typeof callbackURL !== "string")
        return refusal(400, undefined, "Invalid callbackURL: expected a string");
      if (!ctx.isTrustedOrigin(callbackURL, { allowRelativePaths: true })) {
        return refusal(403, "INVALID_CALLBACK_URL", "Invalid callbackURL");
      }
    }
  }
  if (field !== "email") return null;
  const { skipCsrf } = skips(ctx);
  if (skipCsrf) return null;
  const headers = req.headers;
  if (headers.has("cookie")) return originRefusal(ctx, req, false);
  const site = headers.get("sec-fetch-site");
  const mode = headers.get("sec-fetch-mode");
  const dest = headers.get("sec-fetch-dest");
  if (site?.trim() || mode?.trim() || dest?.trim()) {
    if (site === "cross-site" && mode === "navigate") {
      return refusal(
        403,
        "CROSS_SITE_NAVIGATION_LOGIN_BLOCKED",
        "Cross-site navigation login blocked. This request appears to be a CSRF attack.",
      );
    }
    return originRefusal(ctx, req, true);
  }
  if (headers.get("origin") || headers.get("referer")) return originRefusal(ctx, req, true);
  return null;
}
