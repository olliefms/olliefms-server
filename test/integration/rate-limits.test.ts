import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { clientNetwork } from "../../src/core/http/clientAddress.js";
import {
  bucketKey,
  LIMITS,
  type LimitClass,
  RateLimiter,
  setRefusalWarner,
} from "../../src/core/http/limiter.js";
import { deviceCredential } from "../../src/db/schema/index.js";
import { createAuthServer } from "../../src/idp/authServer.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { DEFAULT_TENANT_ID } from "../../src/tenancy/context.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { seedDevice, unlockRequest } from "../helpers/devices.js";
import { externalApp } from "../helpers/external.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// The per-network limiter as the app mounts it (docs/design/rate-limiter.md):
// the core's own class (device unlock) and dynamic registration, the refusal
// shapes, its place before the body limits, RATE_LIMIT and the default. Each
// case drains a bucket through the injected limiter, with the key the route
// computes, then makes one or two requests: no sleeps, exact Retry-After.

const LISTED = "https://app.example.com";
const DCR_ENV = { IDP_DCR: "on", IDP_DCR_SCOPES: "trips:read", CORS_ORIGINS: LISTED };
const PROBLEM = "https://olliefms.org/problems/";

let t: TestApp;
let limiter: RateLimiter;
let now = 1_000_000;
let ownerId: string;
let peer = 1;
// A fresh client network per call, so no case sees another's bucket.
const freshPeer = () => `198.51.${peer++}.7`;
const warnings: string[] = [];

function drain(limitClass: LimitClass, address: string | null, l: RateLimiter = limiter) {
  const key = bucketKey(DEFAULT_TENANT_ID, address === null ? null : clientNetwork(address));
  for (let i = 0; i < LIMITS[limitClass].burst; i++) expect(l.take(limitClass, key).ok).toBe(true);
}

// Another app on the same database, with its own settings and limiter.
function appWith(env: Record<string, string>, own?: RateLimiter) {
  const config = loadConfig({
    DATABASE_URL: t.url,
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: "http://localhost:3000",
    RP_ID: "localhost",
    ...env,
  });
  return buildApp({
    db: t.db,
    builtin: createBuiltinAccounts({ db: t.db, config, authServer: createAuthServer(t.db, config) }),
    config,
    version: "test",
    driverProfileIdFor: async () => null,
    eventBus: t.eventBus,
    notificationBus: t.notificationBus,
    ...(own ? { limiter: own } : {}),
  });
}

const device = () => seedDevice(t.db, { enrolledBy: ownerId });
const credentials = async (deviceId: string) =>
  (await t.db.select().from(deviceCredential).where(eq(deviceCredential.deviceId, deviceId))).length;

function register(app: { request: TestApp["app"]["request"] }, env: unknown) {
  return app.request(
    "/idp/oauth2/register",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://app.example.com/cb"] }),
    },
    env,
  );
}

beforeAll(async () => {
  limiter = new RateLimiter({ now: () => now });
  t = await testApp(DCR_ENV, { limiter });
  setRefusalWarner((message) => warnings.push(message));
  ownerId = (await createUser(t, { username: "ops", password: "correct horse battery", roles: ["owner"] }))
    .id;
});

afterAll(async () => {
  setRefusalWarner(undefined);
  await t?.stop();
});

describe("writes by one signed-in caller", () => {
  it("are limited per caller, whatever their network; reads are not", async () => {
    await createUser(t, { username: "ops-2", password: "correct horse battery", roles: ["owner"] });
    const [ops, other] = [
      (await accessTokenFor(t, "ops")).headers,
      (await accessTokenFor(t, "ops-2")).headers,
    ];
    const write = (h: Record<string, string>) =>
      t.app.request("/v1/terminals", { method: "POST", headers: h, body: "{}" }, from(freshPeer()));
    const statuses: number[] = [];
    for (let i = 0; i < LIMITS.write.burst; i++) statuses.push((await write(ops)).status);
    expect(statuses).not.toContain(429);
    const refusal = await write(ops);
    expect(refusal.status).toBe(429);
    expect(refusal.headers.get("retry-after")).toBe("1");
    expect((await t.app.request("/v1/me", { headers: ops })).status).toBe(200);
    expect((await write(other)).status).not.toBe(429);
    now += 1000;
    expect((await write(ops)).status).not.toBe(429);
  });
});

