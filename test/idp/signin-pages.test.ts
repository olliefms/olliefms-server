import { createHash, randomBytes } from "node:crypto";
import { eq, like, sql } from "drizzle-orm";
import { decodeJwt } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import {
  authFailure,
  authKnownNetwork,
  passkey as passkeyTable,
  session as sessionTable,
  user as userTable,
  verification,
} from "../../src/db/schema/auth.js";
import { adminAudit, oauthConsent } from "../../src/db/schema/index.js";
import {
  chargeSignIn,
  setLimiterClock,
  signInFailureKey,
  signInKeys,
  undoSignIn,
} from "../../src/idp/accountLimit.js";
import { createAuthServer } from "../../src/idp/authServer.js";
import { createAuth, createSessionIssuer, setPasskeyDuplicateCheck } from "../../src/idp/betterAuth.js";
import { type ClientSpec, registerClient } from "../../src/idp/clients.js";
import { setIdpSessionClock } from "../../src/idp/idpSession.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { checkSigningKey } from "../../src/idp/keys.js";
import { setPasswordWorkDelay } from "../../src/idp/passwordWork.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { cli, SECRETS } from "../helpers/cli.js";
import { createUser, signInAs } from "../helpers/fixtures.js";
import {
  type AssertionOptions,
  authenticationResponse,
  createSoftwarePasskey,
  passkeyChallengeCookie,
  registrationResponse,
  type SoftwarePasskey,
  storedPublicKey,
} from "../helpers/webauthn.js";

// The IdP's browser pages, driven as a browser drives them (app.request with a
// cookie jar, no browser): sign-in by password and passkey, consent, sign-out
// confirmation and the error page; their headers, CSP, escaping and CSRF; the
// IdP session's cookie, kind and lifetime; the sign-in limiter keyed on the
// client network. A real-browser run is out of scope here.

const ORIGIN = "http://localhost:3000";
const RESOURCE = ORIGIN;
const REDIRECT = "https://app.example.com/callback";
const LOGOUT = "https://app.example.com/bye";
const NET_A = "203.0.113.5";
const NET_B = "198.51.100.7";
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; " +
  "form-action 'self' https://app.example.com; base-uri 'none'; frame-ancestors 'none'";

type App = { request: TestApp["app"]["request"] };

let t: TestApp;
let danaId: string;
let olliveId: string;
let firstParty: string;
let thirdParty: string;

// ---- a browser ------------------------------------------------------------

const unescapeHtml = (text: string) =>
  text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#96;/g, "`")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

const field = (page: string, name: string) =>
  unescapeHtml(new RegExp(`name="${name}" value="([^"]*)"`).exec(page)?.[1] ?? "");

class Browser {
  cookies = new Map<string, string>();
  constructor(
    readonly app: App = t.app,
    readonly peer = NET_A,
    readonly origin = ORIGIN,
  ) {}

