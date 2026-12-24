import { randomBytes } from "node:crypto";
import { type Branding, html, layout, type PageOptions, pageResponse } from "./html.js";

// The IdP's error pages: a fixed list of codes, each with fixed text. Nothing
// from the request is ever shown. Each page carries a correlation id that is
// also logged with the code (and the plugin's own description, as JSON), so an
// operator can find the cause without the page echoing anything.

export const IDP_ERRORS = {
  invalid_request:
    "The sign-in request is not valid or has expired. Go back to the application and try again.",
  invalid_client: "The application that sent you here is not known to this server.",
  // A program known by the address of its document (src/idp/clientMetadata.ts).
  client_unchecked:
    "This server could not check the application that sent you here, or does not allow it. Try again in a " +
    "few minutes. If it keeps happening, give your administrator the reference below.",
  client_disabled: "The application that sent you here has been disabled.",
  unauthorized_client: "The application that sent you here may not sign in this way.",
  invalid_redirect: "The application's return address is not registered with this server.",
  unsupported_request: "This kind of sign-in request is not supported.",
  access_denied: "Access was denied.",
  session_invalid: "Your sign-in here cannot be used. Go back to the application and sign in again.",
  forbidden: "The request did not come from this server's own page, so it was refused.",
  signed_out: "You are signed out.",
  link_invalid:
    "This link cannot be used: it has expired, has already been used, or was replaced by a newer one. " +
    "Ask your administrator for a new link.",
  server_error: "Something went wrong. Try again later.",
  // The per-network limiter's refusal (src/idp/limits.ts).
  demo_limited:
    "Many demos were started from your network. Go back to the one you have, or try again in an hour.",
  rate_limited: "Too many requests came from your network. Wait a minute and try again.",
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
  const body = html`<p>${IDP_ERRORS[code]}</p>
<p class="reference">Reference: ${id}</p>`;
  return pageResponse(layout(branding, title, body), {
    ...options,
    status: options.status ?? STATUS[code] ?? 400,
  });
}
