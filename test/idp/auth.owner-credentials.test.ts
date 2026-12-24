import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import {
  passkey as passkeyTable,
  principal as principalTable,
  session as sessionTable,
  user as userTable,
} from "../../src/db/schema/index.js";
import type { Role } from "../../src/idp/roles.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { removeAllUsers } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// users:write manages users other than the owner. Changing an owner's
// credentials also takes system:admin, for every caller, the owner included.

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
  await t.db.delete(principalTable);
});

async function person(username: string, roles: Role[], extraScopes?: Scope[]) {
  const { id } = await createUser(t, {
    username,
    password: PASSWORD,
    roles,
    ...(extraScopes ? { extraScopes } : {}),
  });
  const { headers } = await accessTokenFor(t, username);
  return { id, headers: headers as Record<string, string> };
}
type Person = Awaited<ReturnType<typeof person>>;

const owner = (username = "ops") => person(username, ["owner"]);
const manager = () => person("fleet", ["fleet_manager"]);
const driver = () => person("bob", ["driver"]);

const remove = (path: string, by: Person) => t.app.request(path, { method: "DELETE", headers: by.headers });
const removeCredential = (userId: string, credId: string, by: Person) =>
  remove(`/v1/users/${userId}/credentials/${credId}`, by);

// Two credentials the user routes can delete: passkeys are the only kind. A
// truck device is not a user's credential.
async function credentialsOf(user: Person) {
  const ids: string[] = [];
  for (let i = 0; i < 2; i++) {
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
    ids.push(passkey.id);
  }
  const [passkeyId, otherId] = ids as [string, string];
  return { passkeyId, otherId };
}

async function held(userId: string) {
  const passkeys = await t.db.select().from(passkeyTable).where(eq(passkeyTable.userId, userId));
  const sessions = await t.db.select().from(sessionTable).where(eq(sessionTable.userId, userId));
  return { passkeys: passkeys.length, sessions: sessions.length };
}

async function refusedForScope(res: Response, label?: string) {
  expect(res.status, label).toBe(403);
  expect(res.headers.get("www-authenticate"), label).toBe(
    'Bearer error="insufficient_scope", scope="olliefms:system:admin", ' +
      'resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource"',
  );
  expect(await res.json()).toMatchObject({
    type: "https://olliefms.org/problems/insufficient_scope",
    requiredScope: "olliefms:system:admin",
  });
}

const setRoles = (userId: string, roles: Role[]) =>
  t.db.update(userTable).set({ roles }).where(eq(userTable.id, userId));

describe("an owner's credentials, for a caller without system:admin", () => {
  it("keep their passkeys", async () => {
    const ops = await owner();
    const fleet = await manager();
    const { otherId, passkeyId } = await credentialsOf(ops);
    const before = await held(ops.id);
    for (const id of [otherId, passkeyId, randomUUID()]) {
      await refusedForScope(await removeCredential(ops.id, id, fleet), id);
    }
    await refusedForScope(await removeCredential(ops.id.toUpperCase(), otherId, fleet));
    expect(await held(ops.id)).toEqual(before);
    expect(before).toMatchObject({ passkeys: 2 });
  });

  it("are kept for an owner who is not active", async () => {
    const ops = await owner();
    const fleet = await manager();
    const { otherId, passkeyId } = await credentialsOf(ops);
    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, ops.id));
    await refusedForScope(await removeCredential(ops.id, otherId, fleet));
    await refusedForScope(await removeCredential(ops.id, passkeyId, fleet));
    expect(await held(ops.id)).toMatchObject({ passkeys: 2 });
  });

  it("can still be read with users:read", async () => {
    const ops = await owner();
    const fleet = await manager();
    await credentialsOf(ops);
    const res = await t.app.request(`/v1/users/${ops.id}/credentials`, { headers: fleet.headers });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { items: unknown[] }).items.length).toBeGreaterThan(0);
  });
});

describe("who may still change credentials", () => {
  const changesEverything = async (target: Person, by: Person) => {
    const { otherId, passkeyId } = await credentialsOf(target);
    expect((await removeCredential(target.id, otherId, by)).status).toBe(204);
    expect((await removeCredential(target.id, passkeyId, by)).status).toBe(204);
    expect(await held(target.id)).toMatchObject({ passkeys: 0 });
  };

  it("an owner, on their own account", async () => {
    const ops = await owner();
    await changesEverything(ops, ops);
  });

  it("another owner", async () => {
    const ops = await owner();
    await changesEverything(ops, await owner("second"));
  });

  // All an owner holds, without the owner role: only a change made in the database gives it.
  it("any holder of all that an owner holds", async () => {
    const ops = await owner();
    await changesEverything(
      ops,
      await person("root", ["fleet_manager"], [SCOPE.systemAdmin, SCOPE.companyExport, SCOPE.companyImport]),
    );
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
    const { passkeyId } = await credentialsOf(bob);
    await setRoles(bob.id, ["driver", "owner"]);
    await refusedForScope(await removeCredential(bob.id, passkeyId, fleet));
    await setRoles(bob.id, ["driver"]);
    expect((await removeCredential(bob.id, passkeyId, fleet)).status).toBe(204);
  });

  it.each(["passkey"] as const)("wait for a grant of owner in progress before deleting from %s", async () => {
    await owner();
    const fleet = await manager();
    const bob = await driver();
    const { passkeyId } = await credentialsOf(bob);
    const before = await held(bob.id);
    const client = await t.pool.connect();
    try {
      await client.query("begin");
      await client.query(`update "user" set roles = array['owner'] where id = $1`, [bob.id]);
      const running = removeCredential(bob.id, passkeyId, fleet);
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
  });
});
