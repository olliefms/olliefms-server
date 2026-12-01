import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { builtinUserCommands } from "../../src/cli/commands/builtin.js";
import {
  account,
  apikey as apikeyTable,
  deviceSessions,
  events,
  passkey as passkeyTable,
  session as sessionTable,
  user as userTable,
} from "../../src/db/schema/index.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { auditDuring, cli, json, removeAllUsers, SECRETS } from "../helpers/cli.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

let t: TestApp;
let ownerId: string;
let bobId: string;

beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});
beforeEach(async () => {
  await removeAllUsers(t);
  await t.db.delete(apikeyTable);
  ownerId = (await createUser(t, { username: "ops", password: SECRETS.first, roles: ["owner"] })).id;
  bobId = (await createUser(t, { username: "bob", password: SECRETS.first, roles: ["dispatcher"] })).id;
});

const find = async (id: string) => (await t.db.select().from(userTable).where(eq(userTable.id, id)))[0];
const me = (token: string) => t.app.request("/v1/me", { headers: { authorization: `Bearer ${token}` } });
const myScopes = async (token: string) => ((await (await me(token)).json()) as { scopes: string[] }).scopes;
const signIn = (username: string, password: string) =>
  t.app.request("/v1/auth/sign-in", json({ username, password }), from("127.0.0.1"));

const sessionsOf = (userId: string) =>
  t.db.select().from(sessionTable).where(eq(sessionTable.userId, userId));
const devicesOf = (userId: string) =>
  t.db.select().from(deviceSessions).where(eq(deviceSessions.userId, userId));
const passkeysOf = (userId: string) =>
  t.db.select().from(passkeyTable).where(eq(passkeyTable.userId, userId));

async function addPasskey(userId: string, name: string, mintedByDeviceSessionId: string | null = null) {
  const [row] = await t.db
    .insert(passkeyTable)
    .values({
      userId,
      name,
      publicKey: `public-${name}`,
      credentialID: `credential-${name}`,
      counter: 0,
      deviceType: "singleDevice",
      backedUp: false,
      createdAt: new Date(),
      mintedByDeviceSessionId,
    })
    .returning({ id: passkeyTable.id });
  if (!row) throw new Error("passkey was not stored");
  return row.id;
}

// A signed-in user with a session, an unlocked device, an API key, one passkey
// of their own and one that the device minted.
async function credentials(userId: string, username: string) {
  const full = await signInAs(t, username, SECRETS.first);
  const enrolled = await t.app.request(
    "/v1/auth/device-sessions",
    json({ deviceName: "phone", platform: "ios", pin: "4821" }, full.headers),
  );
  expect(enrolled.status).toBe(201);
  const device = (await enrolled.json()) as { deviceSessionId: string; deviceSecret: string };
  const unlocked = await t.app.request(
    "/v1/auth/unlock",
    json({ ...device, pin: "4821" }),
    from("127.0.0.1"),
  );
  expect(unlocked.status).toBe(200);
  const deviceToken = ((await unlocked.json()) as { token: string }).token;
  const key = await t.app.request(`/v1/users/${userId}/api-keys`, json({ name: "kept" }, full.headers));
  expect(key.status).toBe(201);
  const apiKey = ((await key.json()) as { key: string }).key;
  const ownPasskey = await addPasskey(userId, "laptop");
  const devicePasskey = await addPasskey(userId, "from-phone", device.deviceSessionId);
  return { token: full.token, deviceToken, device, apiKey, ownPasskey, devicePasskey };
}

type Held = Awaited<ReturnType<typeof credentials>>;

async function expectRevoked(userId: string, held: Held) {
  expect((await me(held.token)).status).toBe(401);
  expect((await me(held.deviceToken)).status).toBe(401);
  expect(await sessionsOf(userId)).toEqual([]);
  expect((await devicesOf(userId)).every((d) => d.revokedAt !== null)).toBe(true);
  const unlock = await t.app.request(
    "/v1/auth/unlock",
    json({ ...held.device, pin: "4821" }),
    from("127.0.0.1"),
  );
  expect(unlock.status).toBe(401);
}

