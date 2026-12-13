import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { toWire } from "../../src/core/auth/prefix.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { LIMITS, type LimitClass, RateLimiter, setRefusalWarner } from "../../src/core/http/limiter.js";
import { authFailure } from "../../src/db/schema/auth.js";
import { CONSENT_PAGE, LOGIN_PAGE } from "../../src/idp/authServer.js";
import { REGISTER_PATH } from "../../src/idp/dcr.js";
import { ENROL_OPTIONS_PATH, ENROL_PAGE, RESET_ACCOUNT_PATH, RESET_PAGE } from "../../src/idp/links.js";
import { AUTHORIZE_PATH, PASSKEY_OPTIONS_PAGE, REVOKE_PATH, TOKEN_PATH } from "../../src/idp/oauthRoutes.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { ORIGIN, pkce, REDIRECT, RESOURCE } from "../helpers/oauth.js";
import { firstPartyClient } from "../helpers/tokens.js";

// Security property for the quick-start stack (docker-compose.yml): a connection
// that arrives as loopback or as the compose network gateway — the peers the
// published API port presents — must not choose its rate-limit network with
// X-Forwarded-For. Rotating that header must not mint a fresh bucket, and naming
// another network must not spend that network's budget. The sign-in failure row
// must not be stored on the named network either.
//
// The shipped trust list is what the compose file sets, over .env:
// 127.0.0.1/32, ::1/128, and the default gateway 10.247.13.1/32.

const SHIPPED_PROXIES = "127.0.0.1/32,::1/128,10.247.13.1/32";
// Socket peers a host process is seen as when it opens the published port or
// the container's address on the bridge. The mapped form is what a dual-stack
// listener reports for the same IPv4 gateway.
const PUBLISHED_PORT_PEERS = ["10.247.13.1", "::ffff:10.247.13.1", "127.0.0.1", "::1"] as const;
const VICTIM = "203.0.113.10";
const ACCOUNT = "ada";
const PASSWORD = "placeholder-password";
const WRONG_PASSWORD = "placeholder-wrong";

const DEVICE_UNLOCK = "/v1/devices/00000000-0000-4000-8000-000000000001/unlock";

type Call = {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | (() => string);
};

let clientId = "";

// Every route mountRateLimits keys with the client network. One call per limit
// class drains that class; the rest must refuse once that budget is gone.
const CLASSES: { limitClass: LimitClass; calls: Call[] }[] = [
  {
    limitClass: "sign-in",
    calls: [
      {
        method: "POST",
        path: LOGIN_PAGE,
        headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
        body: "method=password",
      },
    ],
  },
  {
    limitClass: "token",
    calls: [
      {
        method: "POST",
        path: TOKEN_PATH,
        headers: { "content-type": "text/plain", origin: ORIGIN },
        body: "grant_type=client_credentials",
      },
      {
        method: "POST",
        path: REVOKE_PATH,
        headers: { "content-type": "text/plain", origin: ORIGIN },
        body: "token=placeholder",
      },
    ],
  },
  {
    limitClass: "token-failure",
    calls: [
      {
        method: "POST",
        path: TOKEN_PATH,
        headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
        body: () =>
          new URLSearchParams({
            grant_type: "authorization_code",
            code: "not-a-code",
            code_verifier: "v".repeat(43),
            redirect_uri: REDIRECT,
            client_id: clientId,
            resource: RESOURCE,
          }).toString(),
      },
      {
        method: "POST",
        path: REVOKE_PATH,
        headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
        body: "token=placeholder",
      },
    ],
  },
  {
    limitClass: "authorize",
    calls: [
      { method: "GET", path: AUTHORIZE_PATH },
      { method: "GET", path: LOGIN_PAGE },
      { method: "GET", path: CONSENT_PAGE },
      {
        method: "POST",
        path: CONSENT_PAGE,
        headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
        body: "decision=deny",
      },
    ],
  },
  {
    limitClass: "passkey",
    calls: [
      {
        method: "POST",
        path: PASSKEY_OPTIONS_PAGE,
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: "{}",
      },
    ],
  },
  {
    limitClass: "reset",
    calls: [
      {
        method: "POST",
        path: RESET_PAGE,
        headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
        body: "password=placeholder-password",
      },
      {
        method: "POST",
        path: ENROL_PAGE,
        headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
        body: "password=placeholder-password",
      },
      {
        method: "POST",
        path: RESET_ACCOUNT_PATH,
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: "{}",
      },
      {
        method: "POST",
        path: ENROL_OPTIONS_PATH,
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: "{}",
      },
    ],
  },
  {
    limitClass: "register",
    calls: [
      {
        method: "POST",
        path: REGISTER_PATH,
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: "{}",
      },
    ],
  },
  {
    limitClass: "unlock",
    calls: [
      {
        method: "POST",
        path: DEVICE_UNLOCK,
        headers: { "content-type": "application/json" },
        body: "{}",
      },
    ],
  },
];

let t: TestApp;
let limiter: RateLimiter;
let now = 1_000_000;
let seq = 1;