describe("device unlock", () => {
  it("answers a drained network 429 problem+json with Retry-After, and issues no bearer", async () => {
    const d = await device();
    const address = freshPeer();
    drain("unlock", address);
    const res = await unlockRequest(t.app, d.id, { secret: d.secret }, {}, from(address));
    expect(res.status).toBe(429);
    expect(res.headers.get("content-type")).toBe("application/problem+json");
    expect(res.headers.get("retry-after")).toBe("1");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { type: string; status: number };
    expect(body.type).toBe(`${PROBLEM}too-many-requests`);
    expect(body.status).toBe(429);
    expect(await credentials(d.id)).toBe(0);
    // A second later the bucket holds a token again.
    now += 1000;
    expect((await unlockRequest(t.app, d.id, { secret: d.secret }, {}, from(address))).status).toBe(200);
    expect(await credentials(d.id)).toBe(1);
  });

  it("leaves another network alone, and keys two IPv6 addresses in one /56 together", async () => {
    const d = await device();
    const address = freshPeer();
    drain("unlock", address);
    expect((await unlockRequest(t.app, d.id, { secret: d.secret }, {}, from(freshPeer()))).status).toBe(200);
    drain("unlock", "2001:db8:aa:bb00::1");
    const sibling = await unlockRequest(t.app, d.id, { secret: d.secret }, {}, from("2001:db8:aa:bbff::9"));
    expect(sibling.status).toBe(429);
    const outside = await unlockRequest(t.app, d.id, { secret: d.secret }, {}, from("2001:db8:aa:cc00::1"));
    expect(outside.status).toBe(200);
  });

  it("refuses before the body is read: an oversized body from a drained network gets 429, not 413", async () => {
    const d = await device();
    const address = freshPeer();
    const big = { secret: "x".repeat(70 * 1024) };
    drain("unlock", address);
    expect((await unlockRequest(t.app, d.id, big, {}, from(address))).status).toBe(429);
    // Another network reaches the body limit.
    expect((await unlockRequest(t.app, d.id, big, {}, from(freshPeer()))).status).toBe(413);
  });

  it("is limited in external mode too", async () => {
    const own = new RateLimiter({ now: () => now });
    const ext = externalApp(t, "https://issuer.example.com", { RATE_LIMIT: "on" }, { limiter: own });
    const d = await device();
    const address = freshPeer();
    drain("unlock", address, own);
    const res = await unlockRequest(ext, d.id, { secret: d.secret }, {}, from(address));
    expect(res.status).toBe(429);
    expect(((await res.json()) as { type: string }).type).toBe(`${PROBLEM}too-many-requests`);
    expect(await credentials(d.id)).toBe(0);
  });

  it("charges a refused request nothing more, and an end-to-end burst over HTTP is refused at the burst", async () => {
    const d = await device();
    const address = freshPeer();
    const statuses: number[] = [];
    for (let i = 0; i < LIMITS.unlock.burst + 2; i++) {
      statuses.push((await unlockRequest(t.app, d.id, { secret: "wrong" }, {}, from(address))).status);
    }
    expect(statuses.slice(0, LIMITS.unlock.burst).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(LIMITS.unlock.burst)).toEqual([429, 429]);
  });
});

describe("Origin", () => {
  it("refuses a foreign Origin before any work, spending nothing, in every RATE_LIMIT", async () => {
    const off = appWith({ RATE_LIMIT: "off" });
    for (const app of [t.app, off]) {
      const d = await device();
      const address = freshPeer();
      for (const origin of [
        "https://evil.example.com",
        "http://evil.example.com",
        "null",
        "capacitor://a, https://evil.example.com",
        "not an origin",
      ]) {
        const res = await unlockRequest(app, d.id, { secret: d.secret }, { origin }, from(address));
        expect(res.status).toBe(403);
        expect(((await res.json()) as { type: string }).type).toBe(`${PROBLEM}forbidden`);
      }
      expect(await credentials(d.id)).toBe(0);
    }
    // Spent nothing: the whole burst is still there afterwards.
    const address = freshPeer();
    const d = await device();
    for (let i = 0; i < 3; i++) {
      await unlockRequest(
        t.app,
        d.id,
        { secret: "x" },
        { origin: "https://evil.example.com" },
        from(address),
      );
    }
    drain("unlock", address);
  });

  it("serves no Origin, this server's and a listed one", async () => {
    const d = await device();
    for (const origin of [
      undefined,
      "http://localhost:3000",
      LISTED,
      "capacitor://localhost",
      "ionic://localhost",
      "tauri://localhost",
    ]) {
      const headers: Record<string, string> = origin ? { origin } : {};
      expect(
        (await unlockRequest(t.app, d.id, { secret: d.secret }, headers, from(freshPeer()))).status,
      ).toBe(200);
    }
  });

  it("puts the CORS headers on a 429 for a listed origin", async () => {
    const d = await device();
    const address = freshPeer();
    drain("unlock", address);
    const res = await unlockRequest(t.app, d.id, { secret: d.secret }, { origin: LISTED }, from(address));
    expect(res.status).toBe(429);
    expect(res.headers.get("access-control-allow-origin")).toBe(LISTED);
    expect(res.headers.get("access-control-expose-headers")).toMatch(/Retry-After/);
  });
});

