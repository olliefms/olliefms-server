import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { toWire } from "../../src/core/auth/prefix.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { clientNetwork } from "../../src/core/http/clientAddress.js";
import {
  bucketKey,
  LIMITS,
  type LimitClass,
  RateLimiter,
  setRefusalWarner,
} from "../../src/core/http/limiter.js";
import { authFailure, authKnownNetwork } from "../../src/db/schema/auth.js";
import { setLimiterClock } from "../../src/idp/accountLimit.js";
import { createAuthServer } from "../../src/idp/authServer.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { setPasswordWorkDelay } from "../../src/idp/passwordWork.js";
import { DEFAULT_TENANT_ID } from "../../src/tenancy/context.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { ORIGIN, oauthKit, pkce, REDIRECT, RESOURCE } from "../helpers/oauth.js";
import { firstPartyClient, passwordAttempt } from "../helpers/tokens.js";

// The built-in identity provider's per-network limits (docs/design/
// rate-limiter.md): token and revoke with their failure class, authorize and
// the pages, sign-in, passkey options and the one-time link posts. Buckets are
// drained through the injected limiter with the key each route computes, so a
// case makes one or two requests; the clock moves only when a case moves it.

const PASSWORD = "correct horse battery";
const RATE_LIMITED_TEXT = "Too many requests came from your network. Wait a minute and try again.";
const EVIL = "https://evil.example.com";
const LISTED = "https://app.example.com";
// Hybrid apps' webviews: an Origin no CORS_ORIGINS can list, and no browser page can send.
const APP_ORIGINS = ["capacitor://localhost", "ionic://localhost", "tauri://localhost"];
// What a hostile page can send, and malformed or repeated values.
const FOREIGN_ORIGINS = [
  EVIL,
  "http://evil.example.com",
  "null",
  "capacitor://a, https://evil.example.com",
  "not an origin",
  "https://app.example.com/path",
];
// A hostile page's image, script or no-cors fetch, and its iframe.
const CROSS_SITE_SUBRESOURCE = {
  "sec-fetch-site": "cross-site",
  "sec-fetch-mode": "no-cors",
  "sec-fetch-dest": "image",
};
const CROSS_SITE_FRAME = {
  "sec-fetch-site": "cross-site",
  "sec-fetch-mode": "navigate",
  "sec-fetch-dest": "iframe",
};
const CROSS_SITE_NAVIGATION = {
  "sec-fetch-site": "cross-site",
  "sec-fetch-mode": "navigate",
  "sec-fetch-dest": "document",
};

let t: TestApp;
let limiter: RateLimiter;
let now = 1_000_000;
let peer = 1;
let userId: string;
let clientId: string;
const freshPeer = () => `203.0.${peer++}.7`;

// Spend every token the key has left in the class.
function drain(limitClass: LimitClass, address: string, l: RateLimiter = limiter) {
  const key = bucketKey(DEFAULT_TENANT_ID, clientNetwork(address));
  for (let i = 0; i <= LIMITS[limitClass].burst && l.take(limitClass, key).ok; i++);
  expect(l.peek(limitClass, key).ok).toBe(false);
}

// How many tokens the key has left in the class, spending them.
function remaining(limitClass: LimitClass, address: string): number {
  const key = bucketKey(DEFAULT_TENANT_ID, clientNetwork(address));
  let n = 0;
  while (n <= LIMITS[limitClass].burst && limiter.take(limitClass, key).ok) n++;
  return n;
}

type Req = { method?: string; headers?: Record<string, string>; body?: string };
const send = (
  path: string,
  address: string,
  init: Req = {},
  app: { request: TestApp["app"]["request"] } = t.app,
) => app.request(`${RESOURCE}${path}`, init, from(address));

const formPost = (body: string, origin: string | null = ORIGIN): Req => ({
  method: "POST",
  headers: {
    "content-type": "application/x-www-form-urlencoded",
    ...(origin ? { origin } : {}),
  },
  body,
});

const tokenPost = (form: Record<string, string>, origin?: string): Req => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", ...(origin ? { origin } : {}) },
  body: new URLSearchParams(form).toString(),
});

