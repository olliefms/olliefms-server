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
      body: JSON.stringify({ name: "ci-agent", scopes: ["trips:read"] }),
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
      body: JSON.stringify({ name: "ci-agent" }),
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

  it("returns the same prefix on create and on list", async () => {
    const res = await t.app.request(`/v1/users/${userId}/api-keys`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ name: "prefix-match", scopes: ["trips:read"] }),
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string; key: string; prefix: string };
    const list = await t.app.request(`/v1/users/${userId}/api-keys`, { headers });
    expect(list.status).toBe(200);
    const { items } = (await list.json()) as { items: Array<{ id: string; prefix: string | null }> };
    const listed = items.find((item) => item.id === created.id);
    expect(created.prefix).toBe(listed?.prefix);
    expect(created.prefix).toBe(created.key.slice(0, 6));
  });
});

describe("api keys: owner minting a key for another user", () => {
  let ownerHeaders: Record<string, string>;
  let driverId: string;

  beforeAll(async () => {
    await createUser(t, { username: "the.owner", password: "correct horse battery", roles: ["owner"] });
    ownerHeaders = (await signInAs(t, "the.owner", "correct horse battery")).headers;
    driverId = (
      await createUser(t, { username: "the.driver", password: "correct horse battery", roles: ["driver"] })
    ).id;
  });

  it("refuses to mint a key with scopes the target owner does not hold", async () => {
    const res = await t.app.request(`/v1/users/${driverId}/api-keys`, {
      method: "POST",
      headers: { ...ownerHeaders, "content-type": "application/json" },
      body: JSON.stringify({ name: "ci-agent", scopes: ["users:write"] }),
    });
    expect(res.status).toBe(403);
  });

  it("mints an unnarrowed key that carries the driver's own scopes, not the caller's", async () => {
    const res = await t.app.request(`/v1/users/${driverId}/api-keys`, {
      method: "POST",
      headers: { ...ownerHeaders, "content-type": "application/json" },
      body: JSON.stringify({ name: "ci-agent" }),
    });
    expect(res.status).toBe(201);
    const { key: driverKey } = await res.json();
    const me = await (
      await t.app.request("/v1/me", { headers: { authorization: `Bearer ${driverKey}` } })
    ).json();
    expect(me).toMatchObject({ id: driverId, scopedDown: false });
    expect((me as { scopes: string[] }).scopes).not.toContain("*");
    expect((me as { scopes: string[] }).scopes).toContain("trips:read");
  });

  it("owner can list and delete a driver's key; the key then stops working", async () => {
    const create = await t.app.request(`/v1/users/${driverId}/api-keys`, {
      method: "POST",
      headers: { ...ownerHeaders, "content-type": "application/json" },
      body: JSON.stringify({ name: "for-listing" }),
    });
    expect(create.status).toBe(201);
    const { id: listedKeyId, key: listedKey } = await create.json();

    const list = await t.app.request(`/v1/users/${driverId}/api-keys`, { headers: ownerHeaders });
    expect(list.status).toBe(200);
    const { items } = await list.json();
    expect((items as Array<{ id: string }>).some((i) => i.id === listedKeyId)).toBe(true);

    const del = await t.app.request(`/v1/users/${driverId}/api-keys/${listedKeyId}`, {
      method: "DELETE",
      headers: ownerHeaders,
    });
    expect(del.status).toBe(204);

    const me = await t.app.request("/v1/me", { headers: { authorization: `Bearer ${listedKey}` } });
    expect(me.status).toBe(401);
  });
});

describe("api keys: scoped-down session mints a scoped-down key", () => {
  it("a session scoped to a subset of the user's roles mints a key with only that subset's scopes", async () => {
    const multiRole = await createUser(t, {
      username: "multi.role",
      password: "correct horse battery",
      roles: ["owner", "driver"],
    });
    const scopedHeaders = (await signInAs(t, "multi.role", "correct horse battery", ["driver"])).headers;
    const res = await t.app.request(`/v1/users/${multiRole.id}/api-keys`, {
      method: "POST",
      headers: { ...scopedHeaders, "content-type": "application/json" },
      body: JSON.stringify({ name: "ci-agent" }),
    });
    expect(res.status).toBe(201);
    const { key: scopedKey } = await res.json();
    const me = await (
      await t.app.request("/v1/me", { headers: { authorization: `Bearer ${scopedKey}` } })
    ).json();
    expect((me as { scopes: string[] }).scopes).not.toContain("*");
    expect((me as { scopes: string[] }).scopes).toContain("trips:read");
  });
});
