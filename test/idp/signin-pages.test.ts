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
import { clearLogo, setBrandText, setLogo } from "../../src/email/brand.js";
import { paletteOf } from "../../src/email/palette.js";
import {
  chargeSignIn,
  setLimiterClock,
  signInFailureKey,
  signInKeys,
  undoSignIn,
} from "../../src/idp/accountLimit.js";
import { createAuthServer } from "../../src/idp/authServer.js";
import { type ClientSpec, registerClient } from "../../src/idp/clients.js";
import { setIdpSessionClock } from "../../src/idp/idpSession.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { checkSigningKey } from "../../src/idp/keys.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { cli, SECRETS } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import {
  type AssertionOptions,
  authenticationResponse,
  createSoftwarePasskey,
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
  "form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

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

// One password attempt at the page from a peer, with no limiter clock moved:
// 200 signs in, 401 is a wrong password, 429 waits.
async function pageAttempt(peer: string, username: string, pw: string) {
  const b = new Browser(t.app, peer);
  const s = await toSignIn(b);
  const res = await b.post("/idp/sign-in", {
    oauth_query: s.oauthQuery,
    csrf: s.csrf,
    method: "password",
    username,
    password: pw,
  });
  return res.status;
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
  expect(res.status).toBe(200);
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
    RATE_LIMIT: "off",
    ...env,
  });
  const authServer = createAuthServer(t.db, config);
  const builtin = createBuiltinAccounts({ db: t.db, config, authServer });
  const app = buildApp({
    db: t.db,
    builtin,
    config,
    version: "test",
    driverProfileIdFor: async () => null,
    eventBus: t.eventBus,
    notificationBus: t.notificationBus,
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
    expect(text.match(/<script[^>]*>/gi)).toEqual(['<script src="/idp/assets/passkey.js" defer>']);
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

  it("shows the server's own mark and name until the company has a name", async () => {
    const { text } = await toSignIn(new Browser());
    expect(text).toContain('<img src="/idp/assets/mark.svg" alt="" class="mark" width="56" height="56">');
    expect(text).toContain('<p class="instance">OllieFMS</p>');
    expect(text).not.toContain("<footer>");
    expect(await (await t.app.request("/v1/brand")).json()).toEqual({
      brand: null,
      theme: null,
      chrome: null,
    });
    const mark = await t.app.request("/idp/assets/mark.svg");
    expect(mark.headers.get("content-type")).toBe("image/svg+xml");
  });

  it("shows the company's name, logo and color once set, and so do the other pages", async () => {
    await setBrandText(t.db, { displayName: 'Acme <b>"Freight"</b>', mainColor: "#ffd400" });
    await setLogo(t.db, PNG);
    try {
      const { text, page } = await toSignIn(new Browser());
      const shown = "Acme &lt;b&gt;&quot;Freight&quot;&lt;/b&gt;";
      expect(text).toContain(`<p class="instance">${shown}</p>`);
      expect(text).toContain(`<title>Sign in · ${shown}</title>`);
      expect(text).toContain("<footer>OllieFMS</footer>");
      expect(text).not.toContain("<b>");
      expect(text).not.toMatch(/\sstyle\s*=/i);
      expect(page.headers.get("content-security-policy")).toBe(CSP);
      const logo = /<img src="([^"]+)" alt="" class="logo">/.exec(text)?.[1] ?? "";
      expect((await t.app.request(logo)).headers.get("content-type")).toBe("image/png");
      const sheet = await t.app.request("/idp/assets/color/ffd400.css");
      expect(text).toContain('<link rel="stylesheet" href="/idp/assets/color/ffd400.css">');
      expect(sheet.headers.get("content-type")).toContain("text/css");
      expect(await sheet.text()).toContain("--accent: #ffd400; --on-accent: #000000;");
      expect((await t.app.request("/idp/assets/color/red.css")).status).toBe(404);
      // Every page that may be shown.
      for (const path of ["/idp/error", "/idp/account/reset", "/idp/account/enrol", "/idp/sign-in"])
        expect(await (await new Browser().get(path)).text(), path).toContain(shown);
      // What an app may read before sign-in: the same, and nothing else.
      const res = await t.app.request("/v1/brand");
      expect(await res.json()).toEqual({
        brand: {
          name: 'Acme <b>"Freight"</b>',
          mainColor: "#ffd400",
          menuColor: null,
          palette: paletteOf("#ffd400"),
          logoUrl: logo,
        },
        theme: null,
        chrome: null,
      });
    } finally {
      await clearLogo(t.db);
      await setBrandText(t.db, { displayName: null, mainColor: null });
    }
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
    expect(res.status).toBe(200);
    const location = res.headers.get("location") ?? "";
    expect(location.startsWith(REDIRECT)).toBe(true);
    expect(queryOf(location).get("state")).toBe("st-1");
    const set = res.headers.getSetCookie().find((line) => line.startsWith("olliefms-idp.session_token="));
    expect(set).toMatch(/; Path=\/; HttpOnly; SameSite=Lax$/);
    expect(set).not.toMatch(/domain=/i);
    const row = await sessionByToken(idpSessionToken(b));
    expect(row?.kind).toBe("idp");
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
    expect(no.status).toBe(200);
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
    expect(yes.status).toBe(200);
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
      // Never the token itself, whatever that ends in.
      [
        "another cookie's token",
        () => attempt({}, `${s.csrf.startsWith("A") ? "B" : "A"}${s.csrf.slice(1)}`),
      ],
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
    expect((await attempt({})).status).toBe(200);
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
    expect((await b.post("/idp/consent", form)).status).toBe(200);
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
    expect((await attempt(NET_B, SECRETS.first)).status).toBe(200);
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
    expect((await attempt(NET_B, SECRETS.first)).status).toBe(200);
  });

  it("believes X-Forwarded-For only from TRUSTED_PROXIES", async () => {
    const proxied = appFor({ TRUSTED_PROXIES: "10.0.0.0/8" });
    expect(
      (await attempt("10.0.0.1", SECRETS.second, { "x-forwarded-for": NET_B }, proxied.app)).status,
    ).toBe(401);
    const keys = (await t.db.select({ key: authFailure.key }).from(authFailure)).map((r) => r.key).sort();
    expect(keys).toEqual(["name:dana net:198.51.100.0/24", "pace:name:dana"]);
  });

  it("believes it only with TRUSTED_PROXY_SECRET, when one is set", async () => {
    const secret = "p".repeat(40);
    const proxied = appFor({ TRUSTED_PROXIES: "10.0.0.0/8", TRUSTED_PROXY_SECRET: secret });
    const from = (headers: Record<string, string>) =>
      attempt("10.0.0.1", SECRETS.second, { "x-forwarded-for": NET_B, ...headers }, proxied.app);
    const nets = async () =>
      (await t.db.select({ key: authFailure.key }).from(authFailure)).map((r) => r.key).sort();
    expect((await from({})).status).toBe(401);
    expect(await nets()).toEqual(["name:dana net:10.0.0.0/24", "pace:name:dana"]);
    advanceLimiter(10);
    expect((await from({ "x-olliefms-proxy-secret": secret })).status).toBe(401);
    expect(await nets()).toContain("name:dana net:198.51.100.0/24");
  });

  it("keys on the identifier alone when there is no usable client address, as before", async () => {
    expect((await attempt("127.0.0.1", SECRETS.second)).status).toBe(401);
    const keys = (await t.db.select({ key: authFailure.key }).from(authFailure)).map((r) => r.key);
    expect(keys).toEqual(["name:dana"]);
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

describe("the pace, when an attempt is neither a success nor a wrong password", () => {
  const paceRows = async () =>
    (await t.db.select().from(authFailure)).filter((row) => row.key.startsWith("pace:"));

  // Each attempt from A that failed for another reason, at the same instant,
  // must leave B free to sign in: the limiter clock does not move.
  const fromB = () => pageAttempt(NET_B, "dana", SECRETS.first);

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
    const keys = signInKeys(signInFailureKey("dana"), "203.0.113.0/24");
    const first = await chargeSignIn(t.db, keys);
    expect(first.ok).toBe(true);
    advanceLimiter(3);
    const later = await chargeSignIn(t.db, signInKeys(signInFailureKey("dana"), "198.51.100.0/24"));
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
  // The page's answers: 200 signs in, 401 is a wrong password, 429 waits.
  const viaUsername = (peer: string, pw: string) => pageAttempt(peer, "dana", pw);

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
    // Once its own wait has passed, the known network signs in though a stranger holds the pace.
    advanceLimiter(2);
    expect(await viaUsername(NET_C, SECRETS.second)).toBe(401);
    expect(await viaUsername(NET_A, SECRETS.first)).toBe(200);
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
    expect(right.status).toBe(200);
    expect((await sessionByToken(idpSessionToken(b)))?.userId).toBe(danaId);
  });

  it("gives the IdP session cookie a life up to the 90-day cap", async () => {
    const b = new Browser();
    const s = await toSignIn(b);
    const res = await password(b, s, "dana", SECRETS.first);
    const set = res.headers.getSetCookie().find((line) => line.startsWith("olliefms-idp.session_token="));
    expect(set).toMatch(/; Max-Age=7776000;/);
  });
});

