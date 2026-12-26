import { randomBytes } from "node:crypto";
import { type Branding, html, layout, type PageOptions, pageResponse } from "./html.js";
import { waysIn } from "./waysIn.js";

// The IdP's error pages: a fixed list of codes, each with fixed text. Nothing
// from the request is ever shown. Each page carries a correlation id that is
// also logged with the code (and the plugin's own description, as JSON), so an
// operator can find the cause without the page echoing anything.

export const IDP_ERRORS = {
  invalid_request: "This sign-in request has expired or isn't valid. Go back to the app and try again.",
  invalid_client: "This server doesn't know the app that sent you here.",
  // A program known by the address of its document (src/idp/clientMetadata.ts).
  // Why a document could not be fetched stays in the log: anyone may name an
  // address, and the page must not tell them what this server can reach.
  client_unchecked:
    "The app that sent you here couldn't be checked. Try again in a few minutes, or give your administrator the " +
    "reference below.",
  client_not_listed:
    "This server doesn't allow the app that sent you here. To have it allowed, give your administrator the " +
    "reference below.",
  client_unsuitable:
    "The app that sent you here doesn't work with this server. Give your administrator the reference below.",
  client_disabled: "The app that sent you here is turned off.",
  unauthorized_client: "The app that sent you here can't sign in this way.",
  invalid_redirect: "The app's return address isn't registered here.",
  unsupported_request: "This kind of sign-in isn't supported.",
  access_denied: "Access was denied.",
  session_invalid: "Your sign-in can't be used. Go back to the app and sign in again.",
  forbidden: "Refused: the request didn't come from this server's own page.",
  signed_out: "You are signed out.",
  link_invalid:
    "This link has expired, was already used, or was replaced. Ask your administrator for a new one.",
  server_error: "Something went wrong. Try again later.",
  // The per-network limiter's refusal (src/idp/limits.ts).
  demo_limited: "Too many demos from your network. Use the one you have, or try again in an hour.",
  rate_limited: "Too many requests from your network. Wait a minute and try again.",
} as const;

export type IdpErrorCode = keyof typeof IDP_ERRORS;

// The plugin's codes, mapped onto the fixed list. Anything else is invalid_request.
const ALIASES: Record<string, IdpErrorCode> = {
  unsupported_response_type: "unsupported_request",
  unsupported_prompt_select_account: "unsupported_request",
  request_not_supported: "unsupported_request",
  request_uri_not_supported: "unsupported_request",
  invalid_scope: "invalid_request",
  invalid_signature: "invalid_request",
  login_required: "session_invalid",
};

export function errorCodeOf(raw: string | null | undefined): IdpErrorCode {
  if (raw && Object.hasOwn(IDP_ERRORS, raw)) return raw as IdpErrorCode;
  if (raw && Object.hasOwn(ALIASES, raw)) return ALIASES[raw] as IdpErrorCode;
  return "invalid_request";
}

// Pages a person leaves by signing in anew, where the server can say where.
const LEADS_BACK: ReadonlySet<IdpErrorCode> = new Set([
  "invalid_request",
  "session_invalid",
  "signed_out",
  "link_invalid",
]);

// With a "Sign in" link below, in place of going back to an application.
const WITH_WAYS: Partial<Record<IdpErrorCode, string>> = {
  invalid_request: "This sign-in request has expired or isn't valid. Start again.",
  session_invalid: "Your sign-in can't be used. Sign in again.",
};

const STATUS: Partial<Record<IdpErrorCode, number>> = {
  forbidden: 403,
  server_error: 500,
  access_denied: 403,
  signed_out: 200,
  rate_limited: 429,
  demo_limited: 429,
};

// The forbidden details already logged by this process.
const refusalsLogged = new Set<string>();

// Bounded, single-line, JSON-quoted: safe to write to a log.
const loggable = (text: string | null | undefined) => JSON.stringify((text ?? "").slice(0, 200));

export function errorPage(
  branding: Branding,
  code: IdpErrorCode,
  options: PageOptions & { detail?: string | null } = {},
): Response {
  const title =
    code === "signed_out" ? "Signed out" : code === "link_invalid" ? "Link not valid" : "Sign-in problem";
  // A rate-limit refusal, and a refusal of a request another site's page
  // made (Origin, CSRF, a cross-site subresource), is given no reference and
  // not logged per request: a hostile page or a flood would be a log line per
  // request. A forbidden page logs its detail once per process; the core logs
  // each rate-limit class's first refusal.
  if (code === "rate_limited" || code === "demo_limited" || code === "forbidden") {
    if (code === "forbidden" && !refusalsLogged.has(options.detail ?? "")) {
      refusalsLogged.add(options.detail ?? "");
      console.warn(`idp: refused ${loggable(options.detail)}; later ones are not logged`);
    }
    return pageResponse(layout(branding, title, html`<p>${IDP_ERRORS[code]}</p>`), {
      ...options,
      status: options.status ?? STATUS[code] ?? 400,
    });
  }
  const id = randomBytes(8).toString("hex");
  console.warn(`idp: error page ${id}: ${code} ${loggable(options.detail)}`);
  const ways = LEADS_BACK.has(code) ? waysIn(branding) : null;
  const already = ways && code === "link_invalid" ? html`<p>If you have already used it, sign in.</p>` : "";
  const text = (ways && WITH_WAYS[code]) || IDP_ERRORS[code];
  const body = html`<p>${text}</p>
${already}${ways ?? ""}
<p class="reference">Reference: ${id}</p>`;
  return pageResponse(layout(branding, title, body), {
    ...options,
    status: options.status ?? STATUS[code] ?? 400,
  });
}