  cookieHeader() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  take(res: Response) {
    for (const line of res.headers.getSetCookie()) {
      const pair = line.split(";")[0] ?? "";
      const at = pair.indexOf("=");
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      if (value === "" || /max-age=0/i.test(line)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  async get(path: string, headers: Record<string, string> = {}) {
    const res = await this.app.request(
      path.startsWith("http") ? path : `${this.origin}${path}`,
      { headers: { cookie: this.cookieHeader(), accept: "text/html", ...headers } },
      from(this.peer),
    );
    this.take(res);
    return res;
  }

  async post(path: string, form: Record<string, string>, headers: Record<string, string> = {}) {
    const res = await this.app.request(
      `${this.origin}${path}`,
      {
        method: "POST",
        headers: {
          cookie: this.cookieHeader(),
          "content-type": "application/x-www-form-urlencoded",
          origin: this.origin,
          ...headers,
        },
        body: new URLSearchParams(form).toString(),
      },
      from(this.peer),
    );
    this.take(res);
    return res;
  }
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

const queryOf = (location: string) => new URL(location, ORIGIN).searchParams;

function authorizePath(
  clientId: string,
  scope: string,
  challenge: string,
  extra: Record<string, string> = {},
) {
  return `/idp/oauth2/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope,
    state: "st-1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
    ...extra,
  })}`;
}

// Authorize until the sign-in page: the page's text and its form fields.
async function toSignIn(b: Browser, clientId = firstParty, extra: Record<string, string> = {}) {
  const { verifier, challenge } = pkce();
  const res = await b.get(authorizePath(clientId, "openid olliefms:trips:read", challenge, extra));
  const location = res.headers.get("location") ?? "";
  expect(location.startsWith("/idp/sign-in?"), location).toBe(true);
  const page = await b.get(location);
  const text = await page.text();
  return { verifier, page, text, oauthQuery: field(text, "oauth_query"), csrf: field(text, "csrf") };
}

async function password(b: Browser, s: { oauthQuery: string; csrf: string }, username: string, pw: string) {
  // Past the identifier's 2-second pace, which every attempt from a known network moves.
  advanceLimiter(3);
  return b.post("/idp/sign-in", {
    oauth_query: s.oauthQuery,
    csrf: s.csrf,
    method: "password",
    username,
    password: pw,
  });
}

async function exchange(code: string, verifier: string, clientId = firstParty) {
  const res = await t.app.request("/idp/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      client_id: clientId,
      resource: RESOURCE,
    }).toString(),
  });
  return { res, body: (await res.json()) as Record<string, string> };
}

// Signed in through the page, with the code exchanged: the browser holds an IdP session.
async function signedIn(b: Browser, username = "dana") {
  const s = await toSignIn(b);
  const res = await password(b, s, username, SECRETS.first);
  expect(res.status).toBe(303);
  const code = queryOf(res.headers.get("location") ?? "").get("code") ?? "";
  const { res: tokenRes, body } = await exchange(code, s.verifier);
  expect(tokenRes.status).toBe(200);
  return body;
}

const idpSessionToken = (b: Browser) =>
  decodeURIComponent(b.cookies.get("olliefms-idp.session_token") ?? "").split(".")[0] ?? "";
const sessionByToken = async (token: string) =>
  (await t.db.select().from(sessionTable).where(eq(sessionTable.token, token)))[0];

async function client(
  spec: Partial<ClientSpec> & { authMethod: ClientSpec["authMethod"] },
  resource = RESOURCE,
) {
  return t.db.transaction((tx) =>
    registerClient(tx, resource, {
      name: "test client",
      redirectUris: [REDIRECT],
      postLogoutRedirectUris: [LOGOUT],
      scopes: null,
      firstParty: false,
      ...spec,
    }),
  );
}

// Another server on the same database, with other settings.
function appFor(env: Record<string, string>) {
  const config = loadConfig({
    DATABASE_URL: t.url,
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: ORIGIN,
    RP_ID: "localhost",
    RP_ORIGIN: ORIGIN,
    ...env,
  });
  const auth = createAuth(t.db, config);
  const authServer = createAuthServer(t.db, config);
  const builtin = createBuiltinAccounts({ db: t.db, config, auth, authServer });
  const app = buildApp({
    db: t.db,
    builtin,
    config,
    version: "test",
    driverProfileIdFor: async () => null,
    eventBus: t.eventBus,
  });
  return { app, authServer, config };
}

// A frozen limiter clock the test moves.
let limiterNow = Date.now();
const advanceLimiter = (seconds: number) => {
  limiterNow += seconds * 1000;
};

beforeAll(async () => {
  t = await testApp();
  danaId = (await createUser(t, { username: "dana", password: SECRETS.first, roles: ["dispatcher"] })).id;
  olliveId = (await createUser(t, { username: "ollive", password: SECRETS.first, roles: ["owner"] })).id;
  if (!t.authServer) throw new Error("built-in mode");
  await checkSigningKey(t.authServer, t.config);
  firstParty = (await client({ authMethod: "none", firstParty: true })).clientId;
  thirdParty = (await client({ authMethod: "none", name: `Fleet <img src=x onerror=alert(1)> "&'` }))
    .clientId;
  setLimiterClock(() => new Date(limiterNow));
});
afterEach(async () => {
  setIdpSessionClock(undefined);
  vi.useRealTimers();
  // Each test starts with no limiter rows, at a later time.
  await t.db.delete(authFailure);
  await t.db.execute(sql`delete from auth_known_network`);
  advanceLimiter(3600);
});
afterAll(async () => {
  setLimiterClock(undefined);
  await t.stop();
});

// ---- the pages ------------------------------------------------------------

describe("the sign-in page", () => {
  it("is served with the exact CSP and headers, no inline script, and a CSRF cookie", async () => {
    const b = new Browser();
    const { page, text } = await toSignIn(b);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toBe(CSP);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    // Script only from a file; no handler or style attribute; no inline style.
    expect(text.match(/<script[^>]*>/g)).toEqual(['<script src="/idp/assets/passkey.js" defer>']);
    expect(text).not.toMatch(/\son[a-z]+\s*=/i);
    expect(text).not.toMatch(/\sstyle\s*=/i);
    expect(text).not.toContain("<style");
    expect(text).toContain('name="password"');
    const set = page.headers.getSetCookie().find((line) => line.startsWith("olliefms-idp.csrf="));
    expect(set).toMatch(/; Path=\/; HttpOnly; SameSite=Lax$/);
  });

  it("serves its script and stylesheet as files under the same CSP", async () => {
    for (const [path, type] of [
      ["/idp/assets/passkey.js", "text/javascript"],
      ["/idp/assets/idp.css", "text/css"],
    ]) {
      const res = await t.app.request(path as string);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain(type as string);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }
    expect((await t.app.request("/idp/assets/logo")).status).toBe(404);
  });

  it("escapes what it shows: the client's name and a username echoed back", async () => {
    const b = new Browser();
    const s = await toSignIn(b, thirdParty);
    expect(s.text).toContain("Fleet &lt;img src=x onerror=alert(1)&gt; &quot;&amp;&#39;");
    expect(s.text).not.toContain("<img src=x");
    const res = await password(b, s, `"><script>alert(1)</script>`, "whatever");
    const text = await res.text();
    expect(res.status).toBe(401);
    expect(text).not.toContain("<script>alert");
    expect(text).toContain("&quot;&gt;&lt;script&gt;");
  });

  it("refuses a tampered or missing authorization request, and never shows a form for it", async () => {
    const b = new Browser();
    const s = await toSignIn(b);
    const tampered = s.oauthQuery.replace("olliefms%3Atrips%3Aread", "olliefms%3Ausers%3Awrite");
    expect(tampered).not.toBe(s.oauthQuery);
    for (const query of [tampered, "", "client_id=x&sig=y"]) {
      const page = await b.get(`/idp/sign-in?${query}`);
      expect(page.status).toBe(400);
      expect(await page.text()).not.toContain("<form");
    }
    const res = await password(b, { ...s, oauthQuery: tampered }, "dana", SECRETS.first);
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(await t.db.select().from(sessionTable).where(eq(sessionTable.userId, danaId))).toHaveLength(0);
  });
});

describe("the code flow through the pages", () => {
  it("signs in and returns a code to a first-party client, with an IdP session in a host-only cookie", async () => {
    const b = new Browser();
    const s = await toSignIn(b);
    const res = await password(b, s, "dana", SECRETS.first);
    expect(res.status).toBe(303);
    const location = res.headers.get("location") ?? "";
    expect(location.startsWith(REDIRECT)).toBe(true);
    expect(queryOf(location).get("state")).toBe("st-1");
    const set = res.headers.getSetCookie().find((line) => line.startsWith("olliefms-idp.session_token="));
    expect(set).toMatch(/; Path=\/; HttpOnly; SameSite=Lax$/);
    expect(set).not.toMatch(/domain=/i);
    const row = await sessionByToken(idpSessionToken(b));
    expect(row?.kind).toBe("idp");
    expect(row?.scopes).toBeNull();
    const { res: tokenRes, body } = await exchange(queryOf(location).get("code") ?? "", s.verifier);
    expect(tokenRes.status).toBe(200);
    expect(decodeJwt(body.access_token ?? "").sub).toBe(danaId);
    // Signed in: the next authorize needs no page.
    const again = await b.get(authorizePath(firstParty, "olliefms:trips:read", pkce().challenge));
    expect(queryOf(again.headers.get("location") ?? "").get("code")).not.toBeNull();
  });

  it("asks a third-party client's consent on a page, and a refusal is access_denied", async () => {
    const b = new Browser();
    const s = await toSignIn(b, thirdParty);
    const res = await password(b, s, "dana", SECRETS.first);
    expect(res.status).toBe(303);
    const consentAt = res.headers.get("location") ?? "";
    expect(consentAt.startsWith("/idp/consent?")).toBe(true);
    const page = await b.get(consentAt);
    const text = await page.text();
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toBe(CSP);
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    expect(text).toContain("Confirm who you are");
    expect(text).toContain("<code>olliefms:trips:read</code>");
    expect(text).toContain("List and read every trip");
    const form = {
      oauth_query: field(text, "oauth_query"),
      csrf: field(text, "csrf"),
      scope: field(text, "scope"),
    };
    expect(form.scope).toBe("openid olliefms:trips:read");
    const no = await b.post("/idp/consent", { ...form, decision: "deny" });
    expect(no.status).toBe(303);
    expect(queryOf(no.headers.get("location") ?? "").get("error")).toBe("access_denied");
    const yes = await b.post("/idp/consent", { ...form, decision: "accept" });
    const code = queryOf(yes.headers.get("location") ?? "").get("code") ?? "";
    const { res: tokenRes } = await exchange(code, s.verifier, thirdParty);
    expect(tokenRes.status).toBe(200);
  });

  it("honours prompt=login, prompt=none and max_age", async () => {
    const b = new Browser();
    await signedIn(b);
    const first = idpSessionToken(b);
    // prompt=login: the page again, then a new session and a code.
    const s = await toSignIn(b, firstParty, { prompt: "login" });
    const res = await password(b, s, "dana", SECRETS.first);
    expect(queryOf(res.headers.get("location") ?? "").get("code")).not.toBeNull();
    expect(idpSessionToken(b)).not.toBe(first);
    // prompt=none with no session: login_required at the client, no page.
    const none = await new Browser().get(
      authorizePath(firstParty, "olliefms:trips:read", pkce().challenge, { prompt: "none" }),
    );
    expect(queryOf(none.headers.get("location") ?? "").get("error")).toBe("login_required");
    // max_age: a session older than it is asked to sign in again.
    await t.db
      .update(sessionTable)
      .set({ createdAt: new Date(Date.now() - 120_000) })
      .where(eq(sessionTable.token, idpSessionToken(b)));
    const old = await toSignIn(b, firstParty, { max_age: "60" });
    const fresh = await password(b, old, "dana", SECRETS.first);
    expect(queryOf(fresh.headers.get("location") ?? "").get("code")).not.toBeNull();
  });

  it("never adopts a session cookie the browser already carried (fixation)", async () => {
    const b = new Browser();
    await signedIn(b, "ollive");
    const planted = idpSessionToken(b);
    const s = await toSignIn(b, firstParty, { prompt: "login" });
    const res = await password(b, s, "dana", SECRETS.first);
    const code = queryOf(res.headers.get("location") ?? "").get("code") ?? "";
    const { body } = await exchange(code, s.verifier);
    expect(decodeJwt(body.access_token ?? "").sub).toBe(danaId);
    expect(idpSessionToken(b)).not.toBe(planted);
    // The other session is not touched.
    expect((await sessionByToken(planted))?.userId).toBe(olliveId);
  });
});

describe("consent stores only what the page showed", () => {
  const ASKED = "openid olliefms:trips:read olliefms:devices:write";
  const consentRows = async (userId: string) =>
    t.db.select().from(oauthConsent).where(eq(oauthConsent.userId, userId));
  const setRoles = (userId: string, roles: string[]) =>
    t.db.update(userTable).set({ roles }).where(eq(userTable.id, userId));

  // Signed in as username, at the consent page for a request asking for scope.
  async function toConsent(b: Browser, username: string, scope = ASKED) {
    const { verifier, challenge } = pkce();
    const start = await b.get(authorizePath(thirdParty, scope, challenge, { prompt: "consent" }));
    const page = await b.get(start.headers.get("location") ?? "");
    const text = await page.text();
    advanceLimiter(3);
    const signedIn = await b.post("/idp/sign-in", {
      oauth_query: field(text, "oauth_query"),
      csrf: field(text, "csrf"),
      method: "password",
      username,
      password: SECRETS.first,
    });
    const consentAt = signedIn.headers.get("location") ?? "";
    expect(consentAt.startsWith("/idp/consent?"), consentAt).toBe(true);
    const consent = await (await b.get(consentAt)).text();
    return {
      verifier,
      consent,
      form: {
        oauth_query: field(consent, "oauth_query"),
        csrf: field(consent, "csrf"),
        scope: field(consent, "scope"),
      },
    };
  }

  it("a client asking more than the user holds gets consent for what was shown, and asks again after a promotion", async () => {
    const erin = await createUser(t, { username: "erin", password: SECRETS.first, roles: ["dispatcher"] });
    const b = new Browser();
    const { consent, form } = await toConsent(b, "erin");
    expect(consent).toContain("<code>olliefms:trips:read</code>");
    expect(consent).not.toContain("olliefms:devices:write</code>");
    const yes = await b.post("/idp/consent", { ...form, decision: "accept" });
    expect(yes.status).toBe(303);
    expect(queryOf(yes.headers.get("location") ?? "").get("code")).not.toBeNull();
    const [row] = await consentRows(erin.id);
    expect(row?.scopes.sort()).toEqual(["olliefms:trips:read", "openid"]);
    // Promoted: the client now could get devices:write, which erin never saw.
    await setRoles(erin.id, ["owner"]);
    const silent = await b.get(authorizePath(thirdParty, ASKED, pkce().challenge, { prompt: "none" }));
    expect(queryOf(silent.headers.get("location") ?? "").get("error")).toBe("consent_required");
  });

  it("a role change between the page and Allow adds no scope the page did not show", async () => {
    const fay = await createUser(t, { username: "fay", password: SECRETS.first, roles: ["dispatcher"] });
    const b = new Browser();
    const { verifier, form } = await toConsent(b, "fay");
    await setRoles(fay.id, ["owner"]);
    const yes = await b.post("/idp/consent", { ...form, decision: "accept" });
    const code = queryOf(yes.headers.get("location") ?? "").get("code") ?? "";
    const { res, body } = await exchange(code, verifier, thirdParty);
    expect(res.status).toBe(200);
    expect(body.scope?.split(" ").sort()).toEqual(["olliefms:trips:read", "openid"]);
    const [row] = await consentRows(fay.id);
    expect(row?.scopes).not.toContain("olliefms:devices:write");
  });

  it("a tampered scope field can only shrink the grant", async () => {
    const gil = await createUser(t, { username: "gil", password: SECRETS.first, roles: ["owner"] });
    const b = new Browser();
    const { verifier, form } = await toConsent(b, "gil", "openid olliefms:trips:read");
    const yes = await b.post("/idp/consent", {
      ...form,
      scope: "openid olliefms:trips:read olliefms:devices:write",
      decision: "accept",
    });
    const code = queryOf(yes.headers.get("location") ?? "").get("code") ?? "";
    const { body } = await exchange(code, verifier, thirdParty);
    expect(body.scope?.split(" ").sort()).toEqual(["olliefms:trips:read", "openid"]);
    const [row] = await consentRows(gil.id);
    expect(row?.scopes.sort()).toEqual(["olliefms:trips:read", "openid"]);
  });
});

describe("CSRF and Origin", () => {
  it("refuse a sign-in post without the issuer's Origin or without a matching token", async () => {
    const b = new Browser();
    const s = await toSignIn(b);
    const before = (await t.db.select().from(sessionTable).where(eq(sessionTable.userId, danaId))).length;
    const attempt = (headers: Record<string, string>, csrf = s.csrf) =>
      b.post(
        "/idp/sign-in",
        { oauth_query: s.oauthQuery, csrf, method: "password", username: "dana", password: SECRETS.first },
        headers,
      );
    const refusals: Array<[string, () => Promise<Response>]> = [
      ["no Origin", () => attempt({ origin: "" })],
      ["Origin null", () => attempt({ origin: "null" })],
      ["another Origin", () => attempt({ origin: "https://evil.example" })],
      ["no token", () => attempt({}, "")],
      ["another cookie's token", () => attempt({}, `${field(s.text, "csrf").slice(0, -2)}AA`)],
      [
        "no CSRF cookie",
        () => {
          const bare = new Browser();
          return bare.post("/idp/sign-in", {
            oauth_query: s.oauthQuery,
            csrf: s.csrf,
            method: "password",
            username: "dana",
            password: SECRETS.first,
          });
        },
      ],
    ];
    for (const [what, run] of refusals) {
      const res = await run();
      expect(res.status, what).toBe(403);
      expect(res.headers.get("location"), what).toBeNull();
    }
    // Nothing was charged or signed in.
    expect(await t.db.select().from(authFailure)).toEqual([]);
    expect(await t.db.select().from(sessionTable).where(eq(sessionTable.userId, danaId))).toHaveLength(
      before,
    );
    expect((await attempt({})).status).toBe(303);
  });

  it("bind a consent token to its session and its request", async () => {
    const b = new Browser();
    // prompt=consent: asked even where an earlier test's consent is remembered.
    const s = await toSignIn(b, thirdParty, { prompt: "consent" });
    const consentAt = (await password(b, s, "dana", SECRETS.first)).headers.get("location") ?? "";
    expect(consentAt.startsWith("/idp/consent?")).toBe(true);
    const text = await (await b.get(consentAt)).text();
    const form = {
      oauth_query: field(text, "oauth_query"),
      csrf: field(text, "csrf"),
      scope: field(text, "scope"),
      decision: "accept",
    };
    // Another session (the same user, another browser) cannot use this token.
    const other = new Browser();
    const s2 = await toSignIn(other, thirdParty);
    await password(other, s2, "dana", SECRETS.first);
    expect((await other.post("/idp/consent", form)).status).toBe(403);
    // A token for another request is refused too.
    const later = await b.get(
      authorizePath(thirdParty, "openid olliefms:trips:read", pkce().challenge, { prompt: "consent" }),
    );
    const laterQuery = field(await (await b.get(later.headers.get("location") ?? "")).text(), "oauth_query");
    expect(laterQuery).not.toBe(form.oauth_query);
    expect((await b.post("/idp/consent", { ...form, oauth_query: laterQuery })).status).toBe(403);
    expect((await b.post("/idp/consent", form, { origin: "" })).status).toBe(403);
    expect((await b.post("/idp/consent", { ...form, csrf: "x" })).status).toBe(403);
    expect((await b.post("/idp/consent", form)).status).toBe(303);
  });
});

describe("password sign-in", () => {
  it("answers an unknown user, a wrong password and a disabled account alike, with one password operation each", async () => {
    const ctx = await (t.authServer as NonNullable<TestApp["authServer"]>).$context;
    const hash = vi.spyOn(ctx.password, "hash");
    const verify = vi.spyOn(ctx.password, "verify");
    const disabled = await createUser(t, { username: "gone", password: SECRETS.first, roles: ["driver"] });
    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, disabled.id));
    try {
      const bodies: string[] = [];
      for (const [username, pw] of [
        ["nobody", SECRETS.first],
        ["dana", SECRETS.second],
        ["gone", SECRETS.first],
      ] as const) {
        hash.mockClear();
        verify.mockClear();
        const b = new Browser(t.app, `192.0.2.${bodies.length + 10}`);
        const res = await password(b, await toSignIn(b), username, pw);
        expect(res.status, username).toBe(401);
        expect(hash.mock.calls.length + verify.mock.calls.length, username).toBe(1);
        bodies.push((await res.text()).replace(/value="[^"]*"/g, ""));
        expect(b.cookies.has("olliefms-idp.session_token")).toBe(false);
      }
      expect(
        new Set(bodies.map((body) => body.includes("The username or password is not correct."))),
      ).toEqual(new Set([true]));
    } finally {
      hash.mockRestore();
      verify.mockRestore();
    }
  });
});