describe("known networks and account changes", () => {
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
      expect(await pageAttempt(NET_A, "quinn", SECRETS.first)).toBe(200);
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

  it.each(["ES384", "ML-DSA-65"] as const)("signs in with a passkey of %s", async (alg) => {
    const held = key;
    key = createSoftwarePasskey(alg);
    const store = (k: SoftwarePasskey) =>
      t.db
        .update(passkeyTable)
        .set({ credentialID: k.id, publicKey: storedPublicKey(k) })
        .where(eq(passkeyTable.id, keyRowId));
    try {
      await store(key);
      const b = new Browser();
      // The same credential, signed by another key.
      const own = key;
      key = { ...createSoftwarePasskey(alg), id: own.id };
      const forged = await ceremony(b);
      key = own;
      expect((await submit(b, forged.s, forged.answer)).status).toBe(401);
      const { s, answer } = await ceremony(b);
      const res = await submit(b, s, answer);
      expect(queryOf(res.headers.get("location") ?? "").get("code")).toBeTruthy();
    } finally {
      key = held;
      await store(key);
    }
  });

  it("signs in with a discoverable credential, never consulting the password limiter", async () => {
    // The password is locked out on this network.
    for (let i = 0; i < 3; i++) {
      const b = new Browser();
      await password(b, await toSignIn(b), "dana", SECRETS.second);
    }
    const b = new Browser();
    const { s, answer } = await ceremony(b, { counter: 1 });
    const res = await submit(b, s, answer);
    expect(res.status).toBe(200);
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
    expect((await submit(b, s, answer)).status).toBe(200);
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
    expect((await submit(b, s, answer)).status).toBe(200);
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
    expect(done.status).toBe(200);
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
    expect(done.status).toBe(200);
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

  it("returns a browser whose session has ended to the hint's client, unless another user is signed in", async () => {
    const b = new Browser();
    const tokens = await signedIn(b);
    const token = idpSessionToken(b);
    const other = new Browser();
    await signedIn(other);
    const hint = {
      id_token_hint: tokens.id_token ?? "",
      post_logout_redirect_uri: LOGOUT,
      state: "z",
    };
    // Past the idle limit; the browser may still send the cookie.
    await t.db
      .update(sessionTable)
      .set({ expiresAt: new Date(0) })
      .where(eq(sessionTable.token, token));
    for (const browser of [new Browser(), b]) {
      const res = await endSession(browser, hint);
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe(`${LOGOUT}?state=z`);
      const elsewhere = await endSession(browser, {
        ...hint,
        post_logout_redirect_uri: "https://evil.example/",
      });
      expect(elsewhere.status).toBe(200);
      expect(elsewhere.headers.get("location")).toBeNull();
    }
    const refused = await endSession(other, hint);
    expect(refused.status).toBe(400);
    expect(refused.headers.get("location")).toBeNull();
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
    expect(res.status).toBe(200);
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
