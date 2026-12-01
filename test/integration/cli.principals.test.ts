import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BUILTIN_ISSUER, findPrincipalBySubject, setStatus } from "../../src/core/auth/directory.js";
import {
  principal as principalTable,
  session as sessionTable,
  user as userTable,
} from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { auditDuring, cli, removeAllUsers, SECRETS } from "../helpers/cli.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

let t: TestApp;
let opsId: string;
let bobId: string;

beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});
beforeEach(async () => {
  await removeAllUsers(t);
  opsId = (await createUser(t, { username: "ops", password: SECRETS.first, roles: ["owner"] })).id;
  bobId = (await createUser(t, { username: "bob", password: SECRETS.first, roles: ["driver"] })).id;
});

const principalOf = async (userId: string) => {
  const row = await findPrincipalBySubject(t.db, BUILTIN_ISSUER, userId);
  if (!row) throw new Error("no principal");
  return row;
};
const statuses = async (userId: string) => ({
  user: (await t.db.select().from(userTable).where(eq(userTable.id, userId)))[0]?.status,
  principal: (await principalOf(userId)).status,
});
const disablePrincipal = async (userId: string) =>
  setStatus(t.db, (await principalOf(userId)).id, "disabled");
const disableUserRow = (userId: string) =>
  t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, userId));
const me = (token: string) => t.app.request("/v1/me", { headers: { authorization: `Bearer ${token}` } });

const BOTH_ACTIVE = { user: "active", principal: "active" };
const BOTH_DISABLED = { user: "disabled", principal: "disabled" };
const ONE_SIDE = [
  ["the principal alone", disablePrincipal, { user: "active", principal: "disabled" }],
  ["the user alone", disableUserRow, { user: "disabled", principal: "active" }],
] as const;

describe("creating users", () => {
  it.each([
    ["create-owner", ["create-owner", "--username", "first"]],
    ["user add", ["user", "add", "--username", "first", "--role", "driver"]],
  ])("%s writes an active principal and copies no placeholder", async (_name, argv) => {
    await removeAllUsers(t);
    const res = await cli(t, [...argv, "--password-file", "-", "--json"], { stdin: SECRETS.first });
    expect(res.code).toBe(0);
    expect(await principalOf(res.json().user.id)).toMatchObject({
      id: res.json().user.id,
      kind: "user",
      status: "active",
      displayName: "first",
      username: "first",
      name: "first",
      email: null,
      emailVerified: false,
    });
    expect(res.stdout).not.toContain(BUILTIN_ISSUER);
  });

  it("gives the principal the name and email the command gave the user", async () => {
    const res = await cli(
      t,
      [
        "user",
        "add",
        "--username",
        "ann",
        "--role",
        "driver",
        "--name",
        "Ann Example",
        "--email",
        "Ann@Example.com",
        "--email-verified",
        "--password-file",
        "-",
        "--json",
      ],
      { stdin: SECRETS.first },
    );
    expect(res.code).toBe(0);
    expect(await principalOf(res.json().user.id)).toMatchObject({
      displayName: "ann",
      name: "Ann Example",
      email: "ann@example.com",
      emailVerified: true,
    });
  });
});