describe("user disable", () => {
  it("cuts the user off at once, keeps API keys, reports it and audits it", async () => {
    const held = await credentials(bobId, "bob");
    const other = await signInAs(t, "ops", SECRETS.first);
    const { result, rows } = await auditDuring(t, () =>
      cli(t, ["user", "disable", "bob", "--reason", "left; mail bob@example.com", "--json"]),
    );
    expect(result.code).toBe(0);
    const report = {
      revoked: { sessions: 2, deviceSessions: 1, passkeys: 1, apiKeys: 0 },
      apiKeysRemaining: 1,
    };
    expect(result.json()).toMatchObject({ ok: true, user: { id: bobId, status: "disabled" }, ...report });
    expect((await find(bobId))?.status).toBe("disabled");
    await expectRevoked(bobId, held);
    expect((await me(held.apiKey)).status).toBe(401);
    expect((await signIn("bob", SECRETS.first)).status).toBe(401);
    expect((await passkeysOf(bobId)).map((p) => p.id)).toEqual([held.ownPasskey]);
    expect((await me(other.token)).status).toBe(200);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      command: "user disable",
      target: bobId,
      result: "ok",
      detail: { username: "bob", userId: bobId, reason: "left; mail [address]", ...report },
    });
  });

  it("says in plain output what was removed and how many API keys remain", async () => {
    await credentials(bobId, "bob");
    const res = await cli(t, ["user", "disable", bobId]);
    expect(res.code).toBe(0);
    expect(res.stdout).toMatch(/passkeys removed.*1/i);
    expect(res.stdout).toMatch(/API keys.*remain.*1/i);
  });

  it("refuses the last active owner and changes nothing", async () => {
    const held = await credentials(ownerId, "ops");
    const { result, rows } = await auditDuring(t, () => cli(t, ["user", "disable", "ops", "--json"]));
    expect(result.code).toBe(4);
    expect(result.json().error).toMatchObject({ reason: "last-owner" });
    expect(rows).toMatchObject([
      { command: "user disable", target: ownerId, result: "refused", detail: { refusal: "last-owner" } },
    ]);
    expect((await find(ownerId))?.status).toBe("active");
    expect((await me(held.token)).status).toBe(200);
    expect(await passkeysOf(ownerId)).toHaveLength(2);
  });

  it("does not count a disabled owner as cover", async () => {
    const second = await createUser(t, { username: "second", password: SECRETS.first, roles: ["owner"] });
    expect((await cli(t, ["user", "disable", "second"])).code).toBe(0);
    expect((await cli(t, ["user", "disable", "ops"])).code).toBe(4);
    // Already inactive: disabling again removes nobody.
    expect((await cli(t, ["user", "disable", second.id])).code).toBe(0);
    expect((await cli(t, ["user", "enable", "second"])).code).toBe(0);
    expect((await cli(t, ["user", "disable", "ops"])).code).toBe(0);
  });

  it("still disables others when no owner is active", async () => {
    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, ownerId));
    expect((await cli(t, ["user", "disable", "bob"])).code).toBe(0);
  });

  it("redacts and bounds the reason", async () => {
    const { rows } = await auditDuring(t, () =>
      cli(t, ["user", "disable", "bob", "--reason", `x\u001b[2J ${"z".repeat(600)}`]),
    );
    const reason = String(rows[0]?.detail.reason);
    expect(reason).toMatch(/^x\[2J z+$/);
    expect(reason).toHaveLength(500);
    expect(reason).not.toContain("\u001b");
  });
});

