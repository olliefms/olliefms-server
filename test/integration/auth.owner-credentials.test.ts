import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Role } from "../../src/auth/roles.js";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import {
  apikey as apikeyTable,
  deviceSessions,
  passkey as passkeyTable,
  principal as principalTable,
  session as sessionTable,
  user as userTable,
} from "../../src/db/schema/index.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { json, removeAllUsers } from "../helpers/cli.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

// users:write manages users other than the owner. Changing an owner's
// credentials also takes system:admin, unless it is the owner's own session.

const PASSWORD = "correct horse battery";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t?.stop();
});
beforeEach(async () => {
  await removeAllUsers(t);
  await t.db.delete(apikeyTable);
  await t.db.delete(principalTable);
});

let address = 0;
const ip = () => from(`198.51.100.${(address++ % 250) + 1}`);

async function person(username: string, roles: Role[], extraScopes?: Scope[]) {
  const { id } = await createUser(t, {
    username,
    password: PASSWORD,
    roles,
    ...(extraScopes ? { extraScopes } : {}),
  });
  const { headers } = await signInAs(t, username, PASSWORD);
  return { id, headers: headers as Record<string, string> };
}
type Person = Awaited<ReturnType<typeof person>>;

const owner = (username = "ops") => person(username, ["owner"]);
const manager = () => person("fleet", ["fleet_manager"]);
const driver = () => person("bob", ["driver"]);

const mint = (userId: string, by: Person) =>
  t.app.request(`/v1/users/${userId}/api-keys`, json({ name: "k" }, by.headers));
const remove = (path: string, by: Person) => t.app.request(path, { method: "DELETE", headers: by.headers });
const removeKey = (userId: string, keyId: string, by: Person) =>
  remove(`/v1/users/${userId}/api-keys/${keyId}`, by);
const removeCredential = (userId: string, credId: string, by: Person) =>
  remove(`/v1/users/${userId}/credentials/${credId}`, by);

// One of each credential the user routes can delete, made by the user.
async function credentialsOf(user: Person) {
  const minted = await mint(user.id, user);
  expect(minted.status).toBe(201);
  const { id: keyId } = (await minted.json()) as { id: string };
  const enrolled = await t.app.request(
    "/v1/auth/device-sessions",
    json({ deviceName: "phone", platform: "ios", pin: "4821" }, user.headers),
    ip(),
  );
  expect(enrolled.status).toBe(201);
  const device = (await enrolled.json()) as { deviceSessionId: string; deviceSecret: string };
  const unlocked = await t.app.request("/v1/auth/unlock", json({ ...device, pin: "4821" }), ip());
  expect(unlocked.status).toBe(200);
  const [passkey] = await t.db
    .insert(passkeyTable)
    .values({
      userId: user.id,
      publicKey: "key",
      credentialID: randomUUID(),
      counter: 0,
      deviceType: "singleDevice",
      backedUp: false,
    })
    .returning({ id: passkeyTable.id });
  if (!passkey) throw new Error("no passkey");
  return { keyId, deviceId: device.deviceSessionId, passkeyId: passkey.id };
}

async function held(userId: string) {
  const keys = await t.db.select().from(apikeyTable).where(eq(apikeyTable.referenceId, userId));
  const devices = await t.db.select().from(deviceSessions).where(eq(deviceSessions.userId, userId));
  const passkeys = await t.db.select().from(passkeyTable).where(eq(passkeyTable.userId, userId));
  const sessions = await t.db.select().from(sessionTable).where(eq(sessionTable.userId, userId));
  return {
    keys: keys.length,
    liveDevices: devices.filter((d) => d.revokedAt === null).length,
    passkeys: passkeys.length,
    sessions: sessions.length,
  };
}

async function refusedForScope(res: Response, label?: string) {
  expect(res.status, label).toBe(403);
  expect(res.headers.get("www-authenticate"), label).toBe(
    'Bearer error="insufficient_scope", scope="olliefms:system:admin"',
  );
  expect(await res.json()).toMatchObject({
    type: "https://olliefms.org/problems/insufficient_scope",
    requiredScope: "olliefms:system:admin",
  });
}

const setRoles = (userId: string, roles: Role[]) =>
  t.db.update(userTable).set({ roles }).where(eq(userTable.id, userId));