describe("user disable and enable keep both rows in step", () => {
  it("disables both and enables both", async () => {
    const { token } = await signInAs(t, "bob", SECRETS.first);
    expect((await cli(t, ["user", "disable", "bob"])).code).toBe(0);
    expect(await statuses(bobId)).toEqual(BOTH_DISABLED);
    expect((await me(token)).status).toBe(401);
    expect((await cli(t, ["user", "enable", "bob"])).code).toBe(0);
    expect(await statuses(bobId)).toEqual(BOTH_ACTIVE);
    expect(await statuses(opsId)).toEqual(BOTH_ACTIVE);
  });

  it.each(ONE_SIDE)("enables a user with %s disabled, signing them out first", async (_name, off) => {
    const { token } = await signInAs(t, "bob", SECRETS.first);
    await off(bobId);
    const { result, rows } = await auditDuring(t, () => cli(t, ["user", "enable", "bob", "--json"]));
    expect(result.code).toBe(0);
    expect(result.json()).toMatchObject({ user: { status: "active" }, revoked: { sessions: 1 } });
    expect(result.json().user).not.toHaveProperty("principalStatus");
    expect(rows).toMatchObject([{ command: "user enable", detail: { previousStatus: "disabled" } }]);
    expect(await statuses(bobId)).toEqual(BOTH_ACTIVE);
    expect((await me(token)).status).toBe(401);
    expect((await signInAs(t, "bob", SECRETS.first)).token).toBeTypeOf("string");
  });

  it.each(ONE_SIDE)("disables the other row of a user with %s disabled", async (_name, off) => {
    await signInAs(t, "bob", SECRETS.first);
    await off(bobId);
    const res = await cli(t, ["user", "disable", "bob", "--json"]);
    expect(res.code).toBe(0);
    expect(res.json()).toMatchObject({ user: { status: "disabled" }, revoked: { sessions: 1 } });
    expect(await statuses(bobId)).toEqual(BOTH_DISABLED);
  });

  it.each(["disable", "enable"])("changes neither row when %s cannot write the principal", async (verb) => {
    if (verb === "enable") expect((await cli(t, ["user", "disable", "bob"])).code).toBe(0);
    else await signInAs(t, "bob", SECRETS.first);
    const before = await statuses(bobId);
    const sessions = await t.db.select().from(sessionTable);
    await t.pool.query(`
      create function principal_fail() returns trigger language plpgsql as $$
      begin raise exception 'forced'; end $$;
      create trigger principal_fail before update on principal for each row execute function principal_fail();
    `);
    try {
      const { result, rows } = await auditDuring(t, () => cli(t, ["user", verb, "bob"]));
      expect(result.code).toBe(1);
      expect(rows).toEqual([]);
    } finally {
      await t.pool.query("drop function principal_fail() cascade");
    }
    expect(await statuses(bobId)).toEqual(before);
    expect(await t.db.select().from(sessionTable)).toEqual(sessions);
  });

  it("leaves both statuses alone in every other command", async () => {
    await disablePrincipal(bobId);
    for (const argv of [
      ["user", "role", "add", "bob", "dispatcher"],
      ["user", "scope", "grant", "bob", "pay:read"],
      ["user", "sessions", "revoke", "bob"],
      ["user", "passkey", "reset", "bob"],
      ["user", "password", "set", "bob", "--password-file", "-"],
    ]) {
      expect((await cli(t, argv, { stdin: SECRETS.second })).code).toBe(0);
    }
    expect(await statuses(bobId)).toEqual({ user: "active", principal: "disabled" });
  });
});