describe("user enable", () => {
  it("sets the user active and restores nothing that disable removed", async () => {
    const held = await credentials(bobId, "bob");
    await cli(t, ["user", "disable", "bob"]);
    const { result, rows } = await auditDuring(t, () => cli(t, ["user", "enable", "bob", "--json"]));
    expect(result.code).toBe(0);
    expect(result.json()).toMatchObject({ user: { status: "active" }, apiKeysRemaining: 1 });
    expect(rows).toMatchObject([
      {
        command: "user enable",
        target: bobId,
        result: "ok",
        detail: { username: "bob", previousStatus: "disabled" },
      },
    ]);
    await expectRevoked(bobId, held);
    expect((await signIn("bob", SECRETS.first)).status).toBe(200);
    expect((await me(held.apiKey)).status).toBe(200);
  });

  // A request in flight during `user disable` can commit a credential after it.
  it("removes a session and a device session a disabled user holds, and reports them", async () => {
    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, bobId));
    const [device] = await t.db
      .insert(deviceSessions)
      .values({ userId: bobId, deviceName: "late", platform: "ios", secretHash: "00" })
      .returning({ id: deviceSessions.id });
    await t.db.insert(sessionTable).values({
      userId: bobId,
      token: "committed-late",
      expiresAt: new Date(Date.now() + 86_400_000),
      updatedAt: new Date(),
    });
    // The device's own credentials go with it. A key no device made stays.
    await addPasskey(bobId, "late-passkey", device?.id);
    for (const mintedByDeviceSessionId of [device?.id, null]) {
      await t.db.insert(apikeyTable).values({
        referenceId: bobId,
        key: `digest-${mintedByDeviceSessionId}`,
        createdAt: new Date(),
        updatedAt: new Date(),
        mintedByDeviceSessionId,
      });
    }
    const { result, rows } = await auditDuring(t, () => cli(t, ["user", "enable", "bob", "--json"]));
    expect(result.code).toBe(0);
    const report = {
      revoked: { sessions: 1, deviceSessions: 1, passkeys: 1, apiKeys: 1 },
      apiKeysRemaining: 1,
    };
    expect(result.json()).toMatchObject({ ok: true, user: { id: bobId, status: "active" }, ...report });
    expect(await sessionsOf(bobId)).toEqual([]);
    expect(await devicesOf(bobId)).toMatchObject([{ revokedAt: expect.any(Date) }]);
    expect(await passkeysOf(bobId)).toEqual([]);
    expect((await me("committed-late")).status).toBe(401);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      command: "user enable",
      target: bobId,
      result: "ok",
      detail: { username: "bob", userId: bobId, previousStatus: "disabled", ...report },
    });
  });

  it("removes nothing from a user who is already active", async () => {
    const held = await credentials(bobId, "bob");
    const before = await sessionsOf(bobId);
    const res = await cli(t, ["user", "enable", "bob", "--json"]);
    expect(res.code).toBe(0);
    expect(res.json()).toMatchObject({
      revoked: { sessions: 0, deviceSessions: 0, passkeys: 0, apiKeys: 0 },
    });
    expect(await sessionsOf(bobId)).toHaveLength(before.length);
    expect((await me(held.apiKey)).status).toBe(200);
  });

  it("says in plain output what it removed and that the API keys work again", async () => {
    await credentials(bobId, "bob");
    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, bobId));
    const res = await cli(t, ["user", "enable", "bob"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toMatch(/sessions removed: 2/);
    expect(res.stdout).toMatch(/device sessions revoked: 1/);
    expect(res.stdout).toMatch(/API keys remaining: 1 \(still usable\)/);
  });

  it("re-enables the only owner (break-glass)", async () => {
    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, ownerId));
    expect((await cli(t, ["user", "enable", "ops"])).code).toBe(0);
    expect((await find(ownerId))?.status).toBe("active");
  });
});

