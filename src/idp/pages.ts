import { randomBytes } from "node:crypto";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { and, desc, eq } from "drizzle-orm";
import type { Context } from "hono";
import { compactVerify, createLocalJWKSet } from "jose";
import type { Config, IdpConfig } from "../config.js";
import {
  isScope,
  type PrincipalEnv,
  requestClientNetwork,
  type Scope,
  scopeDef,
  type TrustedProxies,
  tenantSlug,
} from "../core/auth/public.js";
import type { Db } from "../db/client.js";
import { session as sessionTable, user as userTable } from "../db/schema/auth.js";
import { oauthConsent } from "../db/schema/idp.js";
import {
  admitSignIn,
  afterCharge,
  resetSignIn,
  signInFailureKey,
  signInKeys,
  USERNAME_KEY_MAX,
  undoSignIn,
} from "./accountLimit.js";
import { MARK, PAGE_STYLE, PASSKEY_SCRIPT } from "./assets.js";
import { type AuthServer, CONSENT_PAGE, DENIED_PAGE, LOGIN_PAGE } from "./authServer.js";
import type { Logo } from "./branding.js";
import { isStranger } from "./clients.js";
import { colorStyle } from "./company.js";
import {
  ATTEMPT_SECONDS,
  beginAttempt,
  type Holder,
  identify,
  spendAttempt,
  unknownPerson,
} from "./companySignIn/attempts.js";
import { authorizationUrl, ProviderProblem, type Providers } from "./companySignIn/oidc.js";
import { type CompanySignIn, clientOf, liveCompanySignIn } from "./companySignIn/store.js";
import { inBrief, reachesFar, summarize } from "./consentSummary.js";
import { Csrf, originAllowed, unwantedPageFetch } from "./csrf.js";
import { demoDoor, demoPrivacy, isVisitorRole, roleButtons, type VisitorRole } from "./demo.js";
import { errorCodeOf, errorPage } from "./errors.js";
import { assessUserGrant, isOidcScope, splitScope } from "./grant.js";
import { type Branding, type Html, html, layout, leavingPage, pageResponse } from "./html.js";
import { idpNow } from "./idpClock.js";
import {
  clearCookie,
  type IdpSessionState,
  idpCookieNames,
  readCookie,
  resolveIdpSession,
  usableIdpSession,
  withoutCookie,
} from "./idpSession.js";
import { confirmConsent } from "./issuance.js";
import { publishedKeys } from "./keys.js";
import {
  ASSET_PATHS,
  AUTHORIZE_PATH,
  type ClientRow,
  COMPANY_RETURN_PAGE,
  END_SESSION_CONFIRM_PATH,
  END_SESSION_PATH,
  ERROR_PAGE,
  findClient,
  forward,
  isLoopback,
  mayRedirectTo,
  PASSKEY_OPTIONS_PAGE,
  sessionLookup,
  trustedRedirect,
} from "./oauthRoutes.js";
import {
  COMPANY_CONNECT_FAILED,
  COMPANY_SIGN_IN_ONLY,
  SIGN_IN_COMPANY_PATH,
  SIGN_IN_DEMO_PATH,
  SIGN_IN_PASSKEY_OPTIONS_PATH,
  SIGN_IN_PASSKEY_PATH,
  SIGN_IN_PASSWORD_PATH,
} from "./signInPlugin.js";

// The IdP's browser pages: sign-in (password and passkey), consent, sign-out
// confirmation and the error page, plus their script, stylesheet and logo.
//
// Every page is rendered through the html tag (src/idp/html.ts), with a CSP
// that allows no inline script or style, and forms to this origin only. Every
// POST needs an Origin equal to the issuer's and a CSRF token (src/idp/csrf.ts).
// A page acts through the IdP instance's own endpoints, called in process,
// and answers the browser with a 303 to where the instance says to go next, or
// off this server with a page that goes there (leavingPage).

export type PagesDeps = {
  db: Db;
  config: Config;
  authServer: AuthServer;
  proxies: TrustedProxies;
  branding: Branding;
  logo: Logo | null;
  // How companies' own sign-in servers are asked.
  providers: Providers;
};

const LOOKED_UP_USERNAME = new RegExp(`^[a-z0-9._-]{3,${USERNAME_KEY_MAX}}$`);
const PASSKEY_RESPONSE_MAX = 16 * 1024;
const FORM_TYPE = /^application\/x-www-form-urlencoded/i;

// What an OpenID Connect scope means, for the consent page.
const OIDC_DESCRIPTIONS: Record<string, string> = {
  openid: "Confirm who you are",
  profile: "Your name and username",
  email: "Your email address, if you have one here",
  offline_access: "Keep access while you are away (a refresh token)",
};

// Letters of a name a program gave itself that the consent page shows.
const OWN_NAME_SHOWN = 40;

// What the page needs to connect somebody (src/idp/companySignIn/attempts.ts).
type Connecting = { state: string; name: string; shownAs: string };

type JsonRedirect = { redirect?: unknown; url?: unknown };

const isForm = (c: Context) => FORM_TYPE.test(c.req.header("content-type") ?? "");

async function formOf(c: Context): Promise<URLSearchParams | null> {
  if (!isForm(c)) return null;
  const params = new URLSearchParams(await c.req.text());
  for (const key of new Set(params.keys())) if (params.getAll(key).length > 1) return null;
  return params;
}

// The pages a form may redirect to. None of them may answer with a redirect.
const STAYING_PAGES: ReadonlySet<string> = new Set([LOGIN_PAGE, CONSENT_PAGE, DENIED_PAGE, ERROR_PAGE]);

// A 303 to where the IdP instance said to go, with the cookies it set.
function seeOther(location: string, setCookies: readonly string[]): Response {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const cookie of setCookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers });
}

// Where the instance's JSON answer sends the browser, when it is one.
async function redirectOf(res: Response): Promise<string | null> {
  if (res.status !== 200) return null;
  const body = (await res
    .clone()
    .json()
    .catch(() => null)) as JsonRedirect | null;
  return body && body.redirect === true && typeof body.url === "string" && body.url !== "" ? body.url : null;
}