describe("an owner's credentials, for a caller without system:admin", () => {
  it("cannot be added to with a new API key", async () => {
    const ops = await owner();
    const fleet = await manager();
    for (const id of [ops.id, ops.id.toUpperCase()]) await refusedForScope(await mint(id, fleet), id);
    expect((await held(ops.id)).keys).toBe(0);
  });

  it("keep an API key, and the refusal does not say whether one exists", async () => {
    const ops = await owner();
    const fleet = await manager();
    const { keyId } = await credentialsOf(ops);
    for (const [user, key] of [
      [ops.id, keyId],
      [ops.id.toUpperCase(), keyId],
      [ops.id, randomUUID()],
    ] as const) {
      await refusedForScope(await removeKey(user, key, fleet), `${user} ${key}`);
    }
    expect((await held(ops.id)).keys).toBe(1);
  });

  it("keep a device session and a passkey", async () => {
    const ops = await owner();
    const fleet = await manager();
    const { deviceId, passkeyId } = await credentialsOf(ops);
    const before = await held(ops.id);
    for (const id of [deviceId, passkeyId, randomUUID()]) {
      await refusedForScope(await removeCredential(ops.id, id, fleet), id);
    }
    await refusedForScope(await removeCredential(ops.id.toUpperCase(), deviceId, fleet));
    expect(await held(ops.id)).toEqual(before);
    expect(before).toMatchObject({ liveDevices: 1, passkeys: 1 });
  });

  it("are kept for an owner who is not active", async () => {
    const ops = await owner();
    const fleet = await manager();
    const { keyId, deviceId, passkeyId } = await credentialsOf(ops);
    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, ops.id));
    await refusedForScope(await removeKey(ops.id, keyId, fleet));
    await refusedForScope(await removeCredential(ops.id, deviceId, fleet));
    await refusedForScope(await removeCredential(ops.id, passkeyId, fleet));
    expect(await held(ops.id)).toMatchObject({ keys: 1, liveDevices: 1, passkeys: 1 });
  });

  it("can still be read with users:read", async () => {
    const ops = await owner();
    const fleet = await manager();
    await credentialsOf(ops);
    for (const path of [`/v1/users/${ops.id}/api-keys`, `/v1/users/${ops.id}/credentials`]) {
      const res = await t.app.request(path, { headers: fleet.headers });
      expect(res.status, path).toBe(200);
      expect(((await res.json()) as { items: unknown[] }).items.length, path).toBeGreaterThan(0);
    }
  });
});

describe("who may still change credentials", () => {
  const changesEverything = async (target: Person, by: Person) => {
    const { keyId, deviceId, passkeyId } = await credentialsOf(target);
    expect((await mint(target.id, by)).status).toBe(201);
    expect((await removeKey(target.id, keyId, by)).status).toBe(204);
    expect((await removeCredential(target.id, deviceId, by)).status).toBe(204);
    expect((await removeCredential(target.id, passkeyId, by)).status).toBe(204);
    expect(await held(target.id)).toMatchObject({ keys: 1, liveDevices: 0, passkeys: 0 });
  };

  it("an owner, on their own account", async () => {
    const ops = await owner();
    await changesEverything(ops, ops);
  });

  it("another owner", async () => {
    const ops = await owner();
    await changesEverything(ops, await owner("second"));
  });

  // system:admin without the owner role: only a change made in the database gives it.
  it("any holder of system:admin", async () => {
    const ops = await owner();
    await changesEverything(ops, await person("root", ["fleet_manager"], [SCOPE.systemAdmin]));
  });

  it("users:write, on a user who is not an owner", async () => {
    await owner();
    await changesEverything(await driver(), await manager());
  });
});

describe("the target's roles", () => {
  it("are read from the database at each write", async () => {
    await owner();
    const fleet = await manager();
    const bob = await driver();
    const { keyId, deviceId } = await credentialsOf(bob);
    await setRoles(bob.id, ["driver", "owner"]);
    await refusedForScope(await mint(bob.id, fleet));
    await refusedForScope(await removeKey(bob.id, keyId, fleet));
    await refusedForScope(await removeCredential(bob.id, deviceId, fleet));
    await setRoles(bob.id, ["driver"]);
    expect((await mint(bob.id, fleet)).status).toBe(201);
    expect((await removeKey(bob.id, keyId, fleet)).status).toBe(204);
    expect((await removeCredential(bob.id, deviceId, fleet)).status).toBe(204);
  });

  it.each(["api-keys", "device session", "passkey"] as const)(
    "wait for a grant of owner in progress before deleting from %s",
    async (kind) => {
      await owner();
      const fleet = await manager();
      const bob = await driver();
      const { keyId, deviceId, passkeyId } = await credentialsOf(bob);
      const before = await held(bob.id);
      const client = await t.pool.connect();
      try {
        await client.query("begin");
        await client.query(`update "user" set roles = array['owner'] where id = $1`, [bob.id]);
        const running =
          kind === "api-keys"
            ? removeKey(bob.id, keyId, fleet)
            : removeCredential(bob.id, kind === "passkey" ? passkeyId : deviceId, fleet);
        await vi.waitFor(
          async () => {
            const waiting = await client.query("select count(*)::int as n from pg_locks where not granted");
            expect(waiting.rows[0].n).toBe(1);
          },
          { timeout: 10_000, interval: 50 },
        );
        await client.query("commit");
        await refusedForScope(await running);
      } finally {
        await client.query("rollback");
        client.release();
      }
      expect(await held(bob.id)).toEqual(before);
    },
  );
});