describe("user role", () => {
  it("sets, adds and removes, taking effect on the next request", async () => {
    const { headers, token } = await signInAs(t, "bob", SECRETS.first);
    expect(headers).toBeDefined();
    const step = async (verb: string, roles: string[], after: string[]) => {
      const before = (await find(bobId))?.roles;
      const { result, rows } = await auditDuring(t, () =>
        cli(t, ["user", "role", verb, "bob", ...roles, "--json"]),
      );
      expect(result.code).toBe(0);
      expect(result.json().user.roles).toEqual(after);
      expect((await find(bobId))?.roles).toEqual(after);
      expect(rows).toMatchObject([
        { command: `user role ${verb}`, target: bobId, result: "ok", detail: { roles, before, after } },
      ]);
    };
    await step("add", ["driver", "fleet_manager"], ["dispatcher", "driver", "fleet_manager"]);
    expect(await myScopes(token)).toContain("olliefms:users:write");
    await step("remove", ["fleet_manager", "owner"], ["dispatcher", "driver"]);
    expect(await myScopes(token)).not.toContain("olliefms:users:write");
    await step("set", ["driver"], ["driver"]);
    expect(await myScopes(token)).not.toContain("olliefms:loads:write");
  });

  it("grants the owner role (break-glass)", async () => {
    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, ownerId));
    expect((await cli(t, ["user", "role", "add", "bob", "owner"])).code).toBe(0);
    expect((await find(bobId))?.roles).toContain("owner");
  });

  it.each([[["set", "ops", "driver"]], [["remove", "ops", "owner"]]])(
    "refuses to %j the last active owner",
    async ([verb, ref, role]) => {
      const { result, rows } = await auditDuring(t, () =>
        cli(t, ["user", "role", verb as string, ref as string, role as string, "--json"]),
      );
      expect(result.code).toBe(4);
      expect(result.json().error).toMatchObject({ reason: "last-owner" });
      expect(rows).toMatchObject([{ result: "refused", detail: { refusal: "last-owner" } }]);
      expect((await find(ownerId))?.roles).toEqual(["owner"]);
    },
  );

  it("allows changes that keep the owner role, and demotion once another owner is active", async () => {
    expect((await cli(t, ["user", "role", "set", "ops", "owner", "driver"])).code).toBe(0);
    expect((await cli(t, ["user", "role", "remove", "ops", "driver"])).code).toBe(0);
    expect((await cli(t, ["user", "role", "add", "bob", "owner"])).code).toBe(0);
    expect((await cli(t, ["user", "role", "remove", "ops", "owner"])).code).toBe(0);
    expect((await find(ownerId))?.roles).toEqual([]);
    expect((await cli(t, ["user", "role", "set", "bob", "driver"])).code).toBe(4);
  });

  it("allows demoting a disabled owner while another is active", async () => {
    await createUser(t, { username: "second", password: SECRETS.first, roles: ["owner"] });
    await cli(t, ["user", "disable", "second"]);
    expect((await cli(t, ["user", "role", "set", "second", "driver"])).code).toBe(0);
  });
});

