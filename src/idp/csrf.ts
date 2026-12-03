import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// Cross-site request forgery on the IdP's pages. Every POST must carry an
// Origin equal to the issuer's origin (a missing Origin, or "null", is
// refused), and a token:
//
//   - before a session exists (sign-in, and a one-time link's pages): a signed
//     double-submit, under its own label for each, so a sign-in form's token
//     is no good on a link's form. A random
//     value in the CSRF cookie (__Host- on HTTPS), and in the form the HMAC of
//     that value. A forged form has neither the cookie's value nor the key.
//   - with a session (consent, sign-out): the HMAC of the session's id and
//     what the form acts on (the signed authorization request's signature, or
//     the sign-out), so a token from one session or one request is no good for
//     another.
//
// The key is derived from AUTH_SECRET under its own label, so a token is never
// a value anything else in the server signs.

export type CsrfPurpose = "sign-in" | "link" | "consent" | "logout";
export type PreSessionPurpose = Extract<CsrfPurpose, "sign-in" | "link">;

export class Csrf {
  private key: Buffer | undefined;

  constructor(private readonly secret: string) {}

  private mac(...parts: string[]): string {
    this.key ??= createHmac("sha256", this.secret).update("olliefms idp csrf v1").digest();
    const h = createHmac("sha256", this.key);
    // Length-prefixed, so no two part lists give the same input.
    for (const part of parts) h.update(`${part.length}:${part};`);
    return h.digest("base64url");
  }

  // A fresh double-submit value for the CSRF cookie.
  static newCookieValue(): string {
    return randomBytes(32).toString("base64url");
  }

  // The token a form carries for a cookie value (before a session).
  preSessionToken(cookieValue: string, purpose: PreSessionPurpose = "sign-in"): string {
    return this.mac(purpose, cookieValue);
  }

  // The token a form carries for a session and what the form acts on.
  sessionToken(purpose: Exclude<CsrfPurpose, PreSessionPurpose>, sessionId: string, subject: string): string {
    return this.mac(purpose, sessionId, subject);
  }

  checkPreSession(
    cookieValue: string | undefined,
    token: string | null | undefined,
    purpose: PreSessionPurpose = "sign-in",
  ): boolean {
    if (!cookieValue || !/^[A-Za-z0-9_-]{43}$/.test(cookieValue)) return false;
    return same(this.preSessionToken(cookieValue, purpose), token);
  }

  checkSession(
    purpose: Exclude<CsrfPurpose, PreSessionPurpose>,
    sessionId: string,
    subject: string,
    token: string | null | undefined,
  ): boolean {
    return same(this.sessionToken(purpose, sessionId, subject), token);
  }
}

function same(expected: string, given: string | null | undefined): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Origin must be exactly the issuer's origin. A missing header and "null"
// (a sandboxed or privacy-redirected context) are refused.
export function originAllowed(headers: Headers, issuerOrigin: string): boolean {
  const origin = headers.get("origin");
  return origin !== null && origin !== "null" && origin === issuerOrigin;
}

// A request for an authorize page that is not someone navigating to it: an
// image, script, fetch or frame another site's page made (Sec-Fetch-Site
// cross-site, and a mode other than navigate or a destination other than a
// document), or a speculative prefetch or prerender (Sec-Purpose), from
// anywhere. A top-level navigation from another site (a link, a redirect from
// the client) is not one. A browser that sends no Fetch Metadata is not
// judged. The authorize pages refuse it before any work, and the per-network
// limiter charges nothing for it, so neither a hostile page nor speculation
// rules can spend a visitor's network budget. A frame loses nothing that
// worked: the pages forbid framing, and the IdP cookie is SameSite=Lax, so a
// hidden cross-site frame doing silent renewal (prompt=none) never had a
// session; it now gets the forbidden page instead of login_required.
export function unwantedPageFetch(headers: Headers): boolean {
  const purpose = (headers.get("sec-purpose") ?? "").toLowerCase();
  if (purpose.includes("prefetch") || purpose.includes("prerender")) return true;
  if (headers.get("sec-fetch-site") !== "cross-site") return false;
  const dest = headers.get("sec-fetch-dest");
  return headers.get("sec-fetch-mode") !== "navigate" || (dest !== null && dest !== "document");
}
