import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { user as userTable } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

let t: TestApp;
let userId: string;
let headers: Record<string, string>;
beforeAll(async () => {
  t = await testApp();
  userId = (
    await createUser(t, { username: "ops.bot", password: "correct horse battery", roles: ["dispatcher"] })
  ).id;
  headers = (await signInAs(t, "ops.bot", "correct horse battery")).headers;
});
afterAll(async () => {
  await t.stop();
});

describe("api keys", () => {
  let key: string;
  let keyId: string;
  it("creates a narrowed key", async () => {
    const res = await t.app.request(`/v1/users/${userId}/api-keys`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ name: "claude", scopes: ["trips:read"] }),
    });
    expect(res.status).toBe(201);
    ({ key, id: keyId } = await res.json());
    expect(key.startsWith("olld_")).toBe(true);
  });
  it("authenticates with the key and carries only the narrowed scopes", async () => {
    const me = await (await t.app.request("/v1/me", { headers: { authorization: `Bearer ${key}` } })).json();
    expect(me).toMatchObject({ id: userId, scopes: ["trips:read"] });
  });
  it("reports scopedDown for a narrowed key", async () => {
    const me = await (await t.app.request("/v1/me", { headers: { authorization: `Bearer ${key}` } })).json();
    expect(me).toMatchObject({ scopedDown: true });
  });
  it("refuses scopes the owner lacks", async () => {
    const res = await t.app.request(`/v1/users/${userId}/api-keys`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ name: "bad", scopes: ["users:write"] }),
    });
    expect(res.status).toBe(403);
  });
  it("refuses a garbage bearer key without 500ing", async () => {
    const res = await t.app.request("/v1/me", { headers: { authorization: "Bearer olld_nonsense" } });
    expect(res.status).toBe(401);
  });
  it("refuses a key belonging to an inactive user", async () => {
    const other = await createUser(t, {
      username: "inactive.bot",
      password: "correct horse battery",
      roles: ["dispatcher"],
    });
    const otherHeaders = (await signInAs(t, "inactive.bot", "correct horse battery")).headers;
    const res = await t.app.request(`/v1/users/${other.id}/api-keys`, {
      method: "POST",
      headers: { ...otherHeaders, "content-type": "application/json" },
      body: JSON.stringify({ name: "claude" }),
    });
    expect(res.status).toBe(201);
    const { key: otherKey } = await res.json();
    await t.db.update(userTable).set({ status: "inactive" }).where(eq(userTable.id, other.id));
    const me = await t.app.request("/v1/me", { headers: { authorization: `Bearer ${otherKey}` } });
    expect(me.status).toBe(401);
  });
  it("revokes", async () => {
    expect(
      (await t.app.request(`/v1/users/${userId}/api-keys/${keyId}`, { method: "DELETE", headers })).status,
    ).toBe(204);
    expect((await t.app.request("/v1/me", { headers: { authorization: `Bearer ${key}` } })).status).toBe(401);
  });
});