describe("user scope", () => {
  const scope = (verb: string, ...rest: string[]) =>
    cli(t, ["user", "scope", verb, "bob", ...rest, "--json"]);

  it("grants and revokes extra scopes", async () => {
    const { token } = await signInAs(t, "bob", SECRETS.first);
    const granted = await auditDuring(t, () => scope("grant", "olliefms:pay:read", "webhooks:read"));
    expect(granted.result.code).toBe(0);
    expect(granted.result.json().extraScopes).toEqual(["pay:read", "webhooks:read"]);
    expect(granted.rows).toMatchObject([
      {
        command: "user scope grant",
        target: bobId,
        result: "ok",
        detail: { scopes: ["pay:read", "webhooks:read"], before: [], after: ["pay:read", "webhooks:read"] },
      },
    ]);
    expect(await myScopes(token)).toContain("olliefms:pay:read");
    expect((await scope("grant", "pay:read")).json().extraScopes).toEqual(["pay:read", "webhooks:read"]);

    const revoked = await auditDuring(t, () => scope("revoke", "olliefms:pay:read"));
    expect(revoked.result.code).toBe(0);
    expect(revoked.result.json()).toMatchObject({ extraScopes: ["webhooks:read"], removed: ["pay:read"] });
    expect(revoked.rows).toMatchObject([
      { command: "user scope revoke", result: "ok", detail: { after: ["webhooks:read"] } },
    ]);
    expect(await myScopes(token)).not.toContain("olliefms:pay:read");
  });

  it.each([
    ["system:admin", "owner-only-scope"],
    ["hos:write", "unavailable-scope"],
    ["loads:read:self", "unavailable-scope"],
    ["positions:write", "unavailable-scope"],
    ["users:write", "privileged-scope"],
  ])("refuses to grant %s, and grants nothing else with it", async (name, reason) => {
    const { result, rows } = await auditDuring(t, () => scope("grant", "pay:read", name));
    expect(result.code).toBe(4);
    expect(result.json().error).toMatchObject({ reason });
    expect(rows).toMatchObject([
      { command: "user scope grant", result: "refused", detail: { refusal: reason } },
    ]);
    expect((await find(bobId))?.extraScopes).toEqual([]);
  });

  it("grants users:write only with --allow-privileged", async () => {
    expect((await scope("grant", "users:write", "--allow-privileged")).code).toBe(0);
    expect((await scope("grant", "system:admin", "--allow-privileged")).code).toBe(4);
    expect((await find(bobId))?.extraScopes).toEqual(["users:write"]);
  });

  it("revokes any stored value, including ones that could not be granted", async () => {
    const stored = ["*", "system:admin", "hos:read", "olliefms:legacy", "Old Value", "pay:read"];
    await t.db.update(userTable).set({ extraScopes: stored }).where(eq(userTable.id, bobId));
    const res = await scope("revoke", "*", "system:admin", "hos:read", "olliefms:legacy", "Old Value");
    expect(res.code).toBe(0);
    expect((await find(bobId))?.extraScopes).toEqual(["pay:read"]);
  });

  it("says when a catalog scope was not stored, and exits 3 for a value that is neither", async () => {
    const absent = await scope("revoke", "loads:read");
    expect(absent.code).toBe(0);
    expect(absent.json()).toMatchObject({ removed: [], notStored: ["loads:read"] });
    await t.db
      .update(userTable)
      .set({ extraScopes: ["pay:read"] })
      .where(eq(userTable.id, bobId));
    const typo = await auditDuring(t, () => scope("revoke", "pay:read", "pay:reed"));
    expect(typo.result.code).toBe(3);
    expect(typo.rows).toMatchObject([{ result: "refused", detail: { refusal: "scope-not-found" } }]);
    expect((await find(bobId))?.extraScopes).toEqual(["pay:read"]);
  });

  it("lists role-derived and extra scopes", async () => {
    await t.db
      .update(userTable)
      .set({ extraScopes: ["webhooks:read", "*"] })
      .where(eq(userTable.id, bobId));
    const { result, rows } = await auditDuring(t, () => scope("list"));
    expect(result.code).toBe(0);
    const body = result.json();
    expect(body.roles).toEqual(["dispatcher"]);
    expect(body.roleScopes).toContain("loads:write");
    expect(body.roleScopes).not.toContain("webhooks:read");
    expect(body.extraScopes).toEqual(["webhooks:read", "*"]);
    expect(body.effectiveScopes).toContain("webhooks:read");
    expect(body.effectiveScopes).not.toContain("*");
    expect(rows).toEqual([]);
    const human = await cli(t, ["user", "scope", "list", "bob"]);
    expect(human.stdout).toContain("webhooks:read");
    expect(human.stdout).toContain("loads:write");
  });
});

