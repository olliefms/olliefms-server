import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { roleScopes } from "../../src/auth/roles.js";
import { apikey as apikeyTable, user as userTable } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser, onWire, signInAs } from "../helpers/fixtures.js";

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
    expect(me).toMatchObject({ id: userId, scopes: ["olliefms:trips:read"] });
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
  it.each(["*", "trips:*", "loads:settle", "olliefms:trips:read"])(
    "rejects the requested scope %s with 400",
    async (scope) => {
      const res = await t.app.request(`/v1/users/${userId}/api-keys`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ name: "bad", scopes: [scope] }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ type: "https://olliefms.org/problems/validation" });
    },
  );
  // Dropped silently, a misspelled narrowing would mint the widest key.
  it.each([{ scope: ["trips:read"] }, { scope: "trips:read" }, { Scopes: ["trips:read"] }])(
    "rejects the unknown field in %o with 400 and mints no key",
    async (extra) => {
      const keys = () => t.db.select().from(apikeyTable).where(eq(apikeyTable.referenceId, userId));
      const before = (await keys()).length;
      const res = await t.app.request(`/v1/users/${userId}/api-keys`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ name: "typo", ...extra }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ type: "https://olliefms.org/problems/validation" });
      expect((await keys()).length).toBe(before);
    },
  );
  it("stores an unnarrowed request as a concrete list", async () => {
    const res = await t.app.request(`/v1/users/${userId}/api-keys`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ name: "concrete" }),
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string };
    const [row] = await t.db.select().from(apikeyTable).where(eq(apikeyTable.id, created.id));
    const metadata: unknown = JSON.parse(row?.metadata ?? "null");
    expect([...(metadata as { scopes: string[] }).scopes].sort()).toEqual(roleScopes("dispatcher").sort());
  });
  it("grants nothing to a key stored with a wildcard, even an owner's", async () => {
    const owner = await createUser(t, {
      username: "wild.owner",
      password: "correct horse battery",
      roles: ["owner"],
    });
    const ownerHeaders = (await signInAs(t, "wild.owner", "correct horse battery")).headers;
    const res = await t.app.request(`/v1/users/${owner.id}/api-keys`, {
      method: "POST",
      headers: { ...ownerHeaders, "content-type": "application/json" },
      body: JSON.stringify({ name: "old" }),
    });
    const created = (await res.json()) as { id: string; key: string };
    // A key minted before the catalog stored ["*"]. The API no longer can.
    await t.db
      .update(apikeyTable)
      .set({ metadata: JSON.stringify({ scopes: ["*"] }) })
      .where(eq(apikeyTable.id, created.id));
    const asKey = { authorization: `Bearer ${created.key}` };
    const me = await (await t.app.request("/v1/me", { headers: asKey })).json();
    expect(me).toMatchObject({ id: owner.id, scopes: [], scopedDown: true });
    expect((await t.app.request(`/v1/users/${owner.id}/api-keys`, { headers: asKey })).status).toBe(403);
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
    expect([...(me as { scopes: string[] }).scopes].sort()).toEqual(onWire(roleScopes("driver")).sort());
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

describe("api keys: a scoped-down session cannot mint a key", () => {
  it("refuses a session scoped to a subset of the user's scopes", async () => {
    const multiRole = await createUser(t, {
      username: "multi.role",
      password: "correct horse battery",
      roles: ["owner", "driver"],
    });
    const scopedHeaders = (await signInAs(t, "multi.role", "correct horse battery", ["users:write"])).headers;
    const before = (await t.db.select({ id: apikeyTable.id }).from(apikeyTable)).map((row) => row.id).sort();
    const res = await t.app.request(`/v1/users/${multiRole.id}/api-keys`, {
      method: "POST",
      headers: { ...scopedHeaders, "content-type": "application/json" },
      body: JSON.stringify({ name: "ci-agent" }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      type: "https://olliefms.org/problems/forbidden",
      status: 403,
    });
    const after = (await t.db.select({ id: apikeyTable.id }).from(apikeyTable)).map((row) => row.id).sort();
    expect(after).toEqual(before);
  });
});

describe("api key user id and plugin limits", () => {
  it("stores the database user id when the path id is not canonical", async () => {
    const upper = userId.toUpperCase();
    const res = await t.app.request(`/v1/users/${upper}/api-keys`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ name: "canon" }),
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string; key: string };
    const [row] = await t.db.select().from(apikeyTable).where(eq(apikeyTable.id, created.id));
    expect(row?.referenceId).toBe(userId);
    const listed = await t.app.request(`/v1/users/${userId}/api-keys`, { headers });
    const upperListed = await t.app.request(`/v1/users/${upper}/api-keys`, { headers });
    expect(listed.status).toBe(200);
    expect(upperListed.status).toBe(200);
    const items = ((await listed.json()) as { items: Array<{ id: string }> }).items;
    const upperItems = ((await upperListed.json()) as { items: Array<{ id: string }> }).items;
    expect(items.some((item) => item.id === created.id)).toBe(true);
    expect(upperItems.some((item) => item.id === created.id)).toBe(true);
    const del = await t.app.request(`/v1/users/${upper}/api-keys/${created.id}`, {
      method: "DELETE",
      headers,
    });
    expect(del.status).toBe(204);
    expect(
      (await t.app.request("/v1/me", { headers: { authorization: `Bearer ${created.key}` } })).status,
    ).toBe(401);
  });

  it("accepts the plugin's maximum name and expiry and rejects one past either", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const ok = await t.app.request(`/v1/users/${userId}/api-keys`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ name: "n".repeat(32), expiresInDays: 365 }),
      });
      expect(ok.status).toBe(201);
      const longName = await t.app.request(`/v1/users/${userId}/api-keys`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ name: "n".repeat(33) }),
      });
      expect(longName.status).toBe(400);
      expect(await longName.json()).toMatchObject({
        type: "https://olliefms.org/problems/validation",
        status: 400,
        errors: [{ path: "name" }],
      });
      const longExpiry = await t.app.request(`/v1/users/${userId}/api-keys`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ name: "year", expiresInDays: 366 }),
      });
      expect(longExpiry.status).toBe(400);
      expect(await longExpiry.json()).toMatchObject({
        type: "https://olliefms.org/problems/validation",
        status: 400,
        errors: [{ path: "expiresInDays" }],
      });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("a narrowed api key cannot use the self-manage shortcut", () => {
  let ownerId: string;
  let ownerHeaders: Record<string, string>;
  let narrowKey: string;
  let writerKey: string;
  let deviceId: string;

  beforeAll(async () => {
    const owner = await createUser(t, {
      username: "r10.keyowner",
      password: "correct horse battery",
      roles: ["owner"],
    });
    ownerId = owner.id;
    ownerHeaders = (await signInAs(t, "r10.keyowner", "correct horse battery")).headers;
    const enrol = await t.app.request("/v1/auth/device-sessions", {
      method: "POST",
      headers: { ...ownerHeaders, "content-type": "application/json" },
      body: JSON.stringify({ deviceName: "owner phone", platform: "android", pin: "4821" }),
    });
    expect(enrol.status).toBe(201);
    deviceId = ((await enrol.json()) as { deviceSessionId: string }).deviceSessionId;
    const narrow = await t.app.request(`/v1/users/${ownerId}/api-keys`, {
      method: "POST",
      headers: { ...ownerHeaders, "content-type": "application/json" },
      body: JSON.stringify({ name: "trips", scopes: ["trips:read"] }),
    });
    expect(narrow.status).toBe(201);
    narrowKey = ((await narrow.json()) as { key: string }).key;
    const writer = await t.app.request(`/v1/users/${ownerId}/api-keys`, {
      method: "POST",
      headers: { ...ownerHeaders, "content-type": "application/json" },
      body: JSON.stringify({ name: "writer", scopes: ["users:write"] }),
    });
    expect(writer.status).toBe(201);
    writerKey = ((await writer.json()) as { key: string }).key;
  });

  const asKey = (key: string) => ({
    authorization: `Bearer ${key}`,
    "content-type": "application/json",
  });

  it("cannot list, revoke, or mint for its own user", async () => {
    const listKeys = await t.app.request(`/v1/users/${ownerId}/api-keys`, {
      headers: { authorization: `Bearer ${narrowKey}` },
    });
    const listCreds = await t.app.request(`/v1/users/${ownerId}/credentials`, {
      headers: { authorization: `Bearer ${narrowKey}` },
    });
    const mint = await t.app.request(`/v1/users/${ownerId}/api-keys`, {
      method: "POST",
      headers: asKey(narrowKey),
      body: JSON.stringify({ name: "sibling", scopes: ["trips:read"] }),
    });
    const ownerList = await t.app.request(`/v1/users/${ownerId}/api-keys`, { headers: ownerHeaders });
    const items = ((await ownerList.json()) as { items: Array<{ id: string; name: string | null }> }).items;
    const writer = items.find((item) => item.name === "writer");
    const dropById = await t.app.request(`/v1/users/${ownerId}/api-keys/${writer?.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${narrowKey}` },
    });
    const dropDevice = await t.app.request(`/v1/users/${ownerId}/credentials/${deviceId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${narrowKey}` },
    });
    expect(listKeys.status).toBe(403);
    expect(listCreds.status).toBe(403);
    expect(mint.status).toBe(403);
    expect(dropById.status).toBe(403);
    expect(dropDevice.status).toBe(403);
    const stillThere = await t.app.request(`/v1/users/${ownerId}/credentials`, { headers: ownerHeaders });
    const creds = ((await stillThere.json()) as { items: Array<{ id: string }> }).items;
    expect(creds.some((item) => item.id === deviceId)).toBe(true);
    expect(
      (await t.app.request("/v1/me", { headers: { authorization: `Bearer ${writerKey}` } })).status,
    ).toBe(200);
  });

  it("a key that holds users:write still cannot mint a credential or revoke one", async () => {
    const before = (await t.db.select({ id: apikeyTable.id }).from(apikeyTable)).map((row) => row.id).sort();
    const mint = await t.app.request(`/v1/users/${ownerId}/api-keys`, {
      method: "POST",
      headers: asKey(writerKey),
      body: JSON.stringify({ name: "sibling", scopes: ["users:write"] }),
    });
    expect(mint.status).toBe(403);
    const after = (await t.db.select({ id: apikeyTable.id }).from(apikeyTable)).map((row) => row.id).sort();
    expect(after).toEqual(before);
    const dropDevice = await t.app.request(`/v1/users/${ownerId}/credentials/${deviceId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${writerKey}` },
    });
    expect(dropDevice.status).toBe(403);
    const stillThere = await t.app.request(`/v1/users/${ownerId}/credentials`, { headers: ownerHeaders });
    const creds = ((await stillThere.json()) as { items: Array<{ id: string }> }).items;
    expect(creds.some((item) => item.id === deviceId)).toBe(true);
    expect(
      (await t.app.request("/v1/me", { headers: { authorization: `Bearer ${writerKey}` } })).status,
    ).toBe(200);
  });
});