const badCode = () => ({
  grant_type: "authorization_code",
  code: "not-a-code",
  code_verifier: "v".repeat(43),
  redirect_uri: REDIRECT,
  client_id: clientId,
  resource: RESOURCE,
});

// A real code for the user, from an in-process authorize; the form that spends it.
async function goodCode() {
  const kit = oauthKit(t);
  return kit.code({
    cookie: kit.idpCookie(await kit.issueSession(userId)),
    clientId,
    scope: toWire(SCOPE.meRead, t.config.scopePrefix),
  });
}

async function expectOAuthRefusal(res: Response, retryAfter: string) {
  expect(res.status).toBe(429);
  expect(res.headers.get("content-type")).toBe("application/json");
  expect(res.headers.get("retry-after")).toBe(retryAfter);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(await res.json()).toEqual({ error: "temporarily_unavailable" });
}

async function expectPageRefusal(res: Response, retryAfter: string) {
  expect(res.status).toBe(429);
  expect(res.headers.get("content-type")).toMatch(/^text\/html/);
  expect(res.headers.get("location")).toBeNull();
  expect(res.headers.get("retry-after")).toBe(retryAfter);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(await res.text()).toContain(RATE_LIMITED_TEXT);
}

async function expectJsonRefusal(res: Response, retryAfter: string) {
  expect(res.status).toBe(429);
  expect(res.headers.get("content-type")).toBe("application/json");
  expect(res.headers.get("retry-after")).toBe(retryAfter);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(await res.json()).toEqual({ error: "rate_limited" });
}

beforeAll(async () => {
  limiter = new RateLimiter({ now: () => now });
  t = await testApp({ CORS_ORIGINS: LISTED }, { limiter });
  setRefusalWarner(() => {});
  userId = (await createUser(t, { username: "ops", password: PASSWORD, roles: ["owner"] })).id;
  clientId = await firstPartyClient(t);
});

// Every bucket full again: in-process requests share one key.
beforeEach(() => {
  now += 3600_000;
});

afterEach(() => {
  setPasswordWorkDelay(undefined);
  setLimiterClock(undefined);
});

afterAll(async () => {
  setRefusalWarner(undefined);
  await t?.stop();
});

describe("refusal per class", () => {
  it("token and revoke: OAuth JSON", async () => {
    const a = freshPeer();
    drain("token", a);
    await expectOAuthRefusal(await send("/idp/oauth2/token", a, tokenPost(badCode())), "1");
    await expectOAuthRefusal(await send("/idp/oauth2/revoke", a, tokenPost({ token: "x" })), "1");
  });

  it("token-failure: a drained network is refused at token and revoke, spending no token", async () => {
    const a = freshPeer();
    drain("token-failure", a);
    await expectOAuthRefusal(await send("/idp/oauth2/token", a, tokenPost(badCode())), "3");
    await expectOAuthRefusal(await send("/idp/oauth2/revoke", a, tokenPost({ token: "x" })), "3");
    expect(remaining("token", a)).toBe(LIMITS.token.burst);
  });

  it.each([
    ["GET /idp/oauth2/authorize", "/idp/oauth2/authorize?client_id=x", {}],
    ["GET /idp/sign-in", "/idp/sign-in", {}],
    ["GET /idp/consent", "/idp/consent", {}],
    ["POST /idp/consent", "/idp/consent", formPost("csrf=x")],
  ] as const)("authorize: %s gives the HTML page, never a redirect", async (_name, path, init) => {
    const a = freshPeer();
    drain("authorize", a);
    await expectPageRefusal(await send(path, a, init), "1");
  });

  it("sign-in: POST /idp/sign-in gives the HTML page", async () => {
    const a = freshPeer();
    drain("sign-in", a);
    await expectPageRefusal(await send("/idp/sign-in", a, formPost("method=password")), "3");
  });

  it("passkey: the options post gives page JSON", async () => {
    const a = freshPeer();
    drain("passkey", a);
    await expectJsonRefusal(await send("/idp/sign-in/passkey-options", a, formPost("csrf=x")), "3");
  });

  it("reset: the link posts share one bucket, the forms' answer HTML and the scripts' JSON", async () => {
    const a = freshPeer();
    drain("reset", a);
    await expectPageRefusal(await send("/idp/account/reset", a, formPost("csrf=x")), "3");
    await expectPageRefusal(await send("/idp/account/enrol", a, formPost("csrf=x")), "3");
    await expectJsonRefusal(await send("/idp/account/reset/account", a, formPost("csrf=x")), "3");
    await expectJsonRefusal(await send("/idp/account/enrol/options", a, formPost("csrf=x")), "3");
  });

  it("leaves the discovery, keys, userinfo, end-session and error pages unlimited", async () => {
    const a = freshPeer();
    for (const cls of ["token", "token-failure", "authorize", "sign-in", "passkey", "reset"] as const) {
      drain(cls, a);
    }
    for (const path of [
      "/idp/.well-known/openid-configuration",
      "/idp/jwks",
      "/idp/oauth2/userinfo",
      "/idp/oauth2/end-session",
      "/idp/error",
      "/idp/denied",
      "/idp/assets/passkey.js",
    ]) {
      expect((await send(path, a)).status, path).not.toBe(429);
    }
  });
});