describe("user password set", () => {
  const set = (ref: string, ...rest: string[]) =>
    cli(t, ["user", "password", "set", ref, "--password-file", "-", ...rest], {
      stdin: `${SECRETS.second}\n`,
    });

  it("replaces the password and revokes sessions and devices", async () => {
    const held = await credentials(bobId, "bob");
    const { result, rows } = await auditDuring(t, () => set("bob", "--json"));
    expect(result.code).toBe(0);
    expect(result.json()).toMatchObject({
      revoked: { sessions: 2, deviceSessions: 1, passkeys: 1, apiKeys: 0 },
      apiKeysRemaining: 1,
    });
    expect(rows).toMatchObject([{ command: "user password set", target: bobId, result: "ok" }]);
    await expectRevoked(bobId, held);
    expect((await signIn("bob", SECRETS.second)).status).toBe(200);
    expect((await signIn("bob", SECRETS.first)).status).toBe(401);
    expect((await me(held.apiKey)).status).toBe(200);
    expect(await t.db.select().from(account).where(eq(account.userId, bobId))).toHaveLength(1);
  });

  it("gives a password to a user who had none", async () => {
    await t.db.delete(account).where(eq(account.userId, bobId));
    expect((await set("bob")).code).toBe(0);
    expect((await signIn("bob", SECRETS.second)).status).toBe(200);
  });

  it("replaces a credential row whose account id differs from the user id", async () => {
    await t.db.update(account).set({ accountId: "legacy" }).where(eq(account.userId, bobId));
    expect((await set("bob")).code).toBe(0);
    expect((await signIn("bob", SECRETS.second)).status).toBe(200);
    expect((await signIn("bob", SECRETS.first)).status).toBe(401);
  });

  it("warns when password sign-in is disabled", async () => {
    const res = await cli(t, ["user", "password", "set", "bob", "--password-file", "-"], {
      stdin: SECRETS.second,
      env: { AUTH_LOCAL_SIGNIN: "false" },
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("AUTH_LOCAL_SIGNIN");
  });

  it("prompts on a terminal", async () => {
    const res = await cli(t, ["user", "password", "set", "bob"], {
      tty: `${SECRETS.third}\r${SECRETS.third}\r`,
    });
    expect(res.code).toBe(0);
    expect((await signIn("bob", SECRETS.third)).status).toBe(200);
  });

  it("refuses a short password without revoking anything", async () => {
    const { token } = await signInAs(t, "bob", SECRETS.first);
    const { result, rows } = await auditDuring(t, () =>
      cli(t, ["user", "password", "set", "bob", "--password-file", "-"], { stdin: "short" }),
    );
    expect(result.code).toBe(2);
    expect(rows).toEqual([]);
    expect((await me(token)).status).toBe(200);
  });
});

describe("user passkey", () => {
  it("lists names and dates, no key material", async () => {
    const id = await addPasskey(bobId, "laptop");
    await addPasskey(bobId, "bob@local.invalid");
    await addPasskey(ownerId, "not-bobs");
    const { result, rows } = await auditDuring(t, () => cli(t, ["user", "passkey", "list", "bob", "--json"]));
    expect(result.code).toBe(0);
    const keys = result.json().passkeys;
    expect(keys).toHaveLength(2);
    expect(Object.keys(keys[0]).sort()).toEqual(["createdAt", "id", "name"]);
    expect(keys).toContainEqual({ id, name: "laptop", createdAt: expect.any(String) });
    for (const flags of [[], ["--json"]]) {
      const res = await cli(t, ["user", "passkey", "list", "bob", ...flags]);
      expect(res.stdout).not.toContain("public-");
      expect(res.stdout).not.toContain("credential-");
    }
    expect(rows).toEqual([]);
  });

  it("resets every passkey and revokes sessions and devices", async () => {
    const held = await credentials(bobId, "bob");
    await addPasskey(ownerId, "not-bobs");
    const { result, rows } = await auditDuring(t, () =>
      cli(t, ["user", "passkey", "reset", "bob", "--json"]),
    );
    expect(result.code).toBe(0);
    expect(result.json()).toMatchObject({
      passkeysDeleted: 2,
      revoked: { sessions: 2, deviceSessions: 1, passkeys: 0, apiKeys: 0 },
      apiKeysRemaining: 1,
    });
    expect(result.json().warnings ?? []).toEqual([]);
    expect(rows).toMatchObject([
      { command: "user passkey reset", target: bobId, result: "ok", detail: { passkeysDeleted: 2 } },
    ]);
    expect(await passkeysOf(bobId)).toEqual([]);
    expect(await passkeysOf(ownerId)).toHaveLength(1);
    await expectRevoked(bobId, held);
  });

  it("resets one passkey, and reports the one a revoked device had created", async () => {
    const held = await credentials(bobId, "bob");
    const kept = await addPasskey(bobId, "kept");
    const res = await cli(t, ["user", "passkey", "reset", "bob", "--credential", held.ownPasskey, "--json"]);
    expect(res.code).toBe(0);
    expect(res.json()).toMatchObject({ passkeysDeleted: 1, revoked: { passkeys: 1 } });
    expect((await passkeysOf(bobId)).map((p) => p.id)).toEqual([kept]);
    await expectRevoked(bobId, held);
  });

  it("exits 3 for a passkey the user does not have, and revokes nothing", async () => {
    const { token } = await signInAs(t, "bob", SECRETS.first);
    const others = await addPasskey(ownerId, "not-bobs");
    for (const credential of [others, "0190a000-0000-7000-8000-000000000000", "credential-not-bobs"]) {
      const { result, rows } = await auditDuring(t, () =>
        cli(t, ["user", "passkey", "reset", "bob", "--credential", credential]),
      );
      expect(result.code).toBe(3);
      expect(rows).toMatchObject([
        { target: bobId, result: "refused", detail: { refusal: "passkey-not-found" } },
      ]);
    }
    expect((await me(token)).status).toBe(200);
    expect(await passkeysOf(ownerId)).toHaveLength(1);
  });

  it("warns when the user has no password", async () => {
    await t.db.delete(account).where(eq(account.userId, bobId));
    await addPasskey(bobId, "only");
    const res = await cli(t, ["user", "passkey", "reset", "bob", "--json"]);
    expect(res.code).toBe(0);
    expect(res.json().warnings).toEqual([expect.stringContaining("no password")]);
    expect(res.stderr).toContain("no password");
  });

  const SIGN_IN_OFF = "local sign-in is off, the user may be unable to sign in";
  const resetWithSignInOff = () =>
    cli(t, ["user", "passkey", "reset", "bob", "--json"], { env: { AUTH_LOCAL_SIGNIN: "false" } });

  it("warns when local sign-in is off, though the user has a password", async () => {
    await addPasskey(bobId, "only");
    const res = await resetWithSignInOff();
    expect(res.code).toBe(0);
    expect(res.json().warnings).toEqual([expect.stringContaining(SIGN_IN_OFF)]);
    expect(res.stderr).toContain(SIGN_IN_OFF);
  });

  it("gives both warnings when local sign-in is off and the user has no password", async () => {
    await t.db.delete(account).where(eq(account.userId, bobId));
    const res = await resetWithSignInOff();
    expect(res.code).toBe(0);
    expect(res.json().warnings).toEqual([
      expect.stringContaining(SIGN_IN_OFF),
      expect.stringContaining("no password"),
    ]);
  });
});

describe("user sessions revoke", () => {
  it("removes every session and device, and the cascade's credentials", async () => {
    const held = await credentials(bobId, "bob");
    const other = await signInAs(t, "ops", SECRETS.first);
    // A key the device created goes with the device.
    await t.db.insert(apikeyTable).values({
      referenceId: bobId,
      key: "stored-digest",
      createdAt: new Date(),
      updatedAt: new Date(),
      mintedByDeviceSessionId: held.device.deviceSessionId,
    });
    const { result, rows } = await auditDuring(t, () =>
      cli(t, ["user", "sessions", "revoke", "bob", "--json"]),
    );
    expect(result.code).toBe(0);
    const report = {
      revoked: { sessions: 2, deviceSessions: 1, passkeys: 1, apiKeys: 1 },
      apiKeysRemaining: 1,
    };
    expect(result.json()).toMatchObject(report);
    expect(rows).toMatchObject([
      { command: "user sessions revoke", target: bobId, result: "ok", detail: report },
    ]);
    await expectRevoked(bobId, held);
    expect((await me(other.token)).status).toBe(200);
    expect((await signIn("bob", SECRETS.first)).status).toBe(200);
  });

  it("revokes every device, and the devices those minted", async () => {
    const insert = async (name: string, parent: string | null) => {
      const [row] = await t.db
        .insert(deviceSessions)
        .values({
          userId: bobId,
          deviceName: name,
          platform: "ios",
          secretHash: "00",
          mintedByDeviceSessionId: parent,
        })
        .returning({ id: deviceSessions.id });
      return row?.id ?? null;
    };
    const a = await insert("a", null);
    const b = await insert("b", a);
    await insert("c", b);
    await insert("d", null);
    const res = await cli(t, ["user", "sessions", "revoke", "bob", "--json"]);
    expect(res.json().revoked.deviceSessions).toBe(4);
    expect((await devicesOf(bobId)).every((d) => d.revokedAt !== null)).toBe(true);
    expect((await cli(t, ["user", "sessions", "revoke", "bob", "--json"])).json().revoked).toEqual({
      sessions: 0,
      deviceSessions: 0,
      passkeys: 0,
      apiKeys: 0,
    });
  });
});

describe("a mutating command on a user that does not exist", () => {
  const commands: Array<[string, string[]]> = [
    ["user disable", []],
    ["user enable", []],
    ["user role set", ["driver"]],
    ["user role add", ["driver"]],
    ["user role remove", ["driver"]],
    ["user scope grant", ["pay:read"]],
    ["user scope revoke", ["pay:read"]],
    ["user password set", []],
    ["user passkey reset", []],
    ["user sessions revoke", []],
  ];

  it.each(commands)("%s exits 3 and writes one refused row", async (command, rest) => {
    const argv = [...command.split(" "), "nobody", ...rest, "--json"];
    // password set needs a source on the command line and must not read it.
    if (command === "user password set") argv.push("--password-file", "/nonexistent/password");
    const { result, rows } = await auditDuring(t, () => cli(t, argv));
    expect(result.code).toBe(3);
    expect(result.json()).toMatchObject({ error: { code: "not_found" } });
    expect(rows).toMatchObject([
      { command, target: null, result: "refused", detail: { refusal: "user-not-found" } },
    ]);
  });

  it.each(commands)("%s records a typed id as the target", async (command, rest) => {
    const id = "0190A000-0000-7000-8000-000000000000";
    const argv = [...command.split(" "), id, ...rest];
    if (command === "user password set") argv.push("--password-file", "/nonexistent/password");
    const { rows } = await auditDuring(t, () => cli(t, argv));
    expect(rows).toMatchObject([{ command, target: id, result: "refused" }]);
  });

  // A secret typed where the user belongs can look like a username.
  it.each(["someone@example.com", "hunter2-mistyped-secret", "Not A Username"])(
    "does not store %j anywhere in the row",
    async (typed) => {
      const { rows } = await auditDuring(t, () => cli(t, ["user", "disable", typed]));
      expect(rows).toMatchObject([{ target: null, result: "refused" }]);
      expect(JSON.stringify(rows)).not.toContain(typed);
    },
  );

  it.each([
    ["scope", "list"],
    ["passkey", "list"],
  ])("user %s %s exits 3 with no row", async (a, b) => {
    const { result, rows } = await auditDuring(t, () => cli(t, ["user", a, b, "nobody"]));
    expect(result.code).toBe(3);
    expect(rows).toEqual([]);
  });
});

describe("--json output", () => {
  it("of every command carries no secret field, hash, token or placeholder address", async () => {
    const held = await credentials(bobId, "bob");
    const hidden = [held.token, held.deviceToken, held.apiKey, held.device.deviceSecret];
    const stored = (await sessionsOf(bobId)).map((s) => s.token);
    const password = ["--password-file", "-"];
    const argvs = [
      ["create-owner", "--username", "again", ...password, "--if-none"],
      ["user", "add", "--username", "new", "--role", "driver", ...password],
      ["user", "list"],
      ["user", "show", "bob"],
      ["user", "scope", "grant", "bob", "pay:read"],
      ["user", "scope", "list", "bob"],
      ["user", "scope", "revoke", "bob", "pay:read"],
      ["user", "role", "add", "bob", "driver"],
      ["user", "role", "remove", "bob", "driver"],
      ["user", "role", "set", "bob", "dispatcher"],
      ["user", "passkey", "list", "bob"],
      ["user", "passkey", "reset", "bob"],
      ["user", "password", "set", "bob", ...password],
      ["user", "sessions", "revoke", "bob"],
      ["user", "disable", "bob"],
      ["user", "enable", "bob"],
    ];
    const covered = new Set<string>();
    for (const argv of argvs) {
      const res = await cli(t, [...argv, "--json"], { stdin: SECRETS.second });
      expect(res.code, argv.join(" ")).toBe(0);
      expect(res.json().ok).toBe(true);
      for (const value of [...hidden, ...stored]) expect(res.stdout + res.stderr).not.toContain(value);
      const command = builtinUserCommands.commands.find((c) => argv.join(" ").startsWith(c.name));
      covered.add(command?.name ?? "");
    }
    expect([...covered].sort()).toEqual(builtinUserCommands.commands.map((c) => c.name).sort());
  });
});

describe("events", () => {
  it("are never written by the CLI", async () => {
    await cli(t, ["user", "disable", "bob"]);
    expect(await t.db.select().from(events)).toEqual([]);
  });
});