// ---- the IdP session --------------------------------------------------------

describe("session separation", () => {
  it("refuses a legacy session, narrowed or not, under the IdP cookie, and clears it", async () => {
    for (const scopes of [null, ["trips:read"]]) {
      const token = await createSessionIssuer(t.auth)(danaId, scopes);
      const b = new Browser();
      b.cookies.set("olliefms-idp.session_token", (await signedCookie(token)) as string);
      const res = await b.get(authorizePath(firstParty, "olliefms:trips:read", pkce().challenge));
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
      expect(b.cookies.has("olliefms-idp.session_token")).toBe(false);
      // The legacy session itself is left alone.
      expect(await sessionByToken(token)).toBeDefined();
    }
  });

  it("refuses an IdP session as a bearer or as the legacy cookie", async () => {
    const b = new Browser();
    await signedIn(b);
    const token = idpSessionToken(b);
    expect((await t.app.request("/v1/me", { headers: { authorization: `Bearer ${token}` } })).status).toBe(
      401,
    );
    const legacyCookie = `better-auth.session_token=${await signedCookie(token)}`;
    expect((await t.app.request("/v1/me", { headers: { cookie: legacyCookie } })).status).toBe(401);
  });

  it("gives an IdP session nothing at legacy get-session and sign-out, and leaves its row alone", async () => {
    const b = new Browser();
    await signedIn(b);
    const token = idpSessionToken(b);
    // Old enough that the legacy instance would extend it if it read it.
    const expiresAt = new Date(Date.now() + 28 * 24 * 60 * 60 * 1000);
    await t.db.update(sessionTable).set({ expiresAt }).where(eq(sessionTable.token, token));
    const before = await sessionByToken(token);
    const carriers: Array<[string, Record<string, string>]> = [
      ["bearer", { authorization: `Bearer ${token}` }],
      ["legacy cookie", { cookie: `better-auth.session_token=${await signedCookie(token)}` }],
    ];
    for (const [what, headers] of carriers) {
      const got = await t.app.request("/v1/auth/get-session", { headers });
      expect(got.status, what).toBe(200);
      expect(await got.json(), what).toBeNull();
      const out = await t.app.request("/v1/auth/sign-out", {
        method: "POST",
        headers: { ...headers, origin: ORIGIN, "content-type": "application/json" },
        body: "{}",
      });
      expect(out.status, what).toBe(403);
      expect(await sessionByToken(token), what).toEqual(before);
    }
  });

  it("refuses a code or a refresh whose session is not an IdP session", async () => {
    const b = new Browser();
    const s = await toSignIn(b);
    // A code issued, then its session found not to be an IdP one.
    const res = await password(b, s, "dana", SECRETS.first);
    const code = queryOf(res.headers.get("location") ?? "").get("code") ?? "";
    await t.db
      .update(sessionTable)
      .set({ kind: "legacy" })
      .where(eq(sessionTable.token, idpSessionToken(b)));
    const { res: refused, body } = await exchange(code, s.verifier);
    expect(refused.status).toBe(400);
    expect(body.error).toBe("invalid_grant");
    // A refresh token from an IdP session, whose session then stops being one.
    const c = new Browser();
    await signedIn(c);
    const { verifier, challenge } = pkce();
    const again = await c.get(
      authorizePath(firstParty, "openid offline_access olliefms:trips:read", challenge),
    );
    const { body: granted } = await exchange(
      queryOf(again.headers.get("location") ?? "").get("code") ?? "",
      verifier,
    );
    expect(granted.refresh_token).toBeTruthy();
    await t.db
      .update(sessionTable)
      .set({ kind: "legacy" })
      .where(eq(sessionTable.token, idpSessionToken(c)));
    const refreshed = await t.app.request("/idp/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: granted.refresh_token ?? "",
        client_id: firstParty,
      }).toString(),
    });
    expect(refreshed.status).toBe(400);
    expect(((await refreshed.json()) as { error: string }).error).toBe("invalid_grant");
  });
});

