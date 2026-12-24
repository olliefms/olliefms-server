import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { device as deviceTable } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, enrolRequest, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Every device here holds management scopes no choice can give one: routes
// about devices and people refuse it for what it is, whatever it holds.
vi.mock("../../src/core/auth/deviceScopes.js", async (original) => {
  const real = await original<typeof import("../../src/core/auth/deviceScopes.js")>();
  const extra = ["devices:read", "devices:write", "users:read", "users:write", "assets:write"] as const;
  return {
    ...real,
    scopesOfTablet: (...given: Parameters<typeof real.scopesOfTablet>) => [
      ...real.scopesOfTablet(...given),
      ...extra,
    ],
  };
});

type H = Record<string, string>;
let t: TestApp;
let ownerId: string;
let deviceId: string;
let truckId: string;
let headers: H;

beforeAll(async () => {
  t = await testApp();
  ownerId = (await createUser(t, { username: "ops", password: "correct horse battery", roles: ["owner"] }))
    .id;
  const { device, secret } = await enrol(t, (await accessTokenFor(t, "ops")).headers);
  deviceId = device.id;
  truckId = device.truckId;
  headers = (await unlock(t.app, device.id, secret)).headers;
});
afterAll(async () => {
  await t?.stop();
});

const refused = async (method: string, path: string, body?: unknown) => {
  const res = await t.app.request(path, {
    method,
    headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  expect({ path, status: res.status, type: ((await res.json()) as { type: string }).type }).toEqual({
    path,
    status: 403,
    type: "https://olliefms.org/problems/forbidden",
  });
};

it("holds the scopes this file gives it", async () => {
  const me = (await (await t.app.request("/v1/me", { headers })).json()) as { scopes: string[] };
  expect(me.scopes).toContain(`olliefms:${SCOPE.devicesWrite}`);
});

it("can never pair, enrol, rotate, revoke or choose what tablets do", async () => {
  const before = (await t.db.select().from(deviceTable)).length;
  expect((await enrolRequest(t, headers)).status).toBe(403);
  await refused("POST", "/v1/devices/pairing-codes", { deviceId });
  await refused("DELETE", `/v1/devices/pairing-codes/${deviceId}`);
  await refused("POST", `/v1/devices/${deviceId}/rotate-secret`);
  await refused("POST", `/v1/devices/${deviceId}/revoke`);
  await refused("PATCH", "/v1/settings/truck-tablets", { photos: true });
  await refused("PATCH", `/v1/trucks/${truckId}/tablet-settings`, { photos: true });
  expect((await t.db.select().from(deviceTable)).length).toBe(before);
});

it("is refused where only people belong", async () => {
  await refused("GET", `/v1/users/${ownerId}/credentials`);
  await refused("GET", `/v1/idp/users/${ownerId}`);
  await refused("GET", "/v1/principals");
  await refused("POST", `/v1/principals/${ownerId}/disable`);
  expect((await t.app.request("/v1/auth/get-session", { headers })).status).toBe(404);
});
