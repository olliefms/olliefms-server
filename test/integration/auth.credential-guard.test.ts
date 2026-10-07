import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FORWARDED_AUTH_ROUTES } from "../../src/app.js";
import { apikey as apikeyTable, deviceSessions, passkey as passkeyTable } from "../../src/db/schema/index.js";
import { CREDENTIAL_ROUTES, credentialDecision } from "../../src/policy/credentials.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

const PASSWORD = "correct horse battery";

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

function fill(path: string): string {
  return path
    .replaceAll(":id", userId)
    .replaceAll(":keyId", "00000000-0000-4000-8000-000000000001")
    .replaceAll(":credId", "00000000-0000-4000-8000-000000000002");
}

// Independent of CREDENTIAL_ROUTES. A mounted route the registry forgot
// still matches here, and the assertion below requires decision "guard".
function mustGuard(method: string, path: string): boolean {
  if (method === "POST" && /^\/v1\/auth\/device-sessions$/.test(path)) return true;
  if (method === "POST" && /^\/v1\/users\/[^/]+\/api-keys$/.test(path)) return true;
  if (method === "DELETE" && /^\/v1\/users\/[^/]+\/api-keys\/[^/]+$/.test(path)) return true;
  if (method === "DELETE" && /^\/v1\/users\/[^/]+\/credentials\/[^/]+$/.test(path)) return true;
  if (method === "GET" && path === "/v1/auth/passkey/generate-register-options") return true;
  if (method === "POST" && path === "/v1/auth/passkey/verify-registration") return true;
  if (method === "POST" && path === "/v1/auth/passkey/update-passkey") return true;
  if (method === "POST" && path === "/v1/auth/passkey/delete-passkey") return true;
  if (
    path.startsWith("/v1/auth/passkey/") &&
    !path.endsWith("/generate-authenticate-options") &&
    !path.endsWith("/verify-authentication") &&
    !path.endsWith("/list-user-passkeys")
  ) {
    return true;
  }
  return false;
}

beforeAll(async () => {
  t = await testApp();
  const user = await createUser(t, { username: "r11.guard", password: PASSWORD, roles: ["owner", "driver"] });
  userId = user.id;
  fullHeaders = (await signInAs(t, "r11.guard", PASSWORD)).headers;
  scopedHeaders = (await signInAs(t, "r11.guard", PASSWORD, ["driver"])).headers;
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
  it("enumerates app routes and the forwarded allowlist", () => {
    const discovered = new Map<string, { method: string; path: string }>();
    for (const route of t.app.routes) {
      if (route.method === "ALL") continue;
      discovered.set(`${route.method} ${route.path}`, { method: route.method, path: route.path });
    }
    for (const route of FORWARDED_AUTH_ROUTES) {
      const path = `/v1/auth/${route.sub}`;
      discovered.set(`${route.method} ${path}`, { method: route.method, path });
    }

    const guarded = [...discovered.values()].filter((route) => mustGuard(route.method, route.path));
    expect(guarded.length).toBeGreaterThanOrEqual(CREDENTIAL_ROUTES.length);
    for (const route of guarded) {
      expect(credentialDecision(route.method, route.path), `${route.method} ${route.path}`).toBe("guard");
    }
    for (const route of CREDENTIAL_ROUTES) {
      expect(discovered.has(`${route.method} ${route.path}`), `${route.method} ${route.path}`).toBe(true);
    }
    for (const route of discovered.values()) {
      if (mustGuard(route.method, route.path)) continue;
      expect(credentialDecision(route.method, route.path), `${route.method} ${route.path}`).not.toBe("guard");
    }
  });

  it("refuses an unregistered passkey mint even for a full session", async () => {
    const res = await t.app.request("/v1/auth/passkey/brand-new-mint", {
      method: "POST",
      headers: fullHeaders,
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      type: "https://olliefms.org/problems/forbidden",
      detail: "Unregistered credential route",
    });
    const missing = await t.app.request("/v1/auth/not-a-credential", {
      method: "POST",
      headers: fullHeaders,
    });
    expect(missing.status).toBe(404);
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
    for (const route of CREDENTIAL_ROUTES) {
      for (const headers of callers) {
        const path = fill(route.path);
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
        });
      }
    }
    expect(await devices()).toBe(before.devices);
    expect(await keys()).toBe(before.keys);
    expect(await passkeys()).toBe(before.passkeys);
    const list = await t.app.request(`/v1/users/${userId}/credentials`, { headers: deviceHeaders });
    expect(list.status).toBe(200);
  });
});
