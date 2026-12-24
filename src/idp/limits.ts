import type { Config } from "../config.js";
import type { LimitedRoute } from "../core/auth/public.js";
import { foreignOrigin } from "../http/cors.js";
import { CONSENT_PAGE, LOGIN_PAGE } from "./authServer.js";
import { originAllowed, unwantedPageFetch } from "./csrf.js";
import { REGISTER_PATH } from "./dcr.js";
import { DEMO_ENTER_PATH, DEMO_PAGE, DEMO_RETURN_PATH, DEMO_START_PATH } from "./demo.js";
import { errorPage } from "./errors.js";
import type { Branding } from "./html.js";
import { ENROL_OPTIONS_PATH, ENROL_PAGE, RESET_ACCOUNT_PATH, RESET_PAGE } from "./links.js";
import {
  AUTHORIZE_PATH,
  COMPANY_RETURN_PAGE,
  PASSKEY_OPTIONS_PAGE,
  REVOKE_PATH,
  TOKEN_PATH,
} from "./oauthRoutes.js";

// The module's routes the core's per-network limiter guards
// (docs/design/rate-limiter.md), applied by the app before any body is read.
// Discovery, keys, userinfo, end-session, the error and denied pages, the link
// pages' GETs and the assets are not limited: cheap (the company's
// brand is read at most every few seconds), cacheable, or taking no guessable input. Volume in general is the reverse proxy's.
//
// The per-account sign-in limiter (LIMITER.md) is not this: a per-network
// refusal comes before the handler, so it never charges, resets or undoes an
// auth_failure row and checks no password.

// A token endpoint answer that counts against the network's failure bucket:
// a wrong client or a wrong grant (code or refresh token). Not counted:
// invalid_request, invalid_target, unauthorized_client, anything 5xx, and the
// limiter's own 429.
export async function tokenFailure(res: Response): Promise<boolean> {
  if (res.status !== 400 && res.status !== 401) return false;
  const type = (res.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") return false;
  try {
    const body = (await res.json()) as { error?: unknown } | null;
    return body?.error === "invalid_client" || body?.error === "invalid_grant";
  } catch {
    return false;
  }
}

const mediaType = (req: Request) =>
  (req.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();

export function idpLimitedRoutes(config: Config, branding: Branding): LimitedRoute[] {
  const idp = config.idp;
  if (!idp) throw new Error("the limited routes need built-in mode");
  // Read per request: the issuer follows the tenant's address.
  const issuerOrigin = () => new URL((config.idp ?? idp).issuer).origin;
  // A page post spends only once its Origin passes, the check its handler
  // makes first: a hostile page cannot spend its visitor's network budget with
  // cross-site form posts. A forged Origin outside a browser is charged.
  const sameOrigin = (req: Request) => originAllowed(req.headers, issuerOrigin());
  const page = (limitClass: string) => () =>
    errorPage(branding, "rate_limited", { detail: `${limitClass} limit` });
  const json = () =>
    new Response(JSON.stringify({ error: "rate_limited" }), {
      headers: { "content-type": "application/json" },
    });
  // The token and revoke endpoints refuse a foreign Origin themselves, before
  // any work, so it spends nothing here either: a hostile page cannot keep a
  // network's token endpoint closed through its visitors. Every other request
  // spends. A request is refused when its network's failures are spent, and a
  // failure is charged after the answer; under concurrency the failures that
  // slip past the check are bounded by the token class, so token's rate is
  // the effective failure rate then.
  const failure = { limitClass: "token-failure", failed: tokenFailure } as const;
  const notForeign = (req: Request) => !foreignOrigin(req.headers, [issuerOrigin(), ...config.corsOrigins]);
  // The authorize pages: never a cross-site image, fetch or frame.
  const navigable = (req: Request) => !unwantedPageFetch(req.headers);
  const routes: LimitedRoute[] = [
    { method: "POST", path: TOKEN_PATH, limitClass: "token", spends: notForeign, failure },
    { method: "POST", path: REVOKE_PATH, limitClass: "token", spends: notForeign, failure },
    {
      method: "GET",
      path: AUTHORIZE_PATH,
      limitClass: "authorize",
      spends: navigable,
      refusal: page("authorize"),
    },
    {
      method: "GET",
      path: LOGIN_PAGE,
      limitClass: "authorize",
      spends: navigable,
      refusal: page("authorize"),
    },
    // Back from a company's own sign-in server: checking the answer asks that
    // server two things or three.
    {
      method: "GET",
      path: COMPANY_RETURN_PAGE,
      limitClass: "authorize",
      spends: navigable,
      refusal: page("authorize"),
    },
    {
      method: "GET",
      path: CONSENT_PAGE,
      limitClass: "authorize",
      spends: navigable,
      refusal: page("authorize"),
    },
    {
      method: "POST",
      path: CONSENT_PAGE,
      limitClass: "authorize",
      spends: sameOrigin,
      refusal: page("authorize"),
    },
    // Password and passkey sign-in alike: the method is a form field, and the
    // limiter never reads the body.
    { method: "POST", path: LOGIN_PAGE, limitClass: "sign-in", spends: sameOrigin, refusal: page("sign-in") },
    { method: "POST", path: PASSKEY_OPTIONS_PAGE, limitClass: "passkey", spends: sameOrigin, refusal: json },
    { method: "POST", path: RESET_PAGE, limitClass: "reset", spends: sameOrigin, refusal: page("reset") },
    { method: "POST", path: ENROL_PAGE, limitClass: "reset", spends: sameOrigin, refusal: page("reset") },
    { method: "POST", path: RESET_ACCOUNT_PATH, limitClass: "reset", spends: sameOrigin, refusal: json },
    { method: "POST", path: ENROL_OPTIONS_PATH, limitClass: "reset", spends: sameOrigin, refusal: json },
  ];
  if (config.demoVisitors) {
    const demo = page("demo");
    routes.push(
      { method: "GET", path: DEMO_PAGE, limitClass: "authorize", spends: navigable, refusal: demo },
      // It makes a company: a few an hour. Going back to one costs nothing much.
      {
        method: "POST",
        path: DEMO_START_PATH,
        limitClass: "demo-start",
        spends: sameOrigin,
        refusal: () => errorPage(branding, "demo_limited", { detail: "demo-start limit" }),
      },
      { method: "POST", path: DEMO_RETURN_PATH, limitClass: "sign-in", spends: sameOrigin, refusal: demo },
      { method: "GET", path: DEMO_ENTER_PATH, limitClass: "authorize", spends: navigable, refusal: demo },
    );
  }
  if (idp.dcr) {
    // A body of another media type spends no token: the route refuses it anyway.
    routes.push({
      method: "POST",
      path: REGISTER_PATH,
      limitClass: "register",
      spends: (req) => mediaType(req) === "application/json",
    });
  }
  return routes;
}