describe("the IdP session's lifetime", () => {
  const authorizeWith = (b: Browser) =>
    b.get(authorizePath(firstParty, "olliefms:trips:read", pkce().challenge));
  const day = 24 * 60 * 60 * 1000;

  it("ends after 30 idle days", async () => {
    const b = new Browser();
    await signedIn(b);
    const start = Date.now();
    setIdpSessionClock(() => new Date(start + 31 * day));
    const res = await authorizeWith(b);
    expect((res.headers.get("location") ?? "").startsWith("/idp/sign-in?")).toBe(true);
  });

  it("is extended as it is used, at most once a day, never past 90 days from sign-in", async () => {
    const b = new Browser();
    await signedIn(b);
    const token = idpSessionToken(b);
    const start = Date.now();
    // 20 days on: still live, and extended to 30 days from then.
    setIdpSessionClock(() => new Date(start + 20 * day));
    expect(queryOf((await authorizeWith(b)).headers.get("location") ?? "").get("code")).not.toBeNull();
    const extended = await sessionByToken(token);
    expect(extended?.expiresAt.getTime()).toBeGreaterThan(start + 49 * day);
    // Signed in 85 days ago: extended only to the 90-day cap.
    await t.db
      .update(sessionTable)
      .set({ createdAt: new Date(start - 65 * day), updatedAt: new Date(start - 2 * day) })
      .where(eq(sessionTable.token, token));
    expect(queryOf((await authorizeWith(b)).headers.get("location") ?? "").get("code")).not.toBeNull();
    const capped = await sessionByToken(token);
    expect(capped?.expiresAt.getTime()).toBe(start - 65 * day + 90 * day);
    // Past 90 days: no session, the page again.
    setIdpSessionClock(() => new Date(start + 26 * day));
    expect(((await authorizeWith(b)).headers.get("location") ?? "").startsWith("/idp/sign-in?")).toBe(true);
    expect(await sessionByToken(token)).toBeUndefined();
  });

  it("is refused past 90 days from sign-in even when its row says it expires later", async () => {
    const b = new Browser();
    await signedIn(b);
    const token = idpSessionToken(b);
    await t.db
      .update(sessionTable)
      .set({ createdAt: new Date(Date.now() - 91 * day), expiresAt: new Date(Date.now() + 10 * day) })
      .where(eq(sessionTable.token, token));
    expect(((await authorizeWith(b)).headers.get("location") ?? "").startsWith("/idp/sign-in?")).toBe(true);
    expect(await sessionByToken(token)).toBeUndefined();
  });

  it("is ended by user disable and password set, as every session is", async () => {
    for (const command of [
      ["user", "sessions", "revoke", "dana"],
      ["user", "password", "set", "dana", "--password-file", "-"],
      ["user", "disable", "dana"],
    ]) {
      const b = new Browser();
      await signedIn(b);
      const res = await cli(t, command, { stdin: SECRETS.first });
      expect(res.code, command.join(" ")).toBe(0);
      expect(await sessionByToken(idpSessionToken(b))).toBeUndefined();
      expect(((await authorizeWith(b)).headers.get("location") ?? "").startsWith("/idp/sign-in?")).toBe(true);
    }
    expect((await cli(t, ["user", "enable", "dana"])).code).toBe(0);
  });
});

// ---- the limiter --------------------------------------------------------------

describe("the sign-in limiter", () => {
  async function attempt(peer: string, pw: string, headers: Record<string, string> = {}, app: App = t.app) {
    const b = new Browser(app, peer);
    const s = await toSignIn(b);
    return b.post(
      "/idp/sign-in",
      { oauth_query: s.oauthQuery, csrf: s.csrf, method: "password", username: "dana", password: pw },
      headers,
    );
  }

  it("keys the wait on (identifier, network): a locked-out network delays no other", async () => {
    for (let i = 0; i < 12; i++) {
      expect((await attempt(NET_A, SECRETS.second)).status).toBe(401);
      advanceLimiter(901);
    }
    // A's wait is at its 15-minute cap; another /24 signs in at once.
    advanceLimiter(-900);
    expect((await attempt(NET_A, SECRETS.first)).status).toBe(429);
    advanceLimiter(3);
    expect((await attempt(NET_B, SECRETS.first)).status).toBe(303);
    // An address in A's /24 is A.
    advanceLimiter(3);
    expect((await attempt("203.0.113.99", SECRETS.first)).status).toBe(429);
    // A spoofed X-Forwarded-For from an untrusted peer changes nothing.
    advanceLimiter(3);
    expect((await attempt(NET_A, SECRETS.first, { "x-forwarded-for": NET_B })).status).toBe(429);
  });

  it("slows the identifier to one attempt per 2 seconds across networks, and never locks it", async () => {
    expect((await attempt(NET_A, SECRETS.second)).status).toBe(401);
    expect((await attempt(NET_B, SECRETS.first)).status).toBe(429);
    // The refused attempt charged nothing on B.
    expect(await t.db.select().from(authFailure).where(like(authFailure.key, "%198.51.100%"))).toEqual([]);
    advanceLimiter(2);
    expect((await attempt(NET_B, SECRETS.first)).status).toBe(303);
  });

  it("believes X-Forwarded-For only from TRUSTED_PROXIES", async () => {
    const proxied = appFor({ TRUSTED_PROXIES: "10.0.0.0/8" });
    expect(
      (await attempt("10.0.0.1", SECRETS.second, { "x-forwarded-for": NET_B }, proxied.app)).status,
    ).toBe(401);
    const keys = (await t.db.select({ key: authFailure.key }).from(authFailure)).map((r) => r.key).sort();
    expect(keys).toEqual(["name:dana net:198.51.100.0/24", "pace:name:dana"]);
  });

  it("keys on the identifier alone when there is no usable client address, as before", async () => {
    expect((await attempt("127.0.0.1", SECRETS.second)).status).toBe(401);
    const keys = (await t.db.select({ key: authFailure.key }).from(authFailure)).map((r) => r.key);
    expect(keys).toEqual(["name:dana"]);
  });

  it("applies to the legacy password route too", async () => {
    const legacy = (peer: string, pw: string) =>
      t.app.request(
        "/v1/auth/sign-in",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "dana", password: pw }),
        },
        from(peer),
      );
    for (let i = 0; i < 12; i++) {
      expect((await legacy(NET_A, SECRETS.second)).status).toBe(401);
      advanceLimiter(901);
    }
    advanceLimiter(-900);
    expect((await legacy(NET_A, SECRETS.first)).status).toBe(429);
    advanceLimiter(3);
    expect((await legacy(NET_B, SECRETS.first)).status).toBe(200);
  });

  it("is cleared by `olliefms user unlock`, which is audited", async () => {
    for (let i = 0; i < 3; i++) {
      await attempt(NET_A, SECRETS.second);
      advanceLimiter(10);
    }
    await attempt("127.0.0.1", SECRETS.second);
    expect((await t.db.select().from(authFailure)).length).toBeGreaterThanOrEqual(3);
    const res = await cli(t, ["user", "unlock", "dana", "--json"]);
    expect(res.code).toBe(0);
    expect(res.json()).toMatchObject({ ok: true, rowsCleared: 3 });
    expect(await t.db.select().from(authFailure)).toEqual([]);
    const [row] = await t.db.select().from(adminAudit).where(eq(adminAudit.command, "user unlock"));
    expect(row).toMatchObject({ target: danaId, result: "ok", detail: { username: "dana", rowsCleared: 3 } });
  });
});