// The user row is locked first, then the principal row.
describe("lock order", () => {
  const free = (table: "user" | "principal", id: string) =>
    t.pool.query(`select 1 from "${table}" where id = $1 for no key update nowait`, [id]);

  async function whileHolding(table: "user" | "principal", argv: string[], check: () => Promise<void>) {
    const client = await t.pool.connect();
    try {
      await client.query("begin");
      await client.query(`select 1 from "${table}" where id = $1 for update`, [bobId]);
      let settled = false;
      const pending = cli(t, argv).finally(() => {
        settled = true;
      });
      for (let i = 0; i < 200 && !settled; i++) {
        const { rows } = await client.query(
          "select count(*)::int as n from pg_locks where locktype = 'transactionid' and not granted",
        );
        if (rows[0].n > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(settled).toBe(false);
      await check();
      await client.query("commit");
      expect((await pending).code).toBe(0);
    } finally {
      await client.query("rollback");
      client.release();
    }
  }

  it.each([
    ["disable", ["user", "disable", "bob"]],
    ["enable", ["user", "enable", "bob"]],
    ["sessions revoke", ["user", "sessions", "revoke", "bob"]],
    ["role set", ["user", "role", "set", "bob", "dispatcher"]],
  ])("%s holds the user row while it waits for the principal", async (_name, argv) => {
    await whileHolding("principal", argv, async () => {
      await expect(free("user", bobId)).rejects.toMatchObject({ code: "55P03" });
    });
  });

  it.each([
    ["disable", ["user", "disable", "bob"]],
    ["enable", ["user", "enable", "bob"]],
  ])("%s does not hold the principal while it waits for the user row", async (_name, argv) => {
    await whileHolding("user", argv, async () => {
      await expect(free("principal", bobId)).resolves.toBeDefined();
    });
  });
});

describe("owner protection counts an owner only when both are active", () => {
  let secondId: string;
  beforeEach(async () => {
    secondId = (await createUser(t, { username: "second", password: SECRETS.first, roles: ["owner"] })).id;
  });

  const REMOVALS = [
    ["user", "disable", "ops"],
    ["user", "role", "remove", "ops", "owner"],
    ["user", "role", "set", "ops", "dispatcher"],
  ];

  it.each(ONE_SIDE)("does not count a second owner with %s disabled", async (_name, off) => {
    await off(secondId);
    for (const argv of REMOVALS) {
      const res = await cli(t, [...argv, "--json"]);
      expect(res.code, argv.join(" ")).toBe(4);
      expect(res.json().error).toMatchObject({ reason: "last-owner" });
    }
    expect(await statuses(opsId)).toEqual(BOTH_ACTIVE);
    expect((await cli(t, ["user", "enable", "second"])).code).toBe(0);
    expect((await cli(t, ["user", "disable", "ops"])).code).toBe(0);
  });

  it.each(ONE_SIDE)("lets an owner with %s disabled be demoted or disabled", async (_name, off) => {
    await off(secondId);
    expect((await cli(t, ["user", "role", "remove", "second", "owner"])).code).toBe(0);
    expect((await cli(t, ["user", "role", "add", "second", "owner"])).code).toBe(0);
    expect((await cli(t, ["user", "disable", "second"])).code).toBe(0);
  });

  it("still refuses a second create-owner when the only owner is disabled by principal", async () => {
    await disablePrincipal(opsId);
    await disablePrincipal(secondId);
    const res = await cli(t, ["create-owner", "--username", "third", "--password-file", "-", "--json"], {
      stdin: SECRETS.first,
    });
    expect(res.code).toBe(4);
    expect(res.json().error).toMatchObject({ reason: "owner-exists" });
    // No owner is active, so others can still be changed.
    expect((await cli(t, ["user", "disable", "bob"])).code).toBe(0);
  });
});

describe("list and show report the effective status", () => {
  const listed = async (status: string) => {
    const res = await cli(t, ["user", "list", "--status", status, "--json"]);
    expect(res.code).toBe(0);
    return res.json().users as Array<Record<string, unknown>>;
  };
  const shown = async (ref: string) => (await cli(t, ["user", "show", ref, "--json"])).json().user;

  it("shows one status when both agree", async () => {
    for (const status of ["active", "disabled"]) {
      if (status === "disabled") await cli(t, ["user", "disable", "bob"]);
      const user = await shown("bob");
      expect(user.status).toBe(status);
      expect(user).not.toHaveProperty("userStatus");
      expect(user).not.toHaveProperty("principalStatus");
    }
  });

  it.each(ONE_SIDE)("reports %s disabled as disabled, and shows both", async (_name, off, both) => {
    await off(bobId);
    const expected = {
      username: "bob",
      status: "disabled",
      userStatus: both.user,
      principalStatus: both.principal,
    };
    expect(await shown("bob")).toMatchObject(expected);
    expect(await listed("disabled")).toMatchObject([expected]);
    expect((await listed("active")).map((u) => u.username)).toEqual(["ops"]);
    const detail = `disabled (user: ${both.user}, principal: ${both.principal})`;
    expect((await cli(t, ["user", "show", "bob"])).stdout).toContain(detail);
    const table = (await cli(t, ["user", "list"])).stdout;
    expect(table).toMatch(/^bob\s+disabled\s/m);
  });

  it("keeps an unusual stored value as the status", async () => {
    await t.db.update(userTable).set({ status: "inactive" }).where(eq(userTable.id, bobId));
    await disablePrincipal(bobId);
    expect(await shown("bob")).toMatchObject({
      status: "inactive",
      userStatus: "inactive",
      principalStatus: "disabled",
    });
  });

  it("never shows the builtin issuer", async () => {
    for (const argv of [
      ["user", "list"],
      ["user", "show", "bob"],
      ["user", "disable", "bob"],
    ]) {
      for (const flags of [[], ["--json"]]) {
        const res = await cli(t, [...argv, ...flags]);
        expect(res.stdout + res.stderr).not.toContain(BUILTIN_ISSUER);
      }
    }
  });

  it("says API keys are refused for a user whose principal is disabled", async () => {
    await signInAs(t, "bob", SECRETS.first);
    const created = await t.app.request(`/v1/users/${bobId}/api-keys`, {
      method: "POST",
      headers: {
        authorization: (await signInAs(t, "bob", SECRETS.first)).headers.authorization,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "k" }),
    });
    expect(created.status).toBe(201);
    await disablePrincipal(bobId);
    const res = await cli(t, ["user", "sessions", "revoke", "bob"]);
    expect(res.stdout).toContain("refused while the user is not active");
  });

  it("lists a user whose builtin principal is missing as disabled, and will not enable them", async () => {
    await t.db
      .update(principalTable)
      .set({ issuer: "https://idp.example.test" })
      .where(eq(principalTable.id, bobId));
    expect((await listed("disabled")).map((u) => u.username)).toEqual(["bob"]);
    expect((await listed("active")).map((u) => u.username)).toEqual(["ops"]);
    for (const verb of ["disable", "enable"]) {
      const res = await cli(t, ["user", verb, "bob"]);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("no principal");
    }
  });
});