describe("keys", () => {
  it("leaves another network alone, and keys two IPv6 addresses in one /56 together", async () => {
    drain("sign-in", "2001:db8:1:200::1");
    const sibling = await send("/idp/sign-in", "2001:db8:1:2ff::7", formPost("method=password"));
    expect(sibling.status).toBe(429);
    const other = await send("/idp/sign-in", freshPeer(), formPost("method=password"));
    expect(other.status).not.toBe(429);
  });
});

describe("before the body", () => {
  it("refuses an oversized sign-in post with 429, not the body limit's 400", async () => {
    const big = formPost(`method=password&password=${"x".repeat(70 * 1024)}`);
    const a = freshPeer();
    drain("sign-in", a);
    expect((await send("/idp/sign-in", a, big)).status).toBe(429);
    expect((await send("/idp/sign-in", freshPeer(), big)).status).toBe(400);
    const b = freshPeer();
    drain("token", b);
    const bigToken = tokenPost({ ...badCode(), pad: "x".repeat(70 * 1024) });
    expect((await send("/idp/oauth2/token", b, bigToken)).status).toBe(429);
  });
});

describe("spending", () => {
  it.each([
    ["POST /idp/sign-in", "/idp/sign-in", "sign-in"],
    ["POST /idp/sign-in/passkey-options", "/idp/sign-in/passkey-options", "passkey"],
    ["POST /idp/consent", "/idp/consent", "authorize"],
    ["POST /idp/account/reset", "/idp/account/reset", "reset"],
    ["POST /idp/account/reset/account", "/idp/account/reset/account", "reset"],
    ["POST /idp/account/enrol", "/idp/account/enrol", "reset"],
    ["POST /idp/account/enrol/options", "/idp/account/enrol/options", "reset"],
  ] as const)("%s: a foreign or absent Origin spends nothing", async (_name, path, cls) => {
    const a = freshPeer();
    const key = bucketKey(DEFAULT_TENANT_ID, clientNetwork(a));
    for (let i = 1; i < LIMITS[cls].burst; i++) limiter.take(cls, key);
    // One token left.
    for (const origin of [EVIL, null, "null", EVIL]) {
      const res = await send(path, a, formPost("csrf=x", origin));
      expect(res.status).toBe(403);
    }
    expect((await send(path, a, formPost("csrf=x"))).status).not.toBe(429);
    expect((await send(path, a, formPost("csrf=x"))).status).toBe(429);
  });

  it.each(["/idp/oauth2/token", "/idp/oauth2/revoke"])(
    "%s: a foreign Origin is refused before any work and spends nothing",
    async (path) => {
      const a = freshPeer();
      for (const origin of FOREIGN_ORIGINS) {
        const res = await send(path, a, tokenPost(badCode(), origin));
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
          error: "invalid_request",
          error_description: "the request's Origin is not this server's or a listed one",
        });
      }
      expect(remaining("token", a)).toBe(LIMITS.token.burst);
      expect(remaining("token-failure", a)).toBe(LIMITS["token-failure"].burst);
    },
  );

  it("the token endpoint still serves no Origin, the issuer's and a listed one, and they spend", async () => {
    const a = freshPeer();
    for (const origin of [undefined, ORIGIN, LISTED, ...APP_ORIGINS]) {
      const res = await send("/idp/oauth2/token", a, tokenPost(await goodCode(), origin));
      expect(res.status, String(origin)).toBe(200);
    }
    expect(remaining("token", a)).toBe(LIMITS.token.burst - 3 - APP_ORIGINS.length);
  });

  it.each([
    ["GET /idp/oauth2/authorize", "/idp/oauth2/authorize?client_id=x"],
    ["GET /idp/sign-in", "/idp/sign-in"],
    ["GET /idp/consent", "/idp/consent"],
  ])("%s: a cross-site subresource or frame is refused with a page and spends nothing", async (_n, path) => {
    const a = freshPeer();
    for (const headers of [
      CROSS_SITE_SUBRESOURCE,
      CROSS_SITE_FRAME,
      { ...CROSS_SITE_SUBRESOURCE, "sec-fetch-mode": "cors" },
      // Speculative loads, whatever site they come from.
      { "sec-purpose": "prefetch" },
      { "sec-purpose": "prefetch;prerender" },
      { ...CROSS_SITE_NAVIGATION, "sec-purpose": "prefetch" },
    ]) {
      const res = await send(path, a, { headers });
      expect(res.status).toBe(403);
      expect(res.headers.get("location")).toBeNull();
      expect(await res.text()).toContain("did not come from this server");
    }
    expect(remaining("authorize", a)).toBe(LIMITS.authorize.burst);
  });

  it("an authorize navigation from another site still works, and spends", async () => {
    const a = freshPeer();
    const kit = oauthKit(t);
    const { challenge } = pkce();
    const params = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      scope: toWire(SCOPE.meRead, t.config.scopePrefix),
      state: "st",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: RESOURCE,
    });
    const res = await send(`/idp/oauth2/authorize?${params}`, a, {
      headers: { ...CROSS_SITE_NAVIGATION, cookie: kit.idpCookie(await kit.issueSession(userId)) },
    });
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location") ?? "", ORIGIN).searchParams.get("code")).toBeTruthy();
    // Same-site subresources are not refused either.
    const sameSite = await send("/idp/sign-in", a, {
      headers: { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" },
    });
    expect(sameSite.status).not.toBe(403);
    expect(remaining("authorize", a)).toBe(LIMITS.authorize.burst - 2);
  });

  it("logs a page post's Origin refusal at most once, not once per request", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (let i = 0; i < 5; i++) {
        expect((await send("/idp/sign-in", freshPeer(), formPost("csrf=x", EVIL))).status).toBe(403);
        expect((await send("/idp/consent", freshPeer(), formPost("csrf=x", EVIL))).status).toBe(403);
      }
      expect(warn.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("token-failure", () => {
  it("repeated invalid_grant drains it, then even a valid exchange is refused; the refusal spends no token", async () => {
    const a = freshPeer();
    for (let i = 0; i < LIMITS["token-failure"].burst; i++) {
      const res = await send("/idp/oauth2/token", a, tokenPost(badCode()));
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_grant");
    }
    const good = await goodCode();
    await expectOAuthRefusal(await send("/idp/oauth2/token", a, tokenPost(good)), "3");
    // The burst less the failures, and nothing for the refusal.
    expect(remaining("token", a)).toBe(LIMITS.token.burst - LIMITS["token-failure"].burst);
    // From another network the code still works: the refusal spent nothing.
    expect((await send("/idp/oauth2/token", freshPeer(), tokenPost(good))).status).toBe(200);
  });

  it("a success never charges it", async () => {
    const a = freshPeer();
    expect((await send("/idp/oauth2/token", a, tokenPost(await goodCode()))).status).toBe(200);
    expect(remaining("token-failure", a)).toBe(LIMITS["token-failure"].burst);
  });

  it("invalid_request and invalid_client on revoke: only invalid_client charges", async () => {
    const a = freshPeer();
    const wrongType = await send("/idp/oauth2/token", a, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "grant_type=authorization_code",
    });
    expect(wrongType.status).toBe(400);
    expect(((await wrongType.json()) as { error: string }).error).toBe("invalid_request");
    const unknownClient = await send("/idp/oauth2/revoke", a, tokenPost({ token: "x", client_id: "nobody" }));
    expect(((await unknownClient.json()) as { error?: string }).error).toBe("invalid_client");
    expect(remaining("token-failure", a)).toBe(LIMITS["token-failure"].burst - 1);
  });

  it("the limiter's own 429 does not charge it", async () => {
    const a = freshPeer();
    drain("token", a);
    for (let i = 0; i < 3; i++) {
      expect((await send("/idp/oauth2/token", a, tokenPost(badCode()))).status).toBe(429);
    }
    expect(remaining("token-failure", a)).toBe(LIMITS["token-failure"].burst);
  });
});

describe("the per-account sign-in limiter", () => {
  const snapshot = async () =>
    JSON.stringify({
      failures: await t.db.select().from(authFailure).orderBy(authFailure.key),
      networks: await t.db.select().from(authKnownNetwork).orderBy(authKnownNetwork.key),
    });

  it("is untouched by a per-network 429: no row written, charged, reset or undone, no password checked", async () => {
    const a = freshPeer();
    // An earlier wrong password from A: a failure row the refused correct one must not reset.
    const earlier = await passwordAttempt(t, "ops", "wrong password", { peer: a });
    expect(earlier.res.status).toBe(401);
    const before = await snapshot();
    expect(before).toContain('"failures":[{');
    let compared = 0;
    setPasswordWorkDelay(async () => {
      compared++;
    });
    drain("sign-in", a);
    const wrong = await passwordAttempt(t, "ops", "another wrong password", { peer: a });
    await expectPageRefusal(wrong.res, "3");
    const right = await passwordAttempt(t, "ops", PASSWORD, { peer: a });
    await expectPageRefusal(right.res, "3");
    expect(compared).toBe(0);
    expect(await snapshot()).toBe(before);
    // Network B still signs in, and that does check a password. The earlier
    // failure set the identifier's two-second pace; step past it.
    setLimiterClock(() => new Date(Date.now() + 10_000));
    const b = await passwordAttempt(t, "ops", PASSWORD, { peer: freshPeer() });
    expect(b.res.status).toBe(200);
    expect(compared).toBeGreaterThan(0);
  });
});

describe("RATE_LIMIT=off", () => {
  it("mounts nothing: token and sign-in pass past a drained bucket of the limiter given", async () => {
    const own = new RateLimiter({ now: () => now });
    const config = loadConfig({
      DATABASE_URL: t.url,
      AUTH_SECRET: "t".repeat(40),
      PUBLIC_BASE_URL: ORIGIN,
      RP_ID: "localhost",
      RATE_LIMIT: "off",
    });
    const off = buildApp({
      db: t.db,
      builtin: createBuiltinAccounts({ db: t.db, config, authServer: createAuthServer(t.db, config) }),
      config,
      version: "test",
      driverProfileIdFor: async () => null,
      eventBus: t.eventBus,
      notificationBus: t.notificationBus,
      limiter: own,
    });
    const a = freshPeer();
    for (const cls of ["token", "token-failure", "sign-in", "authorize"] as const) drain(cls, a, own);
    for (let i = 0; i < 3; i++) {
      expect((await send("/idp/oauth2/token", a, tokenPost(badCode()), off)).status).toBe(400);
      expect((await send("/idp/sign-in", a, formPost("method=password"), off)).status).not.toBe(429);
      expect((await send("/idp/sign-in", a, {}, off)).status).not.toBe(429);
    }
  });
});