// The forwarded legacy password routes, from a peer.
const forwarded = (
  sub: "username" | "email",
  body: Record<string, unknown>,
  peer: string,
  headers: Record<string, string> = {},
): Promise<Response> =>
  Promise.resolve(
    t.app.request(
      `/v1/auth/sign-in/${sub}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      },
      from(peer),
    ),
  );

// Runs with the library's origin and CSRF checks on, as in production (they
// are off when it detects a test environment).
async function withOriginChecks<T>(work: () => Promise<T>): Promise<T> {
  const ctx = (await t.auth.$context) as { skipOriginCheck: unknown };
  const saved = ctx.skipOriginCheck;
  ctx.skipOriginCheck = false;
  try {
    return await work();
  } finally {
    ctx.skipOriginCheck = saved;
  }
}

describe("the pace, when an attempt is neither a success nor a wrong password", () => {
  const paceRows = async () =>
    (await t.db.select().from(authFailure)).filter((row) => row.key.startsWith("pace:"));

  // Each refused or failed-for-another-reason attempt from A, at the same
  // instant, must leave B free to sign in: the limiter clock does not move.
  // dana has no email: an email attempt from B is a wrong one (401), never a 429.
  const fromB = async (sub: "username" | "email" = "username") =>
    (
      await forwarded(
        sub,
        sub === "username"
          ? { username: "dana", password: SECRETS.first }
          : { email: "dana@example.test", password: SECRETS.first },
        NET_B,
      )
    ).status;
  const freeFor = (sub: "username" | "email") => (sub === "username" ? 200 : 401);

  it.each([
    [
      "username, rememberMe not a boolean",
      "username",
      { username: "dana", password: "x", rememberMe: "nope" },
    ],
    [
      "username, callbackURL not trusted",
      "username",
      { username: "dana", password: "x", callbackURL: "https://evil.example/" },
    ],
    [
      "username, password over the library's maximum",
      "username",
      { username: "dana", password: "x".repeat(129) },
    ],
    [
      "email, rememberMe not a boolean",
      "email",
      { email: "dana@example.test", password: "x", rememberMe: "nope" },
    ],
    [
      "email, callbackURL not trusted",
      "email",
      { email: "dana@example.test", password: "x", callbackURL: "https://evil.example/" },
    ],
  ] as const)("a body the library refuses is never charged: %s", async (_what, sub, body) => {
    const res = await withOriginChecks(() => forwarded(sub, body, NET_A));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).not.toBe(401);
    expect(await t.db.select().from(authFailure)).toEqual([]);
    expect(await fromB(sub)).toBe(freeFor(sub));
  });

  it("a forwarded attempt the library refuses after the charge keeps its own network's charge; any outcome puts the pace back", async () => {
    // The library's origin checks are off in a test environment; these stand
    // for any refusal (or error) after a body passed and was charged.
    for (const fault of [
      () =>
        Promise.resolve(
          new Response(JSON.stringify({ code: "INVALID_ORIGIN", message: "Invalid origin" }), {
            status: 403,
          }),
        ),
      () => Promise.reject(new Error("boom")),
    ]) {
      const spy = vi.spyOn(t.auth, "handler").mockImplementationOnce(fault);
      let res: Response;
      try {
        res = await forwarded("username", { username: "dana", password: "x" }, NET_A);
        expect([403, 500]).toContain(res.status);
      } finally {
        spy.mockRestore();
      }
      const res403 = () => res.status === 403;
      expect(await paceRows()).toEqual([]);
      // A 4xx keeps the charge on A's own network row; an error keeps nothing.
      const kept = (await t.db.select().from(authFailure)).map((row) => row.key);
      expect(kept).toEqual(res403() ? ["name:dana net:203.0.113.0/24"] : []);
      expect(await fromB()).toBe(200);
      await t.db.delete(authFailure);
    }
  });

  it("a direct sign-in refused for its scopes puts the pace back", async () => {
    const res = await t.app.request(
      "/v1/auth/sign-in",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "dana", password: SECRETS.first, scopes: ["devices:write"] }),
      },
      from(NET_A),
    );
    expect(res.status).toBe(403);
    expect(await paceRows()).toEqual([]);
    expect(await fromB()).toBe(200);
  });

  it("an IdP page attempt the instance fails, or that throws, puts the pace back", async () => {
    const server = t.authServer as NonNullable<TestApp["authServer"]>;
    for (const fault of [
      () => Promise.resolve(new Response("{}", { status: 500 })),
      () => Promise.reject(new Error("boom")),
    ]) {
      const b = new Browser();
      const s = await toSignIn(b);
      const spy = vi.spyOn(server, "handler").mockImplementationOnce(fault);
      try {
        const res = await b.post("/idp/sign-in", {
          oauth_query: s.oauthQuery,
          csrf: s.csrf,
          method: "password",
          username: "dana",
          password: SECRETS.first,
        });
        expect(res.status).toBeGreaterThanOrEqual(500);
      } finally {
        spy.mockRestore();
      }
      expect(await paceRows()).toEqual([]);
      expect(await fromB()).toBe(200);
      await t.db.delete(authFailure);
    }
  });

  it("a restore never undoes a later attempt's charge", async () => {
    const keys = signInKeys(signInFailureKey("username", "dana"), "203.0.113.0/24");
    const first = await chargeSignIn(t.db, keys);
    expect(first.ok).toBe(true);
    advanceLimiter(3);
    const later = await chargeSignIn(
      t.db,
      signInKeys(signInFailureKey("username", "dana"), "198.51.100.0/24"),
    );
    expect(later.ok).toBe(true);
    await undoSignIn(t.db, first);
    const [pace] = await paceRows();
    expect(pace?.failures).toBe(2);
  });
});

describe("a network the identifier signed in from with a password", () => {
  const NET_C = "192.0.2.44";
  const knownKeys = async () => {
    const rows = await t.db.select({ key: authKnownNetwork.key }).from(authKnownNetwork);
    return rows.map((row) => row.key).sort();
  };
  const viaUsername = async (peer: string, pw: string) =>
    (await forwarded("username", { username: "dana", password: pw }, peer)).status;

  it("is remembered, skips the pace, and stays under its own exponential wait", async () => {
    expect(await viaUsername(NET_A, SECRETS.first)).toBe(200);
    expect(await knownKeys()).toEqual(["name:dana net:203.0.113.0/24"]);
    advanceLimiter(3);
    // A stranger on a new network takes the pace.
    expect(await viaUsername(NET_C, SECRETS.second)).toBe(401);
    // Another new network waits for it; the known one does not, and leaves it alone.
    expect(await viaUsername(NET_B, SECRETS.first)).toBe(429);
    const paceBefore = (await t.db.select().from(authFailure)).find((r) => r.key === "pace:name:dana");
    expect(await viaUsername(NET_A, SECRETS.second)).toBe(401);
    const paceAfter = (await t.db.select().from(authFailure)).find((r) => r.key === "pace:name:dana");
    expect(paceAfter).toEqual(paceBefore);
    // Its own wait still applies: no second guess at once.
    expect(await viaUsername(NET_A, SECRETS.first)).toBe(429);
    // At the IdP page too.
    advanceLimiter(2);
    expect(await viaUsername(NET_C, SECRETS.second)).toBe(401);
    const b = new Browser(t.app, NET_A);
    const s = await toSignIn(b);
    const res = await b.post("/idp/sign-in", {
      oauth_query: s.oauthQuery,
      csrf: s.csrf,
      method: "password",
      username: "dana",
      password: SECRETS.first,
    });
    expect(res.status).toBe(303);
  });

  it("is forgotten after 90 days", async () => {
    expect(await viaUsername(NET_A, SECRETS.first)).toBe(200);
    await t.db.execute(
      sql`update auth_known_network set last_sign_in_at = ${new Date(limiterNow - 91 * 86_400_000).toISOString()}::timestamptz`,
    );
    advanceLimiter(3);
    expect(await viaUsername(NET_C, SECRETS.second)).toBe(401);
    expect(await viaUsername(NET_A, SECRETS.first)).toBe(429);
  });

  it("is forgotten when the user's credentials are revoked, and kept by `user unlock`", async () => {
    expect(await viaUsername(NET_A, SECRETS.first)).toBe(200);
    expect((await cli(t, ["user", "unlock", "dana"])).code).toBe(0);
    expect(await knownKeys()).toEqual(["name:dana net:203.0.113.0/24"]);
    expect((await cli(t, ["user", "sessions", "revoke", "dana"])).code).toBe(0);
    expect(await knownKeys()).toEqual([]);
  });
});

describe("the forwarded legacy password routes, from client networks", () => {
  it("key the wait on (identifier, network) on both routes", async () => {
    await createUser(t, {
      username: "joan",
      email: "joan@example.test",
      password: SECRETS.first,
      roles: ["dispatcher"],
    });
    for (const [sub, wrong, right] of [
      [
        "username",
        { username: "joan", password: SECRETS.second },
        { username: "joan", password: SECRETS.first },
      ],
      [
        "email",
        { email: "joan@example.test", password: SECRETS.second },
        { email: "Joan@Example.test", password: SECRETS.first },
      ],
    ] as const) {
      for (let i = 0; i < 12; i++) {
        expect((await forwarded(sub, wrong, NET_A)).status, sub).toBe(401);
        advanceLimiter(901);
      }
      advanceLimiter(-900);
      expect((await forwarded(sub, right, NET_A)).status, sub).toBe(429);
      advanceLimiter(3);
      expect((await forwarded(sub, right, NET_B)).status, sub).toBe(200);
    }
    const keys = (await t.db.select({ key: authFailure.key }).from(authFailure)).map((r) => r.key).sort();
    expect(keys).toEqual(["mail:joan@example.test net:203.0.113.0/24", "name:joan net:203.0.113.0/24"]);
  });

  it("answer an unknown, a wrong and a disabled identifier alike, with one password operation each", async () => {
    const ctx = await t.auth.$context;
    const hash = vi.spyOn(ctx.password, "hash");
    const verify = vi.spyOn(ctx.password, "verify");
    await createUser(t, {
      username: "kit",
      email: "kit@example.test",
      password: SECRETS.first,
      roles: ["driver"],
    });
    const off = await createUser(t, {
      username: "lee",
      email: "lee@example.test",
      password: SECRETS.first,
      roles: ["driver"],
    });
    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, off.id));
    try {
      let n = 20;
      for (const [sub, bodies] of [
        [
          "username",
          [
            { username: "nobody", password: SECRETS.first },
            { username: "kit", password: SECRETS.second },
            { username: "lee", password: SECRETS.first },
          ],
        ],
        [
          "email",
          [
            { email: "nobody@example.test", password: SECRETS.first },
            { email: "kit@example.test", password: SECRETS.second },
            { email: "lee@example.test", password: SECRETS.first },
          ],
        ],
      ] as const) {
        const answers = new Set<string>();
        for (const body of bodies) {
          hash.mockClear();
          verify.mockClear();
          const res = await forwarded(sub, body, `192.0.2.${n++}`);
          expect(res.status, JSON.stringify(body)).toBe(401);
          expect(hash.mock.calls.length + verify.mock.calls.length, JSON.stringify(body)).toBe(1);
          expect(res.headers.get("set-cookie"), JSON.stringify(body)).toBeNull();
          answers.add(await res.text());
        }
        expect(answers.size, sub).toBe(1);
      }
      // Each was counted on its own network.
      const keys = (await t.db.select({ key: authFailure.key }).from(authFailure)).map((r) => r.key);
      expect(keys.filter((key) => key.includes(" net:192.0.2.0/24"))).toHaveLength(6);
    } finally {
      hash.mockRestore();
      verify.mockRestore();
    }
  });
});

describe("smaller review fixes", () => {
  it("accepts a username in any case at the IdP page, keyed and looked up in lower case", async () => {
    const b = new Browser();
    const s = await toSignIn(b);
    const wrong = await password(b, s, "DaNa", SECRETS.second);
    expect(wrong.status).toBe(401);
    const keys = (await t.db.select({ key: authFailure.key }).from(authFailure)).map((r) => r.key).sort();
    expect(keys).toEqual(["name:dana net:203.0.113.0/24", "pace:name:dana"]);
    advanceLimiter(10);
    const right = await password(b, s, "Dana", SECRETS.first);
    expect(right.status).toBe(303);
    expect((await sessionByToken(idpSessionToken(b)))?.userId).toBe(danaId);
  });

  it("gives the IdP session cookie a life up to the 90-day cap", async () => {
    const b = new Browser();
    const s = await toSignIn(b);
    const res = await password(b, s, "dana", SECRETS.first);
    const set = res.headers.getSetCookie().find((line) => line.startsWith("olliefms-idp.session_token="));
    expect(set).toMatch(/; Max-Age=7776000;/);
  });

  it("refuses a passkey credential id that is already registered, cleanly", async () => {
    await createUser(t, { username: "moss", password: SECRETS.first, roles: ["dispatcher"] });
    await createUser(t, { username: "nia", password: SECRETS.first, roles: ["dispatcher"] });
    const key = createSoftwarePasskey();
    const register = async (username: string) => {
      const { headers } = await signInAs(t, username, SECRETS.first);
      const options = await t.app.request("/v1/auth/passkey/generate-register-options", { headers });
      const challenge = ((await options.json()) as { challenge: string }).challenge;
      return t.app.request("/v1/auth/passkey/verify-registration", {
        method: "POST",
        headers: {
          ...headers,
          cookie: passkeyChallengeCookie(options),
          origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "key", response: registrationResponse(key, challenge) }),
      });
    };
    expect((await register("moss")).status).toBe(200);
    for (const username of ["nia", "moss"]) {
      const again = await register(username);
      expect(again.status, username).toBe(400);
      expect(((await again.json()) as { code?: string }).code, username).toBe("PASSKEY_ALREADY_REGISTERED");
    }
    expect(await t.db.select().from(passkeyTable).where(eq(passkeyTable.credentialID, key.id))).toHaveLength(
      1,
    );
  });
});

describe("round 2: refusals ahead of the password check", () => {
  const raw = (sub: string, init: RequestInit, peer = NET_A) =>
    t.app.request(`${ORIGIN}/v1/auth/sign-in/${sub}`, { method: "POST", ...init }, from(peer));
  const multipart = () => {
    const form = new FormData();
    form.set("username", "dana");
    form.set("password", SECRETS.first);
    return form;
  };

  it("accepts on each forwarded route exactly the media types the library does, and never converts one", async () => {
    await withOriginChecks(async () => {
      const crossSite = {
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      };
      const refused: Array<[string, string, RequestInit]> = [
        [
          "username, urlencoded cross-site",
          "username",
          {
            headers: { "content-type": "application/x-www-form-urlencoded", ...crossSite },
            body: new URLSearchParams({ username: "dana", password: SECRETS.first }).toString(),
          },
        ],
        ["username, multipart", "username", { body: multipart() }],
        [
          "email, multipart",
          "email",
          (() => {
            const form = new FormData();
            form.set("email", "dana@example.test");
            form.set("password", SECRETS.first);
            return { body: form };
          })(),
        ],
      ];
      for (const [what, sub, init] of refused) {
        const res = await raw(sub, init);
        expect(res.status, what).toBe(415);
        expect(res.headers.getSetCookie(), what).toEqual([]);
      }
      expect(await t.db.select().from(authFailure)).toEqual([]);
      // Email takes a form, and gets it as a form.
      const original = t.auth.handler.bind(t.auth);
      const seen: string[] = [];
      const spy = vi.spyOn(t.auth, "handler").mockImplementation(async (req: Request) => {
        seen.push(req.headers.get("content-type") ?? "");
        return original(req);
      });
      try {
        const form = await raw("email", {
          headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
          body: new URLSearchParams({ email: "dana@example.test", password: SECRETS.second }).toString(),
        });
        expect(form.status).toBe(401);
      } finally {
        spy.mockRestore();
      }
      expect(seen).toEqual(["application/x-www-form-urlencoded"]);
    });
  });

  it("refuses, uncharged and as the library does, an Origin it would refuse with a Cookie, cross-site email posts and an untrusted callbackURL in the query", async () => {
    await withOriginChecks(async () => {
      const json = { "content-type": "application/json" };
      const cases: Array<[string, string, Record<string, string>, unknown, string]> = [
        [
          "foreign Origin with a cookie",
          "username",
          { ...json, cookie: "x=1", origin: "https://evil.example" },
          { username: "dana", password: "x" },
          "INVALID_ORIGIN",
        ],
        [
          "no Origin with a cookie",
          "username",
          { ...json, cookie: "x=1" },
          { username: "dana", password: "x" },
          "MISSING_OR_NULL_ORIGIN",
        ],
        [
          "email, cross-site navigation",
          "email",
          { ...json, "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" },
          { email: "dana@example.test", password: "x" },
          "CROSS_SITE_NAVIGATION_LOGIN_BLOCKED",
        ],
        [
          "email, fetch metadata and a foreign Origin",
          "email",
          {
            ...json,
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "cors",
            origin: "https://evil.example",
          },
          { email: "dana@example.test", password: "x" },
          "INVALID_ORIGIN",
        ],
        [
          "email, a foreign Referer",
          "email",
          { ...json, referer: "https://evil.example/page" },
          { email: "dana@example.test", password: "x" },
          "INVALID_ORIGIN",
        ],
      ];
      for (const [what, sub, headers, body, code] of cases) {
        const res = await raw(sub, { headers, body: JSON.stringify(body) });
        expect(res.status, what).toBe(403);
        expect(((await res.json()) as { code?: string }).code, what).toBe(code);
      }
      const query = await t.app.request(
        `${ORIGIN}/v1/auth/sign-in/username?callbackURL=${encodeURIComponent("https://evil.example/")}`,
        { method: "POST", headers: json, body: JSON.stringify({ username: "dana", password: "x" }) },
        from(NET_A),
      );
      expect(query.status).toBe(403);
      expect(await t.db.select().from(authFailure)).toEqual([]);
      // The library's own answers, for the same requests, match.
      const direct = await t.auth.handler(
        new Request(`${ORIGIN}/v1/auth/sign-in/username`, {
          method: "POST",
          headers: { ...json, cookie: "x=1", origin: "https://evil.example" },
          body: JSON.stringify({ username: "dana", password: "x" }),
        }),
      );
      expect(direct.status).toBe(403);
      expect(((await direct.json()) as { code?: string }).code).toBe("INVALID_ORIGIN");
    });
  });

  // A burst from A, held in flight at the password-work point, while B signs in.
  async function rounds(count: number, burst: () => Promise<Response>) {
    const statuses: number[] = [];
    for (let round = 0; round < count; round++) {
      let armed = true;
      let entered: () => void = () => {};
      let release: () => void = () => {};
      const inside = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      setPasswordWorkDelay(async () => {
        if (!armed) return;
        armed = false;
        entered();
        await gate;
      });
      try {
        const as = Promise.all(Array.from({ length: 8 }, burst));
        await Promise.race([inside, as]);
        armed = false;
        statuses.push(
          (await forwarded("username", { username: "dana", password: SECRETS.first }, NET_B)).status,
        );
        release();
        await as;
      } finally {
        setPasswordWorkDelay(undefined);
      }
    }
    return statuses;
  }

  it("never lets parallel origin-refused attempts from one network delay another", async () => {
    const statuses = await withOriginChecks(() =>
      rounds(5, () =>
        forwarded("username", { username: "dana", password: "anything" }, NET_A, {
          cookie: "x=y",
          origin: "https://evil.example",
        }),
      ),
    );
    expect(statuses).toEqual([200, 200, 200, 200, 200]);
  });

  it("makes a network whose attempts end in a refusal nobody mirrored back off, so it stops touching the pace", async () => {
    const original = t.auth.handler.bind(t.auth);
    const spy = vi.spyOn(t.auth, "handler").mockImplementation(async (req: Request) => {
      const body = (await req
        .clone()
        .json()
        .catch(() => null)) as { password?: string } | null;
      if (body?.password === "anything") {
        return new Response(JSON.stringify({ code: "UNMIRRORED", message: "refused" }), { status: 403 });
      }
      return original(req);
    });
    try {
      const statuses = await rounds(5, () =>
        forwarded("username", { username: "dana", password: "anything" }, NET_A),
      );
      // The first burst may hold the pace while in flight; after it, A waits on its own row.
      expect(statuses.slice(1)).toEqual([200, 200, 200, 200]);
    } finally {
      spy.mockRestore();
    }
    const keys = (await t.db.select({ key: authFailure.key }).from(authFailure)).map((row) => row.key);
    expect(keys).toEqual(["name:dana net:203.0.113.0/24"]);
  });

  it("keeps the pre-item rule with identifier-only keying: a refusal after the charge puts the row back", async () => {
    const spy = vi
      .spyOn(t.auth, "handler")
      .mockImplementationOnce(async () => new Response(JSON.stringify({ code: "X" }), { status: 403 }));
    try {
      expect((await forwarded("username", { username: "dana", password: "x" }, "127.0.0.1")).status).toBe(
        403,
      );
    } finally {
      spy.mockRestore();
    }
    expect(await t.db.select().from(authFailure)).toEqual([]);
  });

  it("refuses an IdP session however the legacy cookie is written (quoted, repeated)", async () => {
    const b = new Browser();
    await signedIn(b);
    const token = idpSessionToken(b);
    const signed = decodeURIComponent((await signedCookie(token)) as string);
    const before = await sessionByToken(token);
    for (const cookie of [
      `better-auth.session_token="${signed}"`,
      ` better-auth.session_token = "${encodeURIComponent(signed)}" `,
      `better-auth.session_token="${signed}"; better-auth.session_token=other.sig`,
    ]) {
      const got = await t.app.request("/v1/auth/get-session", { headers: { cookie } });
      expect(await got.json(), cookie).toBeNull();
      const out = await t.app.request("/v1/auth/sign-out", {
        method: "POST",
        headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
        body: "{}",
      });
      expect(out.status, cookie).toBe(403);
      expect(await sessionByToken(token), cookie).toEqual(before);
    }
  });

  it("answers a passkey registration that races past the duplicate check as the check does", async () => {
    await createUser(t, { username: "otto", password: SECRETS.first, roles: ["dispatcher"] });
    await createUser(t, { username: "pia", password: SECRETS.first, roles: ["dispatcher"] });
    const key = createSoftwarePasskey();
    const register = async (username: string) => {
      const { headers } = await signInAs(t, username, SECRETS.first);
      const options = await t.app.request("/v1/auth/passkey/generate-register-options", { headers });
      const challenge = ((await options.json()) as { challenge: string }).challenge;
      return t.app.request("/v1/auth/passkey/verify-registration", {
        method: "POST",
        headers: {
          ...headers,
          cookie: passkeyChallengeCookie(options),
          origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "key", response: registrationResponse(key, challenge) }),
      });
    };
    expect((await register("otto")).status).toBe(200);
    setPasskeyDuplicateCheck(false);
    try {
      const raced = await register("pia");
      expect(raced.status).toBe(400);
      expect(((await raced.json()) as { code?: string }).code).toBe("PASSKEY_ALREADY_REGISTERED");
    } finally {
      setPasskeyDuplicateCheck(true);
    }
  });

  it("forgets a user's known networks when their username or email changes, and only then", async () => {
    const quinn = await createUser(t, {
      username: "quinn",
      email: "quinn@example.test",
      password: SECRETS.first,
      roles: ["dispatcher"],
    });
    const knownOf = async () =>
      (await t.db.select().from(authKnownNetwork).where(eq(authKnownNetwork.userId, quinn.id))).length;
    const learn = async () => {
      advanceLimiter(3);
      expect(
        (await forwarded("username", { username: "quinn", password: SECRETS.first }, NET_A)).status,
      ).toBe(200);
    };
    await learn();
    await t.db
      .update(userTable)
      .set({ roles: ["owner"] })
      .where(eq(userTable.id, quinn.id));
    expect(await knownOf()).toBe(1);
    await t.db.update(userTable).set({ username: "quinn2" }).where(eq(userTable.id, quinn.id));
    expect(await knownOf()).toBe(0);
    await t.db.update(userTable).set({ username: "quinn" }).where(eq(userTable.id, quinn.id));
    await learn();
    await t.db.update(userTable).set({ email: "q@example.test" }).where(eq(userTable.id, quinn.id));
    expect(await knownOf()).toBe(0);
  });
});

// ---- AUTH_LOCAL_SIGNIN=false ----------------------------------------------------

describe("with AUTH_LOCAL_SIGNIN=false", () => {
  it("shows no password form, and refuses a password post the same way before any limiter write", async () => {
    const off = appFor({ AUTH_LOCAL_SIGNIN: "false" });
    const answers: string[] = [];
    for (const pw of [SECRETS.first, SECRETS.second]) {
      const b = new Browser(off.app);
      const s = await toSignIn(b);
      expect(s.text).not.toContain('name="password"');
      expect(s.text).toContain('id="passkey-button"');
      const res = await password(b, s, "dana", pw);
      expect(res.status).toBe(403);
      answers.push((await res.text()).replace(/value="[^"]*"/g, ""));
      expect(b.cookies.has("olliefms-idp.session_token")).toBe(false);
    }
    expect(answers[0]).toBe(answers[1]);
    expect(await t.db.select().from(authFailure)).toEqual([]);
  });
});

// ---- passkeys -------------------------------------------------------------------

describe("passkey sign-in", () => {
  let key: SoftwarePasskey;
  let keyRowId: string;

  beforeAll(async () => {
    key = createSoftwarePasskey();
    const [row] = await t.db
      .insert(passkeyTable)
      .values({
        userId: danaId,
        name: "laptop",
        credentialID: key.id,
        publicKey: storedPublicKey(key),
        counter: 0,
        deviceType: "singleDevice",
        backedUp: false,
        transports: "internal",
        createdAt: new Date(),
      })
      .returning({ id: passkeyTable.id });
    keyRowId = row?.id ?? "";
  });

  // Up to the assertion: the page, its challenge, and the authenticator's answer.
  async function ceremony(b: Browser, options: AssertionOptions = {}, app: App = t.app) {
    const s = await toSignIn(b);
    const res = await app.request(
      `${ORIGIN}/idp/sign-in/passkey-options`,
      {
        method: "POST",
        headers: {
          cookie: b.cookieHeader(),
          origin: ORIGIN,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf: s.csrf }).toString(),
      },
      from(b.peer),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const challengeOptions = (await res.json()) as {
      challenge: string;
      rpId: string;
      userVerification: string;
    };
    expect(challengeOptions.rpId).toBe("localhost");
    expect(challengeOptions.userVerification).toBe("required");
    const answer = authenticationResponse(key, challengeOptions.challenge, { flags: 0x05, ...options });
    return { s, answer };
  }

  const submit = (b: Browser, s: { oauthQuery: string; csrf: string }, answer: unknown) =>
    b.post("/idp/sign-in", {
      oauth_query: s.oauthQuery,
      csrf: s.csrf,
      method: "passkey",
      passkey_response: JSON.stringify(answer),
    });

  const setCounter = (counter: number) =>
    t.db.update(passkeyTable).set({ counter }).where(eq(passkeyTable.id, keyRowId));

  it("signs in with a discoverable credential, never consulting the password limiter", async () => {
    // The password is locked out on this network.
    for (let i = 0; i < 3; i++) {
      const b = new Browser();
      await password(b, await toSignIn(b), "dana", SECRETS.second);
    }
    const b = new Browser();
    const { s, answer } = await ceremony(b, { counter: 1 });
    const res = await submit(b, s, answer);
    expect(res.status).toBe(303);
    const code = queryOf(res.headers.get("location") ?? "").get("code") ?? "";
    const { body } = await exchange(code, s.verifier);
    expect(decodeJwt(body.access_token ?? "").sub).toBe(danaId);
    expect((await sessionByToken(idpSessionToken(b)))?.kind).toBe("idp");
    const [row] = await t.db.select().from(passkeyTable).where(eq(passkeyTable.id, keyRowId));
    expect(row?.counter).toBe(1);
  });

  it("answers a challenge once only", async () => {
    await setCounter(0);
    const b = new Browser();
    const { s, answer } = await ceremony(b, { counter: 0 });
    expect((await submit(b, s, answer)).status).toBe(303);
    const replay = new Browser();
    const again = await toSignIn(replay);
    expect((await submit(replay, again, answer)).status).toBe(401);
  });

  it.each([
    ["another origin", { origin: "https://evil.example" }],
    ["another RP ID", { rpId: "evil.example" }],
    ["no user verification", { flags: 0x01 }],
  ] as const)("refuses %s", async (_what, options) => {
    await setCounter(0);
    const b = new Browser();
    const { s, answer } = await ceremony(b, options);
    const res = await submit(b, s, answer);
    expect(res.status).toBe(401);
    expect(b.cookies.has("olliefms-idp.session_token")).toBe(false);
  });

  it("refuses a counter that goes back", async () => {
    await setCounter(5);
    const b = new Browser();
    const { s, answer } = await ceremony(b, { counter: 3 });
    expect((await submit(b, s, answer)).status).toBe(401);
    const [row] = await t.db.select().from(passkeyTable).where(eq(passkeyTable.id, keyRowId));
    expect(row?.counter).toBe(5);
  });

  it("refuses a disabled account, after the assertion verifies", async () => {
    await setCounter(0);
    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, danaId));
    try {
      const count = async () =>
        (await t.db.select().from(sessionTable).where(eq(sessionTable.userId, danaId))).length;
      const before = await count();
      const b = new Browser();
      const { s, answer } = await ceremony(b, { counter: 9 });
      expect((await submit(b, s, answer)).status).toBe(401);
      expect(await count()).toBe(before);
    } finally {
      await t.db.update(userTable).set({ status: "active" }).where(eq(userTable.id, danaId));
    }
  });

  it("works with AUTH_LOCAL_SIGNIN=false", async () => {
    await setCounter(0);
    const off = appFor({ AUTH_LOCAL_SIGNIN: "false" });
    const b = new Browser(off.app);
    const { s, answer } = await ceremony(b, { counter: 2 }, off.app);
    expect((await submit(b, s, answer)).status).toBe(303);
  });

  it("refuses the challenge request without Origin or CSRF token", async () => {
    const b = new Browser();
    const s = await toSignIn(b);
    const ask = (headers: Record<string, string>, csrf: string) =>
      t.app.request(`${ORIGIN}/idp/sign-in/passkey-options`, {
        method: "POST",
        headers: {
          cookie: b.cookieHeader(),
          "content-type": "application/x-www-form-urlencoded",
          ...headers,
        },
        body: new URLSearchParams({ csrf }).toString(),
      });
    expect((await ask({}, s.csrf)).status).toBe(403);
    expect((await ask({ origin: ORIGIN }, "nope")).status).toBe(403);
    const before = await t.db
      .select()
      .from(verification)
      .where(like(verification.identifier, "idp-passkey%"));
    expect((await ask({ origin: ORIGIN }, s.csrf)).status).toBe(200);
    const after = await t.db.select().from(verification).where(like(verification.identifier, "idp-passkey%"));
    expect(after.length).toBe(before.length + 1);
  });
});

// ---- sign-out -------------------------------------------------------------------

describe("sign-out confirmation", () => {
  const endSession = (b: Browser, params: Record<string, string>) =>
    b.get(`/idp/oauth2/end-session?${new URLSearchParams(params)}`);

  async function confirmForm(res: Response) {
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(CSP);
    const text = await res.text();
    expect(text).toContain('action="/idp/oauth2/end-session/confirm"');
    return { csrf: field(text, "csrf") };
  }

  it("asks a browser with no hint, and ends only its own session once confirmed with Origin and token", async () => {
    const b = new Browser();
    await signedIn(b);
    const token = idpSessionToken(b);
    const ask = await endSession(b, { client_id: firstParty, post_logout_redirect_uri: LOGOUT, state: "s1" });
    const { csrf } = await confirmForm(ask);
    expect(await sessionByToken(token)).toBeDefined();
    expect((await b.post("/idp/oauth2/end-session/confirm", { csrf }, { origin: "" })).status).toBe(403);
    expect((await b.post("/idp/oauth2/end-session/confirm", { csrf: "nope" })).status).toBe(403);
    // Another browser's session cannot use this token.
    const other = new Browser();
    await signedIn(other);
    other.cookies.set(
      [...b.cookies.keys()].find((k) => k.includes("logout_confirmation")) ?? "x",
      [...b.cookies.entries()].find(([k]) => k.includes("logout_confirmation"))?.[1] ?? "",
    );
    expect((await other.post("/idp/oauth2/end-session/confirm", { csrf })).status).toBe(403);
    expect(await sessionByToken(idpSessionToken(other))).toBeDefined();
    expect(await sessionByToken(token)).toBeDefined();
    const done = await b.post("/idp/oauth2/end-session/confirm", { csrf });
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toBe(`${LOGOUT}?state=s1`);
    expect(await sessionByToken(token)).toBeUndefined();
    expect(b.cookies.has("olliefms-idp.session_token")).toBe(false);
  });

  it("accepts an expired ID token hint for the browser's own session, through the confirmation", async () => {
    const b = new Browser();
    const tokens = await signedIn(b);
    const token = idpSessionToken(b);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 16 * 60 * 1000);
    const ask = await endSession(b, {
      id_token_hint: tokens.id_token ?? "",
      post_logout_redirect_uri: LOGOUT,
    });
    const { csrf } = await confirmForm(ask);
    vi.useRealTimers();
    expect(await sessionByToken(token)).toBeDefined();
    const done = await b.post("/idp/oauth2/end-session/confirm", { csrf });
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toBe(LOGOUT);
    expect(await sessionByToken(token)).toBeUndefined();
  });

  it("never ends a session for an expired hint without that session's own cookie", async () => {
    const b = new Browser();
    const tokens = await signedIn(b);
    const token = idpSessionToken(b);
    const other = new Browser();
    await signedIn(other);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 16 * 60 * 1000);
    const hint = { id_token_hint: tokens.id_token ?? "" };
    const cookieless = await endSession(new Browser(), hint);
    const otherCookie = await endSession(other, hint);
    vi.useRealTimers();
    for (const res of [cookieless, otherCookie]) {
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
      expect(res.headers.getSetCookie().some((line) => line.includes("logout_confirmation"))).toBe(false);
    }
    expect(await sessionByToken(token)).toBeDefined();
    expect(await sessionByToken(idpSessionToken(other))).toBeDefined();
  });

  it("returns a signed-out browser to a registered address only", async () => {
    const b = new Browser();
    const registered = await endSession(b, {
      client_id: firstParty,
      post_logout_redirect_uri: LOGOUT,
      state: "z",
    });
    expect(registered.status).toBe(303);
    expect(registered.headers.get("location")).toBe(`${LOGOUT}?state=z`);
    const unregistered = await endSession(b, {
      client_id: firstParty,
      post_logout_redirect_uri: "https://evil.example/",
    });
    expect(unregistered.status).toBe(200);
    expect(unregistered.headers.get("location")).toBeNull();
    const noClient = await endSession(b, { post_logout_redirect_uri: LOGOUT });
    expect(noClient.headers.get("location")).toBeNull();
  });
});

// ---- errors and https cookies -------------------------------------------------------

describe("the error page", () => {
  it("shows fixed text and a reference, never the request", async () => {
    const res = await t.app.request(
      `/idp/error?${new URLSearchParams({ error: "<script>x</script>", error_description: "<b>boom</b>" })}`,
    );
    const text = await res.text();
    expect(res.status).toBe(400);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(text).not.toContain("<script>x");
    expect(text).not.toContain("boom");
    expect(text).toMatch(/Reference: [0-9a-f]{16}/);
    const known = await (await t.app.request("/idp/error?error=client_disabled")).text();
    expect(known).toContain("has been disabled");
  });
});

describe("on HTTPS", () => {
  it("names the IdP cookies __Host-: Secure, Path=/, no Domain", async () => {
    const httpsOrigin = "https://fleet.example.com";
    const secure = appFor({
      PUBLIC_BASE_URL: httpsOrigin,
      RP_ID: "fleet.example.com",
      RP_ORIGIN: httpsOrigin,
    });
    // The plugin seeds its resource row for API_RESOURCE when it first starts.
    await secure.authServer.$context;
    const id = (await client({ authMethod: "none", firstParty: true }, httpsOrigin)).clientId;
    const b = new Browser(secure.app, NET_B, httpsOrigin);
    const { challenge } = pkce();
    const start = await b.get(
      `/idp/oauth2/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: id,
        redirect_uri: REDIRECT,
        scope: "olliefms:trips:read",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: httpsOrigin,
      })}`,
    );
    const page = await b.get(start.headers.get("location") ?? "");
    const text = await page.text();
    const csrfLine = page.headers.getSetCookie().find((line) => line.startsWith("__Host-olliefms-idp.csrf="));
    expect(csrfLine).toMatch(/; Path=\/; HttpOnly; SameSite=Lax; Secure$/);
    const res = await b.post("/idp/sign-in", {
      oauth_query: field(text, "oauth_query"),
      csrf: field(text, "csrf"),
      method: "password",
      username: "dana",
      password: SECRETS.first,
    });
    expect(res.status).toBe(303);
    const sessionLine = res.headers
      .getSetCookie()
      .find((line) => line.startsWith("__Host-olliefms-idp.session_token="));
    expect(sessionLine).toBeDefined();
    expect(sessionLine).toMatch(/; Path=\/(;|$)/);
    expect(sessionLine).toMatch(/; Secure/);
    expect(sessionLine).toMatch(/; HttpOnly/);
    expect(sessionLine).toMatch(/; SameSite=Lax/);
    expect(sessionLine).not.toMatch(/domain=/i);
  });
});

// The IdP cookie value for a session token: token.signature, as better-auth signs it.
async function signedCookie(token: string) {
  const { createHmac } = await import("node:crypto");
  const sig = createHmac("sha256", t.config.authSecret).update(token).digest("base64");
  return encodeURIComponent(`${token}.${sig}`);
}