// A fresh /24 per call, never the gateway's and never the victim's.
function freshNetwork(): string {
  const n = seq++;
  return `198.${(n >> 8) & 0xff}.${n & 0xff}.10`;
}

function call(peer: string, spec: Call, forwardedFor?: string) {
  const headers = { ...(spec.headers ?? {}) };
  if (forwardedFor !== undefined) headers["x-forwarded-for"] = forwardedFor;
  const body = typeof spec.body === "function" ? spec.body() : spec.body;
  return t.app.request(
    `${RESOURCE}${spec.path}`,
    { method: spec.method, headers, ...(body !== undefined ? { body } : {}) },
    from(peer),
  );
}

beforeAll(async () => {
  limiter = new RateLimiter({ now: () => now });
  const env = { TRUSTED_PROXIES: SHIPPED_PROXIES, IDP_DCR: "on", IDP_DCR_SCOPES: "trips:read" };
  t = await testApp(env, { limiter });
  setRefusalWarner(() => {});
  await createUser(t, { username: ACCOUNT, password: PASSWORD, roles: ["owner"] });
  clientId = await firstPartyClient(t);
});

beforeEach(() => {
  now += 3_600_000;
});

afterAll(async () => {
  setRefusalWarner(undefined);
  await t?.stop();
});

describe("published-port peer cannot forge the rate-limit network", () => {
  for (const peer of PUBLISHED_PORT_PEERS) {
    describe(`socket peer ${peer}`, () => {
      for (const group of CLASSES) {
        const [primary, ...rest] = group.calls;
        if (!primary) throw new Error(group.limitClass);

        it(`${group.limitClass}: a new X-Forwarded-For does not get its own budget`, async () => {
          for (let i = 0; i < LIMITS[group.limitClass].burst; i++) {
            await call(peer, primary, freshNetwork());
          }
          const extra = await call(peer, primary, freshNetwork());
          expect(extra.status).toBe(429);
          for (const sibling of rest) {
            const res = await call(peer, sibling, freshNetwork());
            expect(res.status, sibling.path).toBe(429);
          }
        });

        it(`${group.limitClass}: naming another network does not empty that network's budget`, async () => {
          for (let i = 0; i < LIMITS[group.limitClass].burst; i++) {
            await call(peer, primary, VICTIM);
          }
          const victim = await call(VICTIM, primary);
          expect(victim.status).not.toBe(429);
          for (const sibling of rest) {
            const res = await call(VICTIM, sibling);
            expect(res.status, sibling.path).not.toBe(429);
          }
        });
      }
    });
  }
});

describe("password sign-in failure is not stored on the forged network", () => {
  async function wrongPassword(peer: string, forwardedFor: string) {
    const clientId = await firstPartyClient(t);
    const jar = new Map<string, string>();
    const cookie = () => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    const take = (res: Response) => {
      for (const line of res.headers.getSetCookie()) {
        const pair = line.split(";")[0] ?? "";
        const at = pair.indexOf("=");
        jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
      }
    };
    const get = async (path: string) => {
      const res = await t.app.request(
        new URL(path, RESOURCE).toString(),
        { headers: { cookie: cookie(), accept: "text/html" } },
        from(peer),
      );
      take(res);
      return res;
    };
    const { challenge } = pkce();
    const authorize = await get(
      `/idp/oauth2/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT,
        scope: toWire(SCOPE.meRead, t.config.scopePrefix),
        state: "st",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: RESOURCE,
      })}`,
    );
    const page = await (await get(authorize.headers.get("location") ?? "")).text();
    const field = (name: string) =>
      (new RegExp(`name="${name}" value="([^"]*)"`).exec(page)?.[1] ?? "").replace(/&amp;/g, "&");
    return t.app.request(
      `${RESOURCE}/idp/sign-in`,
      {
        method: "POST",
        headers: {
          cookie: cookie(),
          "content-type": "application/x-www-form-urlencoded",
          origin: ORIGIN,
          "x-forwarded-for": forwardedFor,
        },
        body: new URLSearchParams({
          oauth_query: field("oauth_query"),
          csrf: field("csrf"),
          method: "password",
          username: ACCOUNT,
          password: WRONG_PASSWORD,
        }).toString(),
      },
      from(peer),
    );
  }

  it("a wrong password from the gateway is not charged to the named network", async () => {
    await t.db.delete(authFailure);
    const res = await wrongPassword("10.247.13.1", VICTIM);
    expect(res.status).toBe(401);
    const keys = (await t.db.select({ key: authFailure.key }).from(authFailure)).map((row) => row.key);
    expect(keys.some((key) => key.includes("203.0.113"))).toBe(false);
  });

  it("a wrong password from loopback is not charged to the named network", async () => {
    await t.db.delete(authFailure);
    const res = await wrongPassword("127.0.0.1", "198.51.100.10");
    expect(res.status).toBe(401);
    const keys = (await t.db.select({ key: authFailure.key }).from(authFailure)).map((row) => row.key);
    expect(keys.some((key) => key.includes("198.51.100"))).toBe(false);
  });
});
