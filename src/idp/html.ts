import { createHash } from "node:crypto";
import type { PublicBrand } from "../core/auth/public.js";
import { PAGE_STYLE } from "./assets.js";
import { colorStylePath } from "./company.js";
import type { Apps } from "./waysIn.js";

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

// The headers every IdP page carries. A page with a form sends its referrer
// only to this origin.
export type PageOptions = {
  status?: number;
  hasForm?: boolean;
  headers?: Headers;
};

// The answer to a form that sends the browser to another site: a page of ours
// that moves on by itself. A redirect would not do. Browsers hold every
// redirect after a form to the form page's form-action, and a client's address
// may pass the browser on to another host or into an app, which the browser
// then blocks without a word to the user.
//
// The Location header means nothing to a browser on a 200. It is for programs
// that drive the sign-in without one.
export function leavingPage(branding: Branding, location: string, setCookies: readonly string[]): Response {
  const url = new URL(location);
  const headers = new Headers({ location: url.href });
  for (const cookie of setCookies) headers.append("set-cookie", cookie);
  const body = html`<p>Taking you to <strong>${url.host}</strong>. If an app opens instead, you can close this page.</p>
<p><a href="${url.href}">Continue</a> if nothing happens.</p>`;
  return pageResponse(layout(branding, "One moment", body, { refresh: url.href }), { headers });
}

export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

export function pageHeaders(options: PageOptions = {}): Headers {
  const headers = new Headers(options.headers);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("pragma", "no-cache");
  headers.set("content-security-policy", CONTENT_SECURITY_POLICY);
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("referrer-policy", options.hasForm ? "same-origin" : "no-referrer");
  return headers;
}

// A browser keeps the stylesheet for an hour: a page after an upgrade asks for
// the one it was written with.
const STYLE_VERSION = createHash("sha256").update(PAGE_STYLE).digest("hex").slice(0, 8);

export type Branding = {
  instanceName: string;
  hasLogo: boolean;
  // The company signing in, when it has set a name: shown over the two above.
  readonly company: PublicBrand | null;
  // Where people open the apps, as far as this server knows.
  readonly apps: Apps;
};

// What the page is headed with. The server's own mark stands in for a logo
// nobody has set; a company without one is headed by its name alone.
function heading({ instanceName, hasLogo, company }: Branding): Html {
  const src = company ? company.logoUrl : hasLogo ? "/idp/assets/logo" : null;
  const logo = src
    ? html`<img src="${src}" alt="" class="logo">`
    : company
      ? ""
      : html`<img src="/idp/assets/mark.svg" alt="" class="mark" width="56" height="56">`;
  return html`<header>${logo}<p class="instance">${company?.name ?? instanceName}</p></header>`;
}

// The page frame: the company's or the instance's name and logo, the
// stylesheet and the company's color, and at most one script, all from /idp/assets. No inline script, style or handler.
// script: true for the sign-in page's passkey script, or the path of another
// script under /idp/assets. refresh: where the page moves on to at once.
export function layout(
  branding: Branding,
  title: string,
  body: Html,
  options: { script?: boolean | `/idp/assets/${string}.js`; refresh?: string } = {},
): Html {
  const { company } = branding;
  const script = options.script === true ? "/idp/assets/passkey.js" : options.script || null;
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${options.refresh ? html`<meta http-equiv="refresh" content="0;url=${options.refresh}">` : ""}
<title>${title} · ${company?.name ?? branding.instanceName}</title>
<link rel="stylesheet" href="/idp/assets/idp.css?v=${STYLE_VERSION}">
${company?.mainColor ? html`<link rel="stylesheet" href="${colorStylePath({ mainColor: company.mainColor, menuColor: company.menuColor })}">` : ""}
${script ? html`<script src="${script}" defer></script>` : ""}
</head>
<body>
<main>
${heading(branding)}
<h1>${title}</h1>
${body}
</main>
${company ? html`<footer>${branding.instanceName}</footer>` : ""}
</body>
</html>`;
}

export function pageResponse(markup: Html, options: PageOptions = {}): Response {
  return new Response(markup.text, { status: options.status ?? 200, headers: pageHeaders(options) });
}
