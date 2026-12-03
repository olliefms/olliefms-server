// The one way the IdP's pages write HTML: the html tag. Every interpolated
// value is escaped unless it is itself the output of html (Html), and an array
// is the concatenation of its items, each treated the same way. Nothing else
// builds markup, so no input reaches a page unescaped.

export class Html {
  constructor(readonly text: string) {}
  toString(): string {
    return this.text;
  }
}

const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "`": "&#96;",
};

export const escapeHtml = (value: string): string => value.replace(/[&<>"'`]/g, (ch) => ENTITIES[ch] ?? ch);

type Value = Html | string | number | boolean | null | undefined | readonly Value[];

function render(value: Value): string {
  if (value === null || value === undefined || value === false) return "";
  if (value instanceof Html) return value.text;
  if (Array.isArray(value)) return value.map(render).join("");
  return escapeHtml(String(value));
}

export function html(strings: TemplateStringsArray, ...values: Value[]): Html {
  let out = strings[0] ?? "";
  values.forEach((value, i) => {
    out += render(value) + (strings[i + 1] ?? "");
  });
  return new Html(out);
}

// The headers every IdP page carries. formAction: the origins (or schemes) a
// form on the page may send the browser to after 'self' answers: the client's
// redirect URI for this request, already validated. A page with a form sends
// its referrer only to this origin.
export type PageOptions = {
  status?: number;
  formAction?: readonly string[];
  hasForm?: boolean;
  headers?: Headers;
};

// A CSP source for a URL the browser may be sent to after a form: its origin
// for http(s), its scheme for an app's own scheme. Anything that is not
// plainly one of those is left out rather than written into the policy.
export function formActionSource(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    // A host name, an IPv4 address, or a bracketed IPv6 address.
    return /^https?:\/\/([a-z0-9.-]+|\[[0-9a-f:.]+\])(:\d{1,5})?$/i.test(parsed.origin)
      ? parsed.origin
      : null;
  }
  return /^[a-z][a-z0-9+.-]*:$/i.test(parsed.protocol) ? parsed.protocol : null;
}

export function contentSecurityPolicy(formAction: readonly string[] = []): string {
  const sources = ["'self'", ...new Set(formAction)].join(" ");
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self'",
    "connect-src 'self'",
    `form-action ${sources}`,
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export function pageHeaders(options: PageOptions = {}): Headers {
  const headers = new Headers(options.headers);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("pragma", "no-cache");
  headers.set("content-security-policy", contentSecurityPolicy(options.formAction));
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("referrer-policy", options.hasForm ? "same-origin" : "no-referrer");
  return headers;
}

export type Branding = { instanceName: string; hasLogo: boolean };

// The page frame: the instance's name and logo, one stylesheet, and at most
// one script, all from /idp/assets. No inline script, style or handler.
// script: true for the sign-in page's passkey script, or the path of another
// script under /idp/assets.
export function layout(
  branding: Branding,
  title: string,
  body: Html,
  options: { script?: boolean | `/idp/assets/${string}.js` } = {},
): Html {
  const script = options.script === true ? "/idp/assets/passkey.js" : options.script || null;
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · ${branding.instanceName}</title>
<link rel="stylesheet" href="/idp/assets/idp.css">
${script ? html`<script src="${script}" defer></script>` : ""}
</head>
<body>
<main>
<header>${branding.hasLogo ? html`<img src="/idp/assets/logo" alt="" class="logo">` : ""}<p class="instance">${branding.instanceName}</p></header>
<h1>${title}</h1>
${body}
</main>
</body>
</html>`;
}

export function pageResponse(markup: Html, options: PageOptions = {}): Response {
  return new Response(markup.text, { status: options.status ?? 200, headers: pageHeaders(options) });
}