export function mountIdpPages(app: OpenAPIHono<PrincipalEnv>, deps: PagesDeps) {
  const { db, config, authServer, proxies, branding, logo, providers } = deps;
  if (!config.idp) throw new Error("the IdP pages need built-in mode");
  // Read per request: they follow the tenant's address (src/tenancy/urls.ts).
  const liveIdp = () => config.idp as IdpConfig;
  const issuer = () => liveIdp().issuer;
  const issuerOrigin = () => new URL(issuer()).origin;
  const cookies = () => idpCookieNames(issuer());
  const csrf = new Csrf(config.authSecret);
  const lookup = sessionLookup(authServer);
  const session = (headers: Headers) => resolveIdpSession(db, lookup, headers);
  const prefix = config.scopePrefix;
  const door = demoDoor({ db, config });

  const fail = (code: Parameters<typeof errorPage>[1], detail: string, headers?: Headers) =>
    errorPage(branding, code, { detail, ...(headers ? { headers } : {}) });
  const clearSession = () => new Headers({ "set-cookie": clearCookie(cookies().session, cookies().secure) });

  // One of the instance's endpoints, called in process: JSON in, JSON out,
  // with the browser's cookies (never the IdP session cookie unless asked) and
  // the issuer's origin, which the page has already required of the browser.
  const callInstance = (
    path: string,
    body: unknown,
    headers: Headers,
    options: { keepSession?: boolean } = {},
  ) => {
    const sent = options.keepSession ? new Headers(headers) : withoutCookie(headers, cookies().session);
    const out = new Headers();
    const cookie = sent.get("cookie");
    if (cookie) out.set("cookie", cookie);
    const agent = headers.get("user-agent");
    if (agent) out.set("user-agent", agent);
    out.set("origin", issuerOrigin());
    out.set("accept", "application/json");
    out.set("content-type", "application/json");
    return authServer.handler(
      new Request(`${issuer()}${path}`, { method: "POST", headers: out, body: JSON.stringify(body ?? {}) }),
    );
  };

  // The signed authorization request a page carries, or null when the
  // signature does not hold or it has expired.
  const signedQuery = async (raw: string | null | undefined): Promise<URLSearchParams | null> => {
    if (!raw || raw.length > 16 * 1024) return null;
    return (await verifyOAuthQueryParams(raw, config.authSecret)) ? new URLSearchParams(raw) : null;
  };

  // The client and the redirect URI the request was validated to return to.
  const nextStop = async (query: URLSearchParams) => {
    const trusted = await trustedRedirect(db, query.get("client_id"), query.get("redirect_uri"));
    if (!trusted) return null;
    return { client: trusted.client, redirectUri: trusted.redirectUri };
  };

  // ---- Sign-in -----------------------------------------------------------

  // Where a sign-in continues. Off this server, for a client no administrator registered, only
  // once the user just signed in has consented to it (src/idp/oauthRoutes.ts,
  // mayRedirectTo); otherwise our error page, still setting the new session.
  const offServer = (location: string) => new URL(location, issuerOrigin()).origin !== issuerOrigin();

  // The answer to one of our forms that moves the browser on: a redirect only
  // to a page that never answers with one itself, since every redirect that
  // follows still counts as the form's (leavingPage).
  const moveOn = (location: string, setCookies: readonly string[]) => {
    const url = new URL(location, issuerOrigin());
    return url.origin === issuerOrigin() && STAYING_PAGES.has(url.pathname)
      ? seeOther(location, setCookies)
      : leavingPage(branding, url.href, setCookies);
  };

  const continueTo = async (location: string, setCookies: string[], client: ClientRow) => {
    if (!isStranger(client) || !offServer(location)) return moveOn(location, setCookies);
    const signedIn = await session(
      new Headers({ cookie: setCookies.map((line) => line.split(";")[0]).join("; ") }),
    );
    const userId = signedIn.state === "ok" ? signedIn.session.userId : null;
    if (await mayRedirectTo(db, client, userId)) return moveOn(location, setCookies);
    const headers = new Headers();
    for (const cookie of setCookies) headers.append("set-cookie", cookie);
    const error = new URL(location).searchParams.get("error");
    return errorPage(branding, errorCodeOf(error), {
      detail: "sign-in: unregistered client before consent",
      headers,
    });
  };

  const csrfCookieLine = (value: string) =>
    `${cookies().csrf}=${value}; Path=/; HttpOnly; SameSite=Lax${cookies().secure ? "; Secure" : ""}`;

  // The host of a metadata client's id is what is known of it: beside its name.
  const continuing = (client: ClientRow) => {
    const host = client.kind === "metadata" ? new URL(client.clientId).host : null;
    if (host) return html`<p>to continue to ${client.name ? html`${client.name} (${host})` : host}</p>`;
    // Its name is already at the head or foot of the page.
    if (client.name === branding.instanceName) return "";
    return client.name ? html`<p>to continue to ${client.name}</p>` : "";
  };

  // What a page answers a form with, and the CSRF cookie when it is new.
  const signInResponse = (
    title: string,
    body: Html,
    input: { csrfValue: string; setCsrfCookie: boolean; status?: number },
  ) => {
    const headers = new Headers();
    if (input.setCsrfCookie) headers.append("set-cookie", csrfCookieLine(input.csrfValue));
    return pageResponse(layout(branding, title, body, { script: true }), {
      status: input.status ?? 200,
      hasForm: true,
      headers,
    });
  };

  // A visitor's own demo: three buttons and no password (src/idp/demo.ts).
  const renderDemoSignIn = (input: {
    oauthQuery: string;
    csrfValue: string;
    setCsrfCookie: boolean;
    status?: number;
  }) =>
    signInResponse(
      "Who do you want to be?",
      html`<p>This is a demo. Everything in it is made up.</p>
<form method="post" action="${LOGIN_PAGE}" class="roles">
<input type="hidden" name="oauth_query" value="${input.oauthQuery}">
<input type="hidden" name="csrf" value="${csrf.preSessionToken(input.csrfValue)}">
<input type="hidden" name="method" value="demo">
${roleButtons()}</form>
${demoPrivacy(config)}`,
      input,
    );

  const renderSignIn = (input: {
    oauthQuery: string;
    client: ClientRow;
    csrfValue: string;
    setCsrfCookie: boolean;
    message?: string;
    username?: string;
    status?: number;
    // A demo's front door: what comes before the form for those with an account.
    demo?: Html;
    // The company's own sign-in server, when it has one.
    company?: CompanySignIn | null;
    // Somebody that server vouched for whom nobody knows here yet: signing in
    // now connects the two.
    connecting?: Connecting | null;
  }) => {
    const token = csrf.preSessionToken(input.csrfValue);
    const local = config.authLocalSignIn;
    const { company = null, connecting = null } = input;
    const hidden = html`<input type="hidden" name="oauth_query" value="${input.oauthQuery}">
<input type="hidden" name="csrf" value="${token}">
${connecting ? html`<input type="hidden" name="connecting" value="${connecting.state}">` : ""}`;
    const own = html`${
      local
        ? html`<form method="post" action="${LOGIN_PAGE}">
${hidden}
<input type="hidden" name="method" value="password">
<label for="username">Username</label>
<input type="text" id="username" name="username" autocomplete="username webauthn" autocapitalize="none" spellcheck="false" required value="${input.username ?? ""}">
<label for="password">Password</label>
<input type="password" id="password" name="password" autocomplete="current-password" required>
<button type="submit">${connecting ? "Connect and sign in" : "Sign in"}</button>
</form>`
        : ""
    }
<form method="post" action="${LOGIN_PAGE}" id="passkey-form">
${hidden}
<input type="hidden" name="method" value="passkey">
<input type="hidden" name="passkey_response" value="">
<button type="button" id="passkey-button" hidden>Sign in with a passkey</button>
<p id="passkey-status" role="status"></p>
</form>
${local ? "" : html`<noscript><p>Passkey sign-in needs JavaScript.</p></noscript>`}`;
    const message = input.message ? html`<p class="error" role="alert">${input.message}</p>` : "";
    if (connecting) {
      return signInResponse(
        "Connect your account",
        html`${message}<p>${connecting.name} knows you as <strong>${connecting.shownAs}</strong>, and no account here is
connected to that yet. Sign in once the way you did before, and from then on ${connecting.name} is enough.</p>
<p>If that isn't you, or you have no account here, ask your administrator.</p>
${own}`,
        input,
      );
    }
    const there = company
      ? html`<form method="post" action="${LOGIN_PAGE}" class="company">
${hidden}
<input type="hidden" name="method" value="company">
<button type="submit">Sign in with ${company.name}</button>
</form>`
      : "";
    const here = company
      ? html`<details${input.username !== undefined ? html` open` : ""}>
<summary>${company.required ? "Administrators: sign in here" : "Use a password or passkey"}</summary>
${own}
</details>`
      : own;
    const body = html`${continuing(input.client)}
${message}
${there}${here}`;
    if (!input.demo) return signInResponse("Sign in", body, input);
    const folded = html`${input.demo}
<details${input.message ? html` open` : ""}>
<summary>Sign in with an account</summary>
${body}
</details>`;
    return signInResponse("Try the demo", folded, input);
  };

  // The CSRF cookie's value, made when the browser has none.
  const csrfValueOf = (headers: Headers) => {
    const current = readCookie(headers, cookies().csrf);
    if (current && /^[A-Za-z0-9_-]{43}$/.test(current)) return { value: current, fresh: false };
    return { value: Csrf.newCookieValue(), fresh: true };
  };

  // ---- The company's own sign-in server ------------------------------------

  const returnAddress = () => `${issuerOrigin()}${COMPANY_RETURN_PAGE}`;

  type Pending = {
    company: CompanySignIn;
    oauthQuery: string;
    client: ClientRow;
    csrfValue: string;
  };

  // The sign-in page again, after the company's server let someone down. The
  // log says how, by the reference on the page.
  const companyFailed = (pending: Pending, reason: string, say?: string) => {
    const id = randomBytes(8).toString("hex");
    console.warn(`idp: company sign-in ${id}: ${tenantSlug()}: ${reason}`);
    return renderSignIn({
      ...pending,
      setCsrfCookie: false,
      status: 502,
      message: `${say ?? `Signing in with ${pending.company.name} did not work. Try again.`} Reference: ${id}`,
    });
  };

  // An app that wants a fresh sign-in gets one, though the provider ignored it.
  // One that doesn't say when it was is refused only where it must say
  // (OpenID Connect Core 3.1.2.1, max_age).
  const wantsLogin = (query: URLSearchParams) => splitScope(query.get("prompt")).includes("login");
  const maxAgeOf = (query: URLSearchParams) => {
    const value = query.get("max_age");
    return value !== null && /^\d{1,9}$/.test(value) ? value : null;
  };
  const freshEnough = (query: URLSearchParams, at: Date | null, attemptExpires: Date) => {
    const slack = 60_000;
    const maxAge = maxAgeOf(query);
    if (maxAge !== null && (!at || idpNow().getTime() - at.getTime() > Number(maxAge) * 1000 + slack))
      return false;
    const left = attemptExpires.getTime() - ATTEMPT_SECONDS * 1000;
    return !(wantsLogin(query) && at && at.getTime() < left - slack);
  };

  const startCompany = async (
    input: Omit<Pending, "company"> & { company: CompanySignIn | null; query: URLSearchParams },
    askApps = true,
  ) => {
    const { company, query, ...rest } = input;
    if (!company) return fail("invalid_request", "sign-in post: no sign-in server of the company's own");
    const pending = { ...rest, company };
    try {
      const provider = await providers.of(company.issuer);
      // Nobody is sent off for an answer that can't be checked.
      clientOf(config.modules.secretKey, company);
      const appsScope = askApps ? company.appsScope : null;
      const attempt = await beginAttempt(db, company, rest.csrfValue, rest.oauthQuery, appsScope !== null);
      const url = authorizationUrl(provider, {
        ...attempt,
        clientId: company.clientId,
        redirectUri: returnAddress(),
        prompt: wantsLogin(query) ? "login" : null,
        maxAge: maxAgeOf(query),
        appsScope,
      });
      // A page, not a redirect: a form led here (leavingPage).
      return leavingPage(branding, url, []);
    } catch (err) {
      if (!(err instanceof ProviderProblem)) throw err;
      return companyFailed(pending, err.message);
    }
  };

  // Back from the company's server. Who may stand here is judged by the state
  // and this browser's own cookie together, once, before anything is asked of
  // the server the answer names.
  app.get(COMPANY_RETURN_PAGE, async (c) => {
    const headers = c.req.raw.headers;
    if (unwantedPageFetch(headers)) return fail("forbidden", "company return: not a navigation");
    const params = new URL(c.req.url).searchParams;
    for (const key of new Set(params.keys())) {
      if (params.getAll(key).length > 1) return fail("invalid_request", "company return: repeated parameter");
    }
    const holder = { state: params.get("state") ?? "", browser: readCookie(headers, cookies().csrf) ?? "" };
    const attempt = await spendAttempt(db, holder);
    if (!attempt) return fail("invalid_request", "company return: no such sign-in in this browser");
    const { oauthQuery } = attempt;
    const query = await signedQuery(oauthQuery);
    if (!query) return fail("invalid_request", "company return: the request expired");
    const next = await nextStop(query);
    if (!next) return fail("invalid_redirect", "company return: no trusted redirect");
    const company = await liveCompanySignIn(db);
    if (!company || company.configId !== attempt.configId)
      return fail("invalid_request", "company return: the sign-in server was changed");
    const pending = { company, oauthQuery, client: next.client, csrfValue: holder.browser };
    try {
      const provider = await providers.of(company.issuer);
      const from = params.get("iss");
      if (from === null ? provider.namesItself : from !== company.issuer)
        return companyFailed(pending, "the answer names another issuer, or none");
      const refusal = params.get("error");
      // Nobody is kept out by a mistyped scope for the list of apps: once more,
      // without it.
      if (refusal === "invalid_scope" && attempt.appsAsked) {
        console.warn(`idp: company sign-in: ${tenantSlug()}: the provider refused the scope for apps`);
        return startCompany({ ...pending, query }, false);
      }
      if (refusal !== null) {
        const known = /^[a-z_]{1,40}$/.test(refusal) ? refusal : "an error";
        return companyFailed(pending, `the provider answered ${known}`);
      }
      const person = await providers.personOf(clientOf(config.modules.secretKey, company), {
        code: params.get("code") ?? "",
        codeVerifier: attempt.codeVerifier,
        nonce: attempt.nonce,
        redirectUri: returnAddress(),
        appsAsked: attempt.appsAsked,
      });
      if (!freshEnough(query, person.signedInAt, attempt.expiresAt))
        return companyFailed(pending, "the provider did not ask for the fresh sign-in the app wants");
      const who = await identify(db, attempt, person);
      if (who === "stale") return fail("invalid_request", "company return: the sign-in server was changed");
      if (who === "unknown") {
        return renderSignIn({
          ...pending,
          setCsrfCookie: false,
          connecting: { state: holder.state, name: company.name, shownAs: person.shownAs },
        });
      }
    } catch (err) {
      if (!(err instanceof ProviderProblem)) throw err;
      return companyFailed(pending, err.message);
    }
    const res = await callInstance(SIGN_IN_COMPANY_PATH, { ...holder, oauth_query: oauthQuery }, headers);
    const location = await redirectOf(res);
    if (location) return continueTo(location, res.headers.getSetCookie(), next.client);
    if (res.status === 401)
      return companyFailed(
        pending,
        "the account is not active",
        "Your account here is switched off. Ask your administrator.",
      );
    return fail("server_error", `company sign-in: instance answered ${res.status}`);
  });

  app.get(LOGIN_PAGE, async (c) => {
    if (unwantedPageFetch(c.req.raw.headers)) return fail("forbidden", "sign-in page: not a navigation");
    const raw = new URL(c.req.url).search.slice(1);
    const query = await signedQuery(raw);
    if (!query) return fail("invalid_request", "sign-in page: signature");
    const next = await nextStop(query);
    if (!next) return fail("invalid_redirect", "sign-in page: no trusted redirect");
    const value = csrfValueOf(c.req.raw.headers);
    const shown = { oauthQuery: raw, csrfValue: value.value, setCsrfCookie: value.fresh };
    const demo = await door.kind();
    if (demo === "visitor") return renderDemoSignIn(shown);
    const company = await liveCompanySignIn(db);
    return renderSignIn({
      ...shown,
      client: next.client,
      company,
      ...(demo ? { demo: await door.frontDoor(c.req.raw.headers, csrf.preSessionToken(value.value)) } : {}),
    });
  });

  app.post(PASSKEY_OPTIONS_PAGE, async (c) => {
    const refused = (status: 400 | 403) =>
      c.json({ error: "refused" }, status, { "cache-control": "no-store" });
    if (!originAllowed(c.req.raw.headers, issuerOrigin())) return refused(403);
    const form = await formOf(c);
    if (!form) return refused(400);
    if (!csrf.checkPreSession(readCookie(c.req.raw.headers, cookies().csrf), form.get("csrf"))) {
      return refused(403);
    }
    const res = await callInstance(SIGN_IN_PASSKEY_OPTIONS_PATH, {}, c.req.raw.headers);
    if (res.status !== 200) return refused(400);
    const options = await res.json();
    return c.json(options, 200, { "cache-control": "no-store" });
  });

  app.post(LOGIN_PAGE, async (c) => {
    const headers = c.req.raw.headers;
    if (!originAllowed(headers, issuerOrigin())) return fail("forbidden", "sign-in post: origin");
    const form = await formOf(c);
    if (!form) return fail("invalid_request", "sign-in post: not a form");
    const csrfValue = readCookie(headers, cookies().csrf);
    if (!csrfValue || !csrf.checkPreSession(csrfValue, form.get("csrf"))) {
      return fail("forbidden", "sign-in post: csrf");
    }
    const oauthQuery = form.get("oauth_query") ?? "";
    const query = await signedQuery(oauthQuery);
    if (!query) return fail("invalid_request", "sign-in post: signature");
    const next = await nextStop(query);
    if (!next) return fail("invalid_redirect", "sign-in post: no trusted redirect");
    const method = form.get("method");
    const kind = await door.kind();
    if (kind === "visitor" || method === "demo") {
      const role = form.get("role");
      if (kind !== "visitor" || method !== "demo" || !isVisitorRole(role))
        return fail("invalid_request", "sign-in post: method");
      const res = await callInstance(SIGN_IN_DEMO_PATH, { role, oauth_query: oauthQuery }, headers);
      const location = await redirectOf(res);
      if (location) return continueTo(location, res.headers.getSetCookie(), next.client);
      if (res.status === 401)
        return renderDemoSignIn({ oauthQuery, csrfValue, setCsrfCookie: false, status: 401 });
      return fail("server_error", `demo sign-in: instance answered ${res.status}`);
    }
    const demo = kind ? await door.frontDoor(headers, csrf.preSessionToken(csrfValue)) : undefined;
    const company = await liveCompanySignIn(db);
    if (method === "company")
      return startCompany({ company, oauthQuery, query, client: next.client, csrfValue });
    // Somebody waiting to be connected. Gone (ten minutes, or done already):
    // nothing is signed in either, or the two would stay apart unnoticed.
    let holder: Holder | null = null;
    let connecting: Connecting | null = null;
    const state = form.get("connecting");
    if (state !== null) {
      holder = { state, browser: csrfValue };
      const person = company ? await unknownPerson(db, holder) : null;
      if (!person || !company) return fail("invalid_request", "sign-in post: nobody to connect");
      connecting = { state, name: company.name, shownAs: person.shownAs };
    }
    const again = (message: string, status: number, username?: string) =>
      renderSignIn({
        ...(demo ? { demo } : {}),
        company,
        connecting,
        oauthQuery,
        client: next.client,
        csrfValue,
        setCsrfCookie: false,
        message,
        status,
        ...(username !== undefined ? { username } : {}),
      });

    // The account proved itself and may not come in this way, or not with this
    // person: said only now. The answer to give, or null for any other refusal.
    const heldBack = async (res: Response, username?: string) => {
      if (res.status !== 403 && res.status !== 409) return null;
      const { code } = (await res
        .clone()
        .json()
        .catch(() => ({}))) as { code?: unknown };
      if (code === COMPANY_SIGN_IN_ONLY && company)
        return again(`Your company signs in with ${company.name}. Use the button above.`, 403, username);
      if (code === COMPANY_CONNECT_FAILED && company)
        return again(
          `That account is already connected to somebody else at ${company.name}. Ask your administrator.`,
          409,
          username,
        );
      return null;
    };
    const entering = { oauth_query: oauthQuery, ...(holder ? { connecting: holder } : {}) };

    if (method === "password") {
      // Before any limiter write or hash, and the same whatever was sent.
      if (!config.authLocalSignIn) return again("Password sign-in is turned off. Use a passkey.", 403);
      const typed = form.get("username") ?? "";
      const password = form.get("password") ?? "";
      if (typed === "" || password === "") {
        return again("Enter your username and password.", 400, typed);
      }
      // Lowercased as the username plugin normalises it, before the limiter
      // key and the lookup: "Dana" is dana. The form shows what was typed.
      const username = typed.toLowerCase();
      const wrong = () => again("The username or password is not correct.", 401, typed);
      // A name no account can have: refused with the same answer, no row, no hash.
      if (!LOOKED_UP_USERNAME.test(username) || password.length > 1024) return wrong();
      const keys = signInKeys(signInFailureKey(username), requestClientNetwork(c, proxies));
      const charge = await admitSignIn(db, keys);
      if (!charge.ok) {
        const seconds = Math.max(1, Math.ceil(charge.waitSeconds));
        const wait =
          seconds < 60
            ? `${seconds} second${seconds === 1 ? "" : "s"}`
            : `${Math.ceil(seconds / 60)} minute${seconds <= 60 ? "" : "s"}`;
        const res = again(`Too many sign-in attempts for this username. Try again in ${wait}.`, 429, typed);
        res.headers.set("retry-after", String(seconds));
        return res;
      }
      // Only a success or a wrong password (the instance's 401) settles the
      // charge. Any other answer, or an error, puts every row back, the pace
      // included, so it delays no other network.
      const outcome = await afterCharge(db, charge, async () => {
        const res = await callInstance(SIGN_IN_PASSWORD_PATH, { username, password, ...entering }, headers);
        const location = await redirectOf(res);
        if (location) {
          const [user] = await db
            .select({ id: userTable.id })
            .from(userTable)
            .where(eq(userTable.username, username))
            .limit(1);
          if (user) await resetSignIn(db, charge, user.id);
          return continueTo(location, res.headers.getSetCookie(), next.client);
        }
        if (res.status === 401) return wrong();
        await undoSignIn(db, charge, res.status);
        const held = await heldBack(res, typed);
        if (held) return held;
        return fail("server_error", `sign-in: instance answered ${res.status}`);
      }).catch((error: unknown) => {
        console.error("idp: password sign-in failed", error);
        return null;
      });
      return outcome ?? fail("server_error", "sign-in: instance error");
    }

    if (method === "passkey") {
      const raw = form.get("passkey_response") ?? "";
      let response: unknown;
      try {
        if (raw.length === 0 || raw.length > PASSKEY_RESPONSE_MAX) throw new Error("size");
        response = JSON.parse(raw);
      } catch {
        return again("Passkey sign-in did not complete. Try again.", 400);
      }
      if (!response || typeof response !== "object" || Array.isArray(response)) {
        return again("Passkey sign-in did not complete. Try again.", 400);
      }
      // A passkey never consults the password limiter: the owner keeps a way in.
      const res = await callInstance(SIGN_IN_PASSKEY_PATH, { response, ...entering }, headers);
      const location = await redirectOf(res);
      if (location) return continueTo(location, res.headers.getSetCookie(), next.client);
      if (res.status === 401 || res.status === 400) return again("Passkey sign-in failed.", 401);
      const held = await heldBack(res);
      if (held) return held;
      return fail("server_error", `passkey sign-in: instance answered ${res.status}`);
    }
    return fail("invalid_request", "sign-in post: method");
  });

  // ---- Consent -----------------------------------------------------------

  // The signed-in IdP session a consent or sign-out page acts for, or the page
  // that refuses instead.
  const requireSession = (state: IdpSessionState) => {
    if (state.state === "ok") return { session: state.session };
    if (state.state === "refused") {
      return {
        refusal: fail("session_invalid", "page with a session that is not an IdP session", clearSession()),
      };
    }
    if (state.state === "inactive") return { refusal: fail("access_denied", "page for an inactive account") };
    return { refusal: fail("session_invalid", "page with no IdP session") };
  };

  const describeScope = (name: string): { name: string; description: string } => {
    if (isOidcScope(name)) return { name, description: OIDC_DESCRIPTIONS[name] ?? name };
    const short = name.startsWith(prefix) ? (name.slice(prefix.length) as Scope) : (name as Scope);
    return { name, description: isScope(short) ? scopeDef(short).description : name };
  };

  // A name a program gave itself: shown in quotation marks it can't close, on one
  // line, and cut short, so that it can't pass for words of this page.
  const ownWord = (name: string) => {
    const line = name.replace(/[\p{Quotation_Mark}\s]+/gu, " ").trim();
    const letters = [...line];
    return html`\u201C${letters.length > OWN_NAME_SHOWN ? `${letters.slice(0, OWN_NAME_SHOWN).join("")}\u2026` : line}\u201D`;
  };

  // Who asks. The heading names what is known: the name an admin registered, or
  // the host a program's document is at (IDP_CIMD). A program on the user's own
  // computer can't prove either, nor can one that registered itself (IDP_DCR),
  // and what they call themselves comes after, as their own word.
  const whoAsks = (client: ClientRow, redirectUri: string) => {
    const to = new URL(redirectUri);
    const host = client.kind === "metadata" ? new URL(client.clientId).host : null;
    if (host === null && client.kind !== "dynamic") {
      const operators = html`<p>It is an application of this server's operator.</p>\n`;
      return { who: client.name ?? client.clientId, about: client.skipConsent ? operators : html`` };
    }
    const local = isLoopback(to);
    const calls = client.name ? html`It calls itself ${ownWord(client.name)}` : null;
    const about = [
      host === null
        ? html`${calls ?? "It gives no name"}, and registered itself here as <code>${client.clientId}</code>. `
        : local
          ? html`${calls ?? "It says it is"} from <strong>${host}</strong>, which cannot be checked. The answer goes to ${to.host}. `
          : calls && html`${calls}. `,
      !local && to.host !== host ? html`The answer goes to <strong>${to.host}</strong>. ` : null,
    ].filter((part) => part !== null);
    return {
      who: local ? "a program on this computer" : (host ?? "an unverified program"),
      about: html`<p>${about}</p>
<p class="notice">Allow this only if you just started this sign-in yourself${local ? ", from a program you trust" : ""}.</p>
`,
    };
  };

  const shortScope = (name: string) => (name.startsWith(prefix) ? name.slice(prefix.length) : name);

  // What it could do, in a few plain words (src/idp/consentSummary.ts), then every
  // scope, folded. An open list scrolls in a box of its own, so that Allow and
  // Deny stay near.
  const scopeSummary = (names: readonly string[]) => {
    const { far, change, remove, see } = summarize(names.map(shortScope));
    const everyday = inBrief({ change, remove, see });
    const sentences = [
      ...(everyday ? [`It can ${far.length ? "also " : ""}${everyday}.`] : []),
      ...(names.includes("offline_access") ? ["It stays connected while you are away."] : []),
    ];
    const reach = (name: string) => Number(reachesFar(shortScope(name)));
    const listed = [...names].sort((a, b) => reach(b) - reach(a));
    return html`${
      far.length
        ? html`<p>It can:</p>\n<ul class="far">\n${far.map((line) => html`<li>${line}</li>\n`)}</ul>\n`
        : ""
    }${sentences.length ? html`<p>${sentences.join(" ")}</p>\n` : ""}<details>
<summary>Show details</summary>
<div class="scopes" role="region" aria-label="Every permission" tabindex="0">
<ul>
${listed.map(describeScope).map((scope) => html`<li>${scope.description} <code>${scope.name}</code></li>\n`)}</ul>
</div>
</details>`;
  };

  // The same request again, asking only for what the user holds, when the user
  // has allowed all of that; null when there is something to ask. The instance
  // compares the consent with everything a client asks for, held or not, so one
  // that asks for every scope would be asked about for ever. The instance still
  // judges the new request, and the consent stays as the user gave it. It asks
  // for less than this one, so it can't come back here for the same reason. A
  // client that wants the question (prompt) gets it.
  const askingOnlyFor = async (
    query: URLSearchParams,
    client: ClientRow,
    userId: string,
    scopes: readonly string[],
  ): Promise<string | null> => {
    const requested = splitScope(query.get("scope"));
    if (client.kind === "metadata" || query.has("prompt")) return null;
    if (requested.every((scope) => scopes.includes(scope))) return null;
    const [consent] = await db
      .select({ scopes: oauthConsent.scopes })
      .from(oauthConsent)
      .where(and(eq(oauthConsent.clientId, client.clientId), eq(oauthConsent.userId, userId)))
      .orderBy(desc(oauthConsent.updatedAt))
      .limit(1);
    if (!consent || !scopes.every((scope) => consent.scopes.includes(scope))) return null;
    const params = new URLSearchParams(query);
    // What the instance added to sign the request.
    for (const name of ["sig", "exp", "ba_iat", "ba_pl", "ba_param"]) params.delete(name);
    params.set("scope", scopes.join(" "));
    return `${AUTHORIZE_PATH}?${params}`;
  };

  app.get(CONSENT_PAGE, async (c) => {
    if (unwantedPageFetch(c.req.raw.headers)) return fail("forbidden", "consent page: not a navigation");
    const raw = new URL(c.req.url).search.slice(1);
    const query = await signedQuery(raw);
    if (!query) return fail("invalid_request", "consent page: signature");
    const next = await nextStop(query);
    if (!next) return fail("invalid_redirect", "consent page: no trusted redirect");
    const current = requireSession(await session(c.req.raw.headers));
    if (current.refusal) return current.refusal;
    const { session: signedIn } = current;
    const assessed = await assessUserGrant(db, prefix, {
      userId: signedIn.userId,
      sessionId: signedIn.id,
      clientId: next.client.clientId,
      requested: splitScope(query.get("scope")),
    });
    if (!assessed.ok) return fail("access_denied", `consent page: ${assessed.refusal}`);
    const narrowed = await askingOnlyFor(query, next.client, signedIn.userId, assessed.grant.scopes);
    // Not a redirect: the sign-in form may have led here, and authorize leads on
    // to the client.
    if (narrowed) return leavingPage(branding, new URL(narrowed, issuerOrigin()).href, []);
    const token = csrf.sessionToken("consent", signedIn.id, query.get("sig") ?? "");
    const { who, about } = whoAsks(next.client, next.redirectUri);
    const body = html`${about}${scopeSummary(assessed.grant.scopes)}
<form method="post" action="${CONSENT_PAGE}" class="consent">
<input type="hidden" name="oauth_query" value="${raw}">
<input type="hidden" name="csrf" value="${token}">
<input type="hidden" name="scope" value="${assessed.grant.scopes.join(" ")}">
<div class="actions">
<button type="submit" name="decision" value="accept">Allow</button>
<button type="submit" name="decision" value="deny">Deny</button>
</div>
</form>`;
    return pageResponse(layout(branding, `Allow ${who} to act as you?`, body), {
      hasForm: true,
    });
  });

  app.post(CONSENT_PAGE, async (c) => {
    const headers = c.req.raw.headers;
    if (!originAllowed(headers, issuerOrigin())) return fail("forbidden", "consent post: origin");
    const form = await formOf(c);
    if (!form) return fail("invalid_request", "consent post: not a form");
    const oauthQuery = form.get("oauth_query") ?? "";
    const query = await signedQuery(oauthQuery);
    if (!query) return fail("invalid_request", "consent post: signature");
    const current = requireSession(await session(headers));
    if (current.refusal) return current.refusal;
    const { session: signedIn } = current;
    if (!csrf.checkSession("consent", signedIn.id, query.get("sig") ?? "", form.get("csrf"))) {
      return fail("forbidden", "consent post: csrf");
    }
    const decision = form.get("decision");
    if (decision !== "accept" && decision !== "deny")
      return fail("invalid_request", "consent post: decision");
    // What is stored is what the page showed (carried in the form) and what
    // the rule gives now, both: a field tampered with can only shrink it, and
    // a promotion since the page loaded adds nothing the user did not see.
    // The plugin replaces any earlier consent row's scopes with this list.
    let scope: string | undefined;
    if (decision === "accept") {
      const assessed = await assessUserGrant(db, prefix, {
        userId: signedIn.userId,
        sessionId: signedIn.id,
        clientId: query.get("client_id") ?? "",
        requested: splitScope(query.get("scope")),
      });
      if (!assessed.ok) return fail("access_denied", `consent post: ${assessed.refusal}`);
      const shown = new Set(splitScope(form.get("scope")));
      const granted = assessed.grant.scopes.filter((name) => shown.has(name));
      if (!granted.some((name) => !isOidcScope(name))) {
        return fail("access_denied", "consent post: no API scope shown and still held");
      }
      scope = granted.join(" ");
    }
    const res = await callInstance(
      "/oauth2/consent",
      { accept: decision === "accept", oauth_query: oauthQuery, ...(scope !== undefined ? { scope } : {}) },
      headers,
      { keepSession: true },
    );
    // The plugin stores the consent before it makes the code, so a disable
    // committing in between would leave it behind: once the plugin has
    // answered, a user no longer active holds none (src/idp/issuance.ts).
    if (!(await confirmConsent(db, signedIn.userId)))
      return fail("access_denied", "consent: account inactive");
    const location = await redirectOf(res);
    if (location) {
      // Accepting has stored the consent by now; a denial stores none, so a
      // client that registered itself is not told of it: the answer is ours.
      if (offServer(location)) {
        const next = await nextStop(query);
        // A metadata client's user has just been shown this very address.
        const answered = next?.client.kind === "metadata" && decision === "accept";
        if (!next || !(answered || (await mayRedirectTo(db, next.client, signedIn.userId)))) {
          return fail("access_denied", "consent post: unregistered client without consent");
        }
      }
      return moveOn(location, res.headers.getSetCookie());
    }
    return fail("server_error", `consent: instance answered ${res.status}`);
  });

  // ---- Sign-out (RP-initiated logout) ------------------------------------

  // A hint, verified as this issuer's ID token by signature, issuer and
  // audience, whether or not it has expired (RP-Initiated Logout §4: an
  // expired hint still says who asked). Null when it is not one.
  const readHint = async (hint: string) => {
    try {
      const { payload, protectedHeader } = await compactVerify(
        hint,
        createLocalJWKSet({ keys: (await publishedKeys(db, liveIdp())) as never[] }),
        { algorithms: ["RS256", "ES256"] },
      );
      // An access token is not an ID token, though it is signed by the same key.
      if (protectedHeader.typ?.toLowerCase().includes("at+jwt")) return null;
      const claims = JSON.parse(new TextDecoder().decode(payload)) as Record<string, unknown>;
      if (claims.iss !== issuer()) return null;
      const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      const clientId = aud.length === 1 && typeof aud[0] === "string" ? aud[0] : null;
      if (!clientId || typeof claims.sub !== "string" || typeof claims.sid !== "string") return null;
      if (typeof claims.exp !== "number") return null;
      return {
        clientId,
        sub: claims.sub,
        sid: claims.sid,
        expired: claims.exp * 1000 <= Date.now(),
      };
    } catch {
      return null;
    }
  };

  const sessionLives = async (id: string) => {
    const [row] = await db
      .select({ id: sessionTable.id })
      .from(sessionTable)
      .where(and(eq(sessionTable.id, id), usableIdpSession()))
      .limit(1);
    return row !== undefined;
  };

  // The post-logout address a request names, when its client registered it.
  const logoutTarget = (client: ClientRow | undefined, uri: string | null, state: string | null) => {
    if (!client || client.disabled || !client.enableEndSession || !uri) return null;
    if (!(client.postLogoutRedirectUris ?? []).includes(uri)) return null;
    let url: URL;
    try {
      url = new URL(uri);
    } catch {
      return null;
    }
    if (state !== null) url.searchParams.set("state", state);
    return url.toString();
  };

  const signedOutPage = (setCookies: readonly string[] = []) => {
    const headers = new Headers();
    for (const cookie of setCookies) headers.append("set-cookie", cookie);
    return errorPage(branding, "signed_out", { detail: "signed out", headers });
  };

  const logoutConfirmationPage = (sessionId: string, setCookies: string[]) => {
    const token = csrf.sessionToken("logout", sessionId, "end-session");
    const body = html`<p>Do you want to sign out of ${branding.company?.name ?? branding.instanceName} in this browser?</p>
<form method="post" action="${END_SESSION_CONFIRM_PATH}">
<input type="hidden" name="csrf" value="${token}">
<button type="submit">Sign out</button>
</form>`;
    const headers = new Headers();
    for (const cookie of setCookies) headers.append("set-cookie", cookie);
    return pageResponse(layout(branding, "Sign out?", body), {
      hasForm: true,
      headers,
    });
  };

  // RP-initiated logout. Nothing is ended without the browser's own IdP
  // session: a hint ends only the session the request's cookie carries (sid
  // and sub both), and anything short of an unexpired hint for
  // that session needs the user to confirm on our page, which ends only that
  // same session.
  const endSession = async (c: Context) => {
    const raw = c.req.raw;
    const query = new URL(raw.url).searchParams;
    let body: string | undefined;
    let form = new URLSearchParams();
    if (raw.method === "POST") {
      if (!isForm(c)) return fail("invalid_request", "end-session: not a form");
      body = await c.req.text();
      form = new URLSearchParams(body);
    }
    for (const params of [query, form]) {
      for (const key of new Set(params.keys())) {
        if (params.getAll(key).length > 1) return fail("invalid_request", "end-session: repeated parameter");
      }
    }
    const param = (name: string) => form.get(name) ?? query.get(name);
    const hintValue = param("id_token_hint");
    const current = await session(raw.headers);
    if (current.state === "refused") {
      return fail("session_invalid", "end-session with a session that is not an IdP session", clearSession());
    }
    const hint = hintValue ? await readHint(hintValue) : null;
    if (hintValue && !hint) return fail("invalid_request", "end-session: hint not valid");
    const clientParam = param("client_id");
    if (hint && clientParam && clientParam !== hint.clientId) {
      return fail("invalid_request", "end-session: client_id is not the hint's audience");
    }
    const clientId = hint?.clientId ?? clientParam;
    const client = clientId ? await findClient(db, clientId) : undefined;
    if (clientId && (!client || client.disabled || !client.enableEndSession)) {
      return fail("invalid_client", "end-session: client");
    }
    // A client that registered itself chose its post-logout address: the
    // browser goes there only with that client's own ID token as the hint.
    const mayRedirect = !client || !isStranger(client) || hint !== null;
    const target = mayRedirect
      ? logoutTarget(client, param("post_logout_redirect_uri"), param("state"))
      : null;

    if (current.state === "none") {
      // The hint's session still lives and this browser doesn't carry it: not
      // ours to end, and not to be reported as ended.
      if (hint && (await sessionLives(hint.sid))) {
        return fail("session_invalid", "end-session: hint without its session");
      }
      // Nothing this request can end: no cookie came (a cross-site POST never
      // carries it), or its session is over, as the hint's is. The client
      // still gets its registered address back, but not one that registered
      // itself: without the session nothing says the hint is this browser's.
      return target && client && !isStranger(client) ? seeOther(target, []) : signedOutPage();
    }
    const signedIn = current.session;
    if (hint && (hint.sid !== signedIn.id || hint.sub !== signedIn.userId)) {
      return fail("session_invalid", "end-session: hint names another session");
    }
    if (hint && !hint.expired) {
      // An unexpired ID token for this very session: the plugin ends it.
      const res = await forward(
        authServer,
        raw,
        END_SESSION_PATH,
        new URL(raw.url).search,
        body,
        acceptJson(raw.headers),
      );
      return logoutAnswer(res);
    }
    // No hint, or an expired one for this session: ask. The plugin records
    // what is being confirmed in its own signed, short-lived cookie (the
    // session, the client and the address); our page asks the question.
    const ask = new URLSearchParams();
    if (clientId) ask.set("client_id", clientId);
    const uri = param("post_logout_redirect_uri");
    if (uri && mayRedirect) ask.set("post_logout_redirect_uri", uri);
    const state = param("state");
    if (state !== null) ask.set("state", state);
    const asking = new Headers(raw.headers);
    asking.set("accept", "text/html");
    asking.set("sec-fetch-mode", "navigate");
    const res = await forward(
      authServer,
      new Request(raw.url),
      END_SESSION_PATH,
      `?${ask}`,
      undefined,
      asking,
    );
    const set = res.headers.getSetCookie();
    if (res.status !== 200 || !set.some((line) => line.includes(".oauth_logout_confirmation="))) {
      return fail("invalid_request", `end-session: confirmation refused (${res.status})`);
    }
    return logoutConfirmationPage(signedIn.id, set);
  };

  const acceptJson = (headers: Headers) => {
    const next = new Headers(headers);
    next.set("accept", "application/json");
    next.delete("sec-fetch-mode");
    return next;
  };

  const logoutAnswer = async (res: Response, move = seeOther) => {
    const set = res.headers.getSetCookie();
    const location = await redirectOf(res);
    if (location) return move(location, set);
    if (res.status === 200) return signedOutPage(set);
    return fail(
      "invalid_request",
      `end-session: instance answered ${res.status} ${await res.clone().text()}`,
    );
  };

  app.get(END_SESSION_PATH, endSession);
  app.post(END_SESSION_PATH, endSession);

  // The confirmation. Our Origin and CSRF checks first; then the plugin ends
  // the session its signed cookie names, and only if that is the session this
  // browser's own cookie carries.
  app.post(END_SESSION_CONFIRM_PATH, async (c) => {
    const headers = c.req.raw.headers;
    if (!originAllowed(headers, issuerOrigin())) return fail("forbidden", "end-session confirm: origin");
    const form = await formOf(c);
    if (!form) return fail("invalid_request", "end-session confirm: not a form");
    // Signing out is allowed for an account that is no longer active.
    const state = await session(headers);
    const current = requireSession(
      state.state === "inactive" || state.state === "owed" ? { ...state, state: "ok" } : state,
    );
    if (current.refusal) return current.refusal;
    if (!csrf.checkSession("logout", current.session.id, "end-session", form.get("csrf"))) {
      return fail("forbidden", "end-session confirm: csrf");
    }
    const confirming = acceptJson(headers);
    confirming.set("content-type", "application/x-www-form-urlencoded");
    const res = await forward(
      authServer,
      c.req.raw,
      END_SESSION_CONFIRM_PATH,
      "",
      "action=confirm",
      confirming,
    );
    return logoutAnswer(res, moveOn);
  });

  // ---- Error page and assets ---------------------------------------------

  app.get(ERROR_PAGE, (c) =>
    errorPage(branding, errorCodeOf(c.req.query("error")), {
      detail: `error page: ${c.req.query("error_description") ?? ""}`,
    }),
  );

  const asset = (body: string | Uint8Array, contentType: string) =>
    new Response(typeof body === "string" ? body : new Blob([new Uint8Array(body)]), {
      headers: {
        "content-type": contentType,
        "cache-control": "public, max-age=3600",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      },
    });
  app.get(ASSET_PATHS.script, () => asset(PASSKEY_SCRIPT, "text/javascript; charset=utf-8"));
  app.get(ASSET_PATHS.style, () => asset(PAGE_STYLE, "text/css; charset=utf-8"));
  app.get(ASSET_PATHS.mark, () => asset(MARK, "image/svg+xml"));
  app.get(ASSET_PATHS.color, (c) => {
    const style = colorStyle(c.req.param("file"));
    return style
      ? asset(style, "text/css; charset=utf-8")
      : c.body(null, 404, { "cache-control": "no-store" });
  });
  app.get(ASSET_PATHS.logo, (c) =>
    logo ? asset(logo.bytes, logo.contentType) : c.body(null, 404, { "cache-control": "no-store" }),
  );

  // Signs a visitor's demo's account in, for the way in from the front door.
  return {
    async demoSignIn(role: VisitorRole, headers: Headers): Promise<string[] | null> {
      const res = await callInstance(SIGN_IN_DEMO_PATH, { role }, headers);
      return res.status === 200 ? res.headers.getSetCookie() : null;
    },
  };
}
