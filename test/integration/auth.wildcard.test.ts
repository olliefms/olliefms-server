import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

let t: TestApp;
let driverHeaders: Record<string, string>;
let driverId: string;

beforeAll(async () => {
  t = await testApp();
  const u = await createUser(t, {
    username: "dana.driver",
    password: "correct horse battery",
    roles: ["driver"],
  });
  driverId = u.id;
  driverHeaders = (await signInAs(t, "dana.driver", "correct horse battery")).headers;
});
afterAll(async () => {
  await t.stop();
});

describe("/v1/auth/* allowlist", () => {
  it("blocks better-auth's own api-key create endpoint with a 404", async () => {
    const res = await t.app.request("/v1/auth/api-key/create", {
      method: "POST",
      headers: { ...driverHeaders, "content-type": "application/json" },
      body: JSON.stringify({ name: "wildcard", metadata: { scopes: ["*"] } }),
    });
    expect(res.status).toBe(404);
    const list = await (
      await t.app.request(`/v1/users/${driverId}/api-keys`, { headers: driverHeaders })
    ).json();
    expect(list.items).toHaveLength(0);
  });

  it("still rejects public sign-up", async () => {
    const res = await t.app.request("/v1/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "sneaky",
        email: "sneaky2@example.test",
        password: "correct horse battery",
        username: "sneaky2",
      }),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it("allows get-session so the allowlist is not over-tight", async () => {
    const res = await t.app.request("/v1/auth/get-session", { headers: driverHeaders });
    expect(res.status).toBe(200);
  });
});

describe("api-key rate limiting", () => {
  it("allows more than 10 requests in a day with the same key", async () => {
    const created = await t.app.request(`/v1/users/${driverId}/api-keys`, {
      method: "POST",
      headers: { ...driverHeaders, "content-type": "application/json" },
      body: JSON.stringify({ name: "rl-test" }),
    });
    const { key } = await created.json();
    for (let i = 0; i < 15; i++) {
      const res = await t.app.request("/v1/me", { headers: { authorization: `Bearer ${key}` } });
      expect(res.status).toBe(200);
    }
  });
});
