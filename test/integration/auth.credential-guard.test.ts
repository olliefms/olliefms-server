import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FORWARDED_AUTH_ROUTES } from "../../src/app.js";
import { apikey as apikeyTable, deviceSessions, passkey as passkeyTable } from "../../src/db/schema/index.js";
import {
  AUTH_DISPATCHER_PATH,
  assertRoutesClassified,
  type RouteAccess,
  routeAccessOf,
  UNLISTED_AUTH_METHOD,
} from "../../src/policy/credentials.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

const PASSWORD = "correct horse battery";
const GUARD_DETAIL = "Credential management requires a full user session";

let t: TestApp;
let userId: string;
let fullHeaders: Record<string, string>;
let scopedHeaders: Record<string, string>;
let deviceHeaders: Record<string, string>;
let apiKey: string;

const json = (body: unknown, headers: Record<string, string>) => ({
  method: "POST" as const,
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

function concrete(path: string): string {
  return path.replaceAll(/:([A-Za-z0-9_]+)/g, (_match, name: string) =>
    name === "id" ? userId : "00000000-0000-4000-8000-000000000099",
  );
}

type Found = { method: string; path: string; access: RouteAccess };

// app.routes from the built app, plus every forwarded allowlist entry.
// Classes come from the declarations those routes made, not from a shape list.
function discoveredRoutes(): Found[] {
  const found: Found[] = [];
  const seen = new Set<string>();
  for (const route of t.app.routes) {
    const key = `${route.method} ${route.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // ALL is middleware. It is not a runtime route, and routeAccessOf ignores it.
    if (route.method === "ALL") continue;
    if (route.path === AUTH_DISPATCHER_PATH) {
      expect(["GET", "POST"], key).toContain(route.method);
      continue;
    }
    const access = routeAccessOf(route.method, route.path);
    expect(access, key).toMatch(/^(open|credential)$/);
    found.push({ method: route.method, path: route.path, access: access as RouteAccess });
  }
  for (const route of FORWARDED_AUTH_ROUTES) {
    const path = `/v1/auth/${route.sub}`;
    expect(["open", "credential"], `${route.method} ${path}`).toContain(route.access);
    expect(routeAccessOf(route.method, path), `${route.method} ${path}`).toBe(route.access);
    found.push({ method: route.method, path, access: route.access });
  }
  return found;
}

beforeAll(async () => {
  t = await testApp();
  const user = await createUser(t, { username: "r12.guard", password: PASSWORD, roles: ["owner", "driver"] });
  userId = user.id;
  fullHeaders = (await signInAs(t, "r12.guard", PASSWORD)).headers;
  scopedHeaders = (await signInAs(t, "r12.guard", PASSWORD, ["trips:read:self"])).headers;
  const enrol = await t.app.request(
    "/v1/auth/device-sessions",
    json({ deviceName: "guard phone", platform: "ios", pin: "4821" }, fullHeaders),
  );
  expect(enrol.status).toBe(201);
  const device = (await enrol.json()) as { deviceSessionId: string; deviceSecret: string };
  const unlock = await t.app.request(
    "/v1/auth/unlock",
    json({ deviceSessionId: device.deviceSessionId, deviceSecret: device.deviceSecret, pin: "4821" }, {}),
  );
  expect(unlock.status).toBe(200);
  deviceHeaders = { authorization: `Bearer ${((await unlock.json()) as { token: string }).token}` };
  const key = await t.app.request(`/v1/users/${userId}/api-keys`, json({ name: "guard-key" }, fullHeaders));
  expect(key.status).toBe(201);
  apiKey = ((await key.json()) as { key: string }).key;
});

afterAll(async () => {
  await t.stop();
});

describe("every credential route goes through the central guard", () => {
  it("classifies every real route and the forwarded allowlist", () => {
    expect(() => assertRoutesClassified(t.app.routes, FORWARDED_AUTH_ROUTES)).not.toThrow();
    const found = discoveredRoutes();
    const credential = found.filter((route) => route.access === "credential");
    expect(credential.length).toBeGreaterThan(0);
    expect(found.some((route) => route.access === "open")).toBe(true);
  });

  it("answers 404 for an unknown auth path and 403 for a method that path does not list", async () => {
    const unknown = await t.app.request("/v1/auth/passkey/brand-new-mint", {
      method: "POST",
      headers: fullHeaders,
    });
    expect(unknown.status).toBe(404);
    const missing = await t.app.request("/v1/auth/not-a-credential", {
      method: "POST",
      headers: fullHeaders,
    });
    expect(missing.status).toBe(404);
    const unlisted = await t.app.request("/v1/auth/get-session", {
      method: "POST",
      headers: fullHeaders,
    });
    expect(unlisted.status).toBe(403);
    expect(await unlisted.json()).toMatchObject({
      type: "https://olliefms.org/problems/forbidden",
      detail: UNLISTED_AUTH_METHOD,
    });
  });

  it("refuses a device session, a scoped session, and an api key on every credential route", async () => {
    const devices = async () =>
      (
        await t.db
          .select({ id: deviceSessions.id })
          .from(deviceSessions)
          .where(eq(deviceSessions.userId, userId))
      ).length;
    const keys = async () =>
      (await t.db.select({ id: apikeyTable.id }).from(apikeyTable).where(eq(apikeyTable.referenceId, userId)))
        .length;
    const passkeys = async () =>
      (await t.db.select({ id: passkeyTable.id }).from(passkeyTable).where(eq(passkeyTable.userId, userId)))
        .length;
    const before = { devices: await devices(), keys: await keys(), passkeys: await passkeys() };
    const callers = [deviceHeaders, scopedHeaders, { authorization: `Bearer ${apiKey}` }];
    const credential = discoveredRoutes().filter((route) => route.access === "credential");
    expect(credential.length).toBeGreaterThan(0);
    for (const route of credential) {
      for (const headers of callers) {
        const path = concrete(route.path);
        const res = await t.app.request(path, {
          method: route.method,
          headers: route.method === "GET" ? headers : { ...headers, "content-type": "application/json" },
          ...(route.method === "POST"
            ? { body: JSON.stringify({ name: "nope", deviceName: "nope", platform: "ios", pin: "4821" }) }
            : {}),
        });
        expect(res.status, `${route.method} ${path}`).toBe(403);
        expect(await res.json()).toMatchObject({
          type: "https://olliefms.org/problems/forbidden",
          status: 403,
          detail: GUARD_DETAIL,
        });
      }
    }
    expect(await devices()).toBe(before.devices);
    expect(await keys()).toBe(before.keys);
    expect(await passkeys()).toBe(before.passkeys);
    const list = await t.app.request(`/v1/users/${userId}/credentials`, { headers: deviceHeaders });
    expect(list.status).toBe(200);
  });

  it("sends HEAD through the same class as GET and does not forward an unlisted method", async () => {
    // Hono answers HEAD with the GET route's status and an empty body.
    const credentialGets = discoveredRoutes().filter(
      (route) => route.access === "credential" && route.method === "GET",
    );
    expect(credentialGets.length).toBeGreaterThan(0);
    for (const route of credentialGets) {
      const path = concrete(route.path);
      const denied = await t.app.request(path, { method: "HEAD", headers: deviceHeaders });
      expect(denied.status, `HEAD ${path}`).toBe(403);
      if (route.path.startsWith("/v1/auth/")) {
        const unlisted = await t.app.request(path, { method: "HEAD", headers: fullHeaders });
        expect(unlisted.status, `HEAD ${path} full`).toBe(403);
      }
    }
    const list = await t.app.request("/v1/auth/passkey/list-user-passkeys", {
      method: "HEAD",
      headers: fullHeaders,
    });
    expect(list.status).toBe(403);
    const me = await t.app.request("/v1/me", { method: "HEAD", headers: deviceHeaders });
    expect(me.status).toBe(200);
  });

  it("requires a sign-in before an unknown /v1 path and then returns the not-found problem", async () => {
    const anon = await t.app.request("/v1/no-such-route");
    expect(anon.status).toBe(401);
    expect(anon.headers.get("content-type")).toContain("application/problem+json");
    const anonBody = await anon.json();
    expect(anonBody).toMatchObject({ type: "https://olliefms.org/problems/unauthenticated", status: 401 });
    expect(anonBody.detail).not.toBe(GUARD_DETAIL);

    for (const headers of [
      fullHeaders,
      deviceHeaders,
      scopedHeaders,
      { authorization: `Bearer ${apiKey}` },
    ]) {
      const res = await t.app.request("/v1/no-such-route", { headers });
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/problem+json");
      expect(await res.json()).toMatchObject({
        type: "https://olliefms.org/problems/not-found",
        status: 404,
        detail: "No route for GET /v1/no-such-route",
      });
    }
  });

  it("returns a problem for an authenticated caller using a method the route does not declare", async () => {
    for (const headers of [
      fullHeaders,
      deviceHeaders,
      scopedHeaders,
      { authorization: `Bearer ${apiKey}` },
    ]) {
      const res = await t.app.request("/v1/me", { method: "POST", headers });
      expect([404, 405]).toContain(res.status);
      expect(res.headers.get("content-type")).toContain("application/problem+json");
      const body = (await res.json()) as { status: number; type: string; detail?: string };
      expect(body.status).toBe(res.status);
      expect(body.detail).not.toBe(GUARD_DETAIL);
      if (res.status === 404) expect(body.type).toBe("https://olliefms.org/problems/not-found");
    }
    const anon = await t.app.request("/v1/me", { method: "POST" });
    expect(anon.status).toBe(401);
    expect((await anon.json()).detail).not.toBe(GUARD_DETAIL);
  });

  it("declared credential routes still require a full session", async () => {
    const anon = await t.app.request("/v1/auth/device-sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceName: "x", platform: "ios", pin: "4821" }),
    });
    expect(anon.status).toBe(401);
    expect(await anon.json()).toMatchObject({
      type: "https://olliefms.org/problems/unauthenticated",
      detail: GUARD_DETAIL,
    });
    const device = await t.app.request("/v1/auth/device-sessions", {
      method: "POST",
      headers: { ...deviceHeaders, "content-type": "application/json" },
      body: JSON.stringify({ deviceName: "x", platform: "ios", pin: "4821" }),
    });
    expect(device.status).toBe(403);
    expect(await device.json()).toMatchObject({
      type: "https://olliefms.org/problems/forbidden",
      detail: GUARD_DETAIL,
    });
  });

  it("refuses scoped and device sessions on passkey list the same way as other credential routes", async () => {
    for (const headers of [deviceHeaders, scopedHeaders, { authorization: `Bearer ${apiKey}` }]) {
      const res = await t.app.request("/v1/auth/passkey/list-user-passkeys", { headers });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        type: "https://olliefms.org/problems/forbidden",
        status: 403,
        detail: GUARD_DETAIL,
      });
    }
    const full = await t.app.request("/v1/auth/passkey/list-user-passkeys", { headers: fullHeaders });
    expect(full.status).toBe(200);
  });
});