describe("concurrency", () => {
  it("admits exactly the burst from one network when its requests arrive together", async () => {
    const d = await device();
    const address = freshPeer();
    const statuses = await Promise.all(
      Array.from(
        { length: LIMITS.unlock.burst + 10 },
        async () => (await unlockRequest(t.app, d.id, { secret: "wrong" }, {}, from(address))).status,
      ),
    );
    expect(statuses.filter((s) => s === 401)).toHaveLength(LIMITS.unlock.burst);
    expect(statuses.filter((s) => s === 429)).toHaveLength(10);
  });
});

describe("dynamic registration", () => {
  it("spends no token on a body of another media type", async () => {
    const address = freshPeer();
    for (let i = 0; i < 5; i++) {
      const res = await t.app.request(
        "/idp/oauth2/register",
        { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" },
        from(address),
      );
      expect(res.status).not.toBe(429);
    }
    expect(limiter.peek("register", bucketKey(DEFAULT_TENANT_ID, clientNetwork(address)))).toEqual({
      ok: true,
    });
    drain("register", address);
    const res = await register(t.app, from(address));
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "temporarily_unavailable" });
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("retry-after")).toBe("720");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

describe("RATE_LIMIT", () => {
  it("off mounts nothing, even with a limiter given: past the burst, unlock and register pass", async () => {
    const own = new RateLimiter({ now: () => now });
    const off = appWith({ ...DCR_ENV, RATE_LIMIT: "off" }, own);
    const d = await device();
    const address = freshPeer();
    drain("unlock", address, own);
    drain("register", address, own);
    expect((await unlockRequest(off, d.id, { secret: d.secret }, {}, from(address))).status).toBe(200);
    // Past the in-memory burst; the database caps still apply (30 an hour).
    for (let i = 0; i < 3; i++) expect((await register(off, from(address))).status).toBe(201);
    expect(own.size).toBe(2);
  });

  it("on, with no limiter given, builds its own with the default clock, and it limits", async () => {
    // The default clock, frozen: no token comes back while the burst is spent.
    vi.spyOn(performance, "now").mockReturnValue(5_000_000);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const on = appWith({ RATE_LIMIT: "on" });
    const d = await device();
    const address = freshPeer();
    const statuses: number[] = [];
    for (let i = 0; i < LIMITS.unlock.burst + 1; i++) {
      statuses.push((await unlockRequest(on, d.id, { secret: "wrong" }, {}, from(address))).status);
    }
    expect(statuses.at(-1)).toBe(429);
    expect(statuses.filter((s) => s === 429)).toHaveLength(1);
  });

  it("unset is on: testApp with a limiter limits, testApp without one does not", async () => {
    expect(t.config.rateLimit).toBe("on");
    const plain = appWith({ RATE_LIMIT: "off" });
    const d = await device();
    const address = freshPeer();
    for (let i = 0; i < LIMITS.unlock.burst + 2; i++) {
      expect((await unlockRequest(plain, d.id, { secret: "wrong" }, {}, from(address))).status).toBe(401);
    }
  });
});

describe("logging", () => {
  it("logs the first refusal in a class once, not once per refused request", async () => {
    // A new sink forgets what was logged before.
    setRefusalWarner((message) => warnings.push(message));
    warnings.length = 0;
    const d = await device();
    const address = freshPeer();
    drain("unlock", address);
    for (let i = 0; i < 5; i++) {
      expect((await unlockRequest(t.app, d.id, { secret: "wrong" }, {}, from(address))).status).toBe(429);
    }
    drain("register", address);
    for (let i = 0; i < 3; i++) expect((await register(t.app, from(address))).status).toBe(429);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/first refusal in class unlock/);
    expect(warnings[1]).toMatch(/first refusal in class register/);
  });
});
