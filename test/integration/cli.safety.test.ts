import { eq } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OWNER_LOCK } from "../../src/auth/ownerProtection.js";
import {
  account,
  adminAudit,
  deviceSessions,
  session as sessionTable,
  user as userTable,
} from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { auditDuring, cli, HASH_SHAPE, removeAllUsers, SECRETS } from "../helpers/cli.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

let t: TestApp;

beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});
beforeEach(async () => {
  await removeAllUsers(t);
});

const owners = async () => (await t.db.select().from(userTable)).filter((u) => u.roles.includes("owner"));
const activeOwners = async () => (await owners()).filter((u) => u.status === "active");
const owner = (username: string) => createUser(t, { username, password: SECRETS.first, roles: ["owner"] });

const createIfNone = (username: string, flags: string[] = ["--if-none"]) =>
  cli(t, ["create-owner", "--username", username, "--password-file", "-", ...flags], {
    stdin: SECRETS.first,
  });

describe("concurrent runs", () => {
  it("two create-owner --if-none runs create exactly one owner", async () => {
    for (let i = 0; i < 3; i++) {
      await removeAllUsers(t);
      const { result, rows } = await auditDuring(t, () =>
        Promise.all([createIfNone("one"), createIfNone("two")]),
      );
      expect(result.map((r) => r.code)).toEqual([0, 0]);
      expect(await owners()).toHaveLength(1);
      expect(rows.map((r) => (r.detail as { created: boolean }).created).sort()).toEqual([false, true]);
    }
  });

  it("two create-owner runs give one owner and one refusal", async () => {
    const results = await Promise.all([createIfNone("one", []), createIfNone("two", [])]);
    expect(results.map((r) => r.code).sort()).toEqual([0, 4]);
    expect(await owners()).toHaveLength(1);
  });

  it("concurrent disables of two owners leave one", async () => {
    for (let i = 0; i < 3; i++) {
      await removeAllUsers(t);
      await owner("one");
      await owner("two");
      const results = await Promise.all([
        cli(t, ["user", "disable", "one"]),
        cli(t, ["user", "disable", "two"]),
      ]);
      expect(results.map((r) => r.code).sort()).toEqual([0, 4]);
      expect(await activeOwners()).toHaveLength(1);
    }
  });

  it("a disable and a demotion of two owners leave one", async () => {
    await owner("one");
    await owner("two");
    const results = await Promise.all([
      cli(t, ["user", "disable", "one"]),
      cli(t, ["user", "role", "remove", "two", "owner"]),
    ]);
    expect(results.map((r) => r.code).sort()).toEqual([0, 4]);
    expect(await activeOwners()).toHaveLength(1);
  });

  // Both pass the checks, and the database's unique constraint decides.
  it.each([
    ["username", "username-taken", ["same", "same"], ["a@example.com", "b@example.com"]],
    ["email", "email-taken", ["one", "two"], ["same@example.com", "same@example.com"]],
  ])("two adds with one %s give one user and one clean refusal", async (_f, reason, names, emails) => {
    for (let i = 0; i < 3; i++) {
      await removeAllUsers(t);
      const { result, rows } = await auditDuring(t, () =>
        Promise.all(
          [0, 1].map((n) =>
            cli(
              t,
              [
                ...["user", "add", "--role", "driver", "--password-file", "-", "--json"],
                ...["--username", names[n] as string, "--email", emails[n] as string],
              ],
              { stdin: SECRETS.first },
            ),
          ),
        ),
      );
      expect(result.map((r) => r.code).sort()).toEqual([0, 4]);
      expect(result.find((r) => r.code === 4)?.json().error.reason).toBe(reason);
      expect(rows.map((r) => r.result).sort()).toEqual(["ok", "refused"]);
      expect(await t.db.select().from(userTable)).toHaveLength(1);
    }
  });

  it("concurrent role changes to one user lose neither", async () => {
    const bob = await createUser(t, { username: "bob", password: SECRETS.first, roles: [] });
    await Promise.all([
      cli(t, ["user", "role", "add", "bob", "driver"]),
      cli(t, ["user", "role", "add", "bob", "dispatcher"]),
      cli(t, ["user", "scope", "grant", "bob", "pay:read"]),
      cli(t, ["user", "scope", "grant", "bob", "pay:write"]),
    ]);
    const [row] = await t.db.select().from(userTable).where(eq(userTable.id, bob.id));
    expect([...(row?.roles ?? [])].sort()).toEqual(["dispatcher", "driver"]);
    expect([...(row?.extraScopes ?? [])].sort()).toEqual(["pay:read", "pay:write"]);
  });
});

// Returns once that many lock requests of the type are waiting, or after 5 s.
async function waitingFor(client: pg.PoolClient, locktype: string, count: number, stop = () => false) {
  for (let i = 0; i < 200 && !stop(); i++) {
    const waiting = await client.query(
      "select count(*)::int as n from pg_locks where locktype = $1 and not granted",
      [locktype],
    );
    if (waiting.rows[0].n >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// Holds the owner lock on its own connection and checks that the command waits.
async function blockedByOwnerLock(argv: string[]) {
  const client = await t.pool.connect();
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock($1::bigint)", [OWNER_LOCK]);
    let settled = false;
    const pending = cli(t, argv, { stdin: SECRETS.first }).finally(() => {
      settled = true;
    });
    await waitingFor(client, "advisory", 1, () => settled);
    const waited = !settled;
    await client.query("commit");
    return { waited, result: await pending };
  } finally {
    client.release();
  }
}

describe("the owner lock", () => {
  it.each([
    ["create-owner", ["create-owner", "--username", "new", "--password-file", "-", "--if-none"]],
    [
      "user add --role owner",
      ["user", "add", "--username", "new", "--role", "owner", "--password-file", "-"],
    ],
    ["user disable", ["user", "disable", "bob"]],
    ["user role add owner", ["user", "role", "add", "bob", "driver", "owner"]],
    ["user role set", ["user", "role", "set", "bob", "driver"]],
    ["user role remove", ["user", "role", "remove", "bob", "dispatcher"]],
  ])("is taken by %s", async (_name, argv) => {
    await owner("one");
    await createUser(t, { username: "bob", password: SECRETS.first, roles: ["dispatcher"] });
    const { waited, result } = await blockedByOwnerLock(argv);
    expect(waited).toBe(true);
    expect(result.code).toBe(0);
  });

  it("is not needed to add other roles", async () => {
    await createUser(t, { username: "bob", password: SECRETS.first, roles: [] });
    const { waited, result } = await blockedByOwnerLock(["user", "role", "add", "bob", "driver"]);
    expect(waited).toBe(false);
    expect(result.code).toBe(0);
  });
});

// `role add` is held just before its commit, with the owner role written and not
// yet visible. A create-owner that did not wait for it would see no owner.
describe("create-owner while role add is granting the first owner", () => {
  const PAUSE = 4_242;

  it("waits, then creates no second owner", async () => {
    await createUser(t, { username: "bob", password: SECRETS.first, roles: [] });
    await t.pool.query(`
      create function cli_pause() returns trigger language plpgsql as $$
      begin perform pg_advisory_xact_lock(${PAUSE}); return new; end $$;
      create trigger pause_role_add before insert on admin_audit for each row
        when (new.command = 'user role add') execute function cli_pause();
    `);
    const client = await t.pool.connect();
    try {
      await client.query("begin");
      await client.query("select pg_advisory_xact_lock($1::bigint)", [PAUSE]);
      const adding = cli(t, ["user", "role", "add", "bob", "owner"]);
      await waitingFor(client, "advisory", 1);
      let settled = false;
      const creating = createIfNone("first").finally(() => {
        settled = true;
      });
      await waitingFor(client, "advisory", 2, () => settled);
      await client.query("commit");
      expect((await Promise.all([adding, creating])).map((r) => r.code)).toEqual([0, 0]);
    } finally {
      await client.query("rollback");
      client.release();
      await t.pool.query("drop function cli_pause() cascade");
    }
    expect((await owners()).map((u) => u.username)).toEqual(["bob"]);
  });
});

// A snapshot taken before the lock was granted would still show the other owner.
// The command sets its isolation level, whatever the database's default is.
describe("under a repeatable read database default", () => {
  const setDefault = async (clause: string) => {
    const { rows } = await t.pool.query("select current_database() as name");
    await t.pool.query(`alter database "${rows[0].name}" ${clause}`);
  };
  beforeAll(() => setDefault("set default_transaction_isolation = 'repeatable read'"));
  afterAll(() => setDefault("reset default_transaction_isolation"));

  it("two disables that both waited for the lock still leave one owner", async () => {
    await owner("one");
    await owner("two");
    const client = await t.pool.connect();
    try {
      await client.query("begin");
      await client.query("select pg_advisory_xact_lock($1::bigint)", [OWNER_LOCK]);
      const pending = Promise.all([cli(t, ["user", "disable", "one"]), cli(t, ["user", "disable", "two"])]);
      await waitingFor(client, "advisory", 2);
      await client.query("commit");
      expect((await pending).map((r) => r.code).sort()).toEqual([0, 4]);
    } finally {
      client.release();
    }
    expect(await activeOwners()).toHaveLength(1);
  });
});

// An unlock holds its device row and then inserts a session that references the
// user. The revocation holds the user row while it waits for that device.
describe("a revocation that meets an unlock", () => {
  it.each([
    ["disable", ["user", "disable", "bob"]],
    ["sessions revoke", ["user", "sessions", "revoke", "bob"]],
    ["enable", ["user", "enable", "bob"]],
  ])("does not deadlock %s, and removes the session the unlock committed", async (_name, argv) => {
    const bob = await createUser(t, { username: "bob", password: SECRETS.first, roles: ["driver"] });
    // Enable revokes only a user who is not active.
    if (argv[1] === "enable")
      await t.pool.query("update \"user\" set status = 'disabled' where id = $1", [bob.id]);
    const [device] = await t.db
      .insert(deviceSessions)
      .values({ userId: bob.id, deviceName: "phone", platform: "ios", secretHash: "00" })
      .returning({ id: deviceSessions.id });
    const client = await t.pool.connect();
    try {
      await client.query("begin");
      await client.query("select id from device_sessions where id = $1 for update", [device?.id]);
      const pending = cli(t, argv);
      await waitingFor(client, "transactionid", 1);
      await client.query(
        `insert into session (id, token, user_id, device_session_id, expires_at, updated_at)
         values (gen_random_uuid(), 'unlocked', $1, $2, now() + interval '1 day', now())`,
        [bob.id, device?.id],
      );
      await client.query("commit");
      expect((await pending).code).toBe(0);
    } finally {
      await client.query("rollback");
      client.release();
    }
    expect(await t.db.select().from(sessionTable)).toEqual([]);
  });
});

describe("the audit table", () => {
  it("refuses update, delete and truncate", async () => {
    await createIfNone("one");
    const before = await t.db.select().from(adminAudit);
    expect(before.length).toBeGreaterThan(0);
    for (const statement of [
      "update admin_audit set result = 'refused'",
      "delete from admin_audit",
      "truncate admin_audit",
    ]) {
      await expect(t.pool.query(statement)).rejects.toThrow("admin_audit is append-only");
    }
    expect(await t.db.select().from(adminAudit)).toEqual(before);
  });

  it("holds only ok and refused", async () => {
    await expect(
      t.pool.query(
        "insert into admin_audit (id, command, os_user, result, detail) values (gen_random_uuid(), 'x', 'x', 'maybe', '{}')",
      ),
    ).rejects.toThrow("admin_audit_result");
  });
});

// Raises on every matching statement, with the row's values in the message, as
// a constraint or trigger error from the database can.
async function failing(trigger: string, on: string, expression: string, step: () => Promise<void>) {
  await t.pool.query(`
    create function cli_fail() returns trigger language plpgsql as $$
    begin raise exception 'forced failure: %', ${expression}; end $$;
    create trigger ${trigger} ${on} for each row execute function cli_fail();
  `);
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m));
  try {
    await step();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  } finally {
    for (const spy of spies) spy.mockRestore();
    await t.pool.query("drop function cli_fail() cascade");
  }
}

const PRIVATE = ["private.person@example.com", "Private Person", "forced failure", "Failed query", "params"];

function expectNothingPrivate(text: string) {
  for (const value of PRIVATE) expect(text).not.toContain(value);
  expect(text).not.toMatch(HASH_SHAPE);
}

const addPrivate = (flags: string[] = []) =>
  cli(
    t,
    [
      "user",
      "add",
      "--username",
      "private",
      "--name",
      "Private Person",
      "--email",
      "private.person@example.com",
      "--role",
      "driver",
      "--password-file",
      "-",
      ...flags,
    ],
    { stdin: SECRETS.first },
  );

// Stored names can come from the HTTP API and are not bounded there.
describe("very long text", () => {
  const long = "a".repeat(300_000);

  it("is shown without stalling", async () => {
    const bob = await createUser(t, { username: "bob", password: SECRETS.first, roles: ["driver"] });
    await t.db
      .update(userTable)
      .set({ name: `${long} bob@local.invalid` })
      .where(eq(userTable.id, bob.id));
    const started = Date.now();
    const res = await cli(t, ["user", "show", "bob", "--json"]);
    expect(res.code).toBe(0);
    expect(res.json().user.name).toBe(`${long} (hidden)`);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("is bounded and redacted in the audit without stalling", async () => {
    await createUser(t, { username: "bob", password: SECRETS.first, roles: ["driver"] });
    const started = Date.now();
    const { rows } = await auditDuring(t, () =>
      cli(t, ["user", "disable", "bob", "--reason", `x@example.com ${long}`]),
    );
    expect(rows[0]?.detail).toMatchObject({ reason: `[address] ${"a".repeat(490)}` });
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("a database failure", () => {
  it.each([
    ["account", "NEW.password"],
    ["user", "NEW.email || ' ' || NEW.name"],
  ])("on %s prints no query, parameter or database message", async (table, expression) => {
    await failing("fail_insert", `before insert on "${table}"`, expression, async () => {
      for (const flags of [[], ["--json"]]) {
        const res = await addPrivate(flags);
        expect(res.code).toBe(1);
        expectNothingPrivate(res.stdout + res.stderr);
        expect(res.stderr).toContain("database error");
        if (flags.length) expect(res.json()).toMatchObject({ ok: false, error: { code: "error" } });
      }
    });
  });

  it("after the user row rolls back the user, the account and the audit row", async () => {
    const { rows } = await auditDuring(t, () =>
      failing("fail_audit", "before insert on admin_audit", "NEW.detail::text", async () => {
        const res = await addPrivate(["--json"]);
        expect(res.code).toBe(1);
        expectNothingPrivate(res.stdout + res.stderr);
      }),
    );
    expect(rows).toEqual([]);
    expect(await t.db.select().from(userTable)).toEqual([]);
    expect(await t.db.select().from(account)).toEqual([]);
  });

  it("after the password link rolls back the account and the user", async () => {
    await failing("fail_account", `after insert on "account"`, "NEW.password", async () => {
      expect((await addPrivate()).code).toBe(1);
    });
    expect(await t.db.select().from(userTable)).toEqual([]);
    expect(await t.db.select().from(account)).toEqual([]);
  });

  it("while auditing leaves a revocation undone", async () => {
    await createUser(t, { username: "bob", password: SECRETS.first, roles: ["driver"] });
    await signInAs(t, "bob", SECRETS.first);
    const before = await t.db.select().from(account);
    await failing("fail_audit", "before insert on admin_audit", "NEW.command", async () => {
      for (const argv of [
        ["user", "disable", "bob"],
        ["user", "enable", "bob"],
        ["user", "password", "set", "bob", "--password-file", "-"],
        ["user", "sessions", "revoke", "bob"],
        ["user", "role", "set", "bob", "owner"],
      ]) {
        expect((await cli(t, argv, { stdin: SECRETS.second })).code).toBe(1);
      }
    });
    expect(await t.db.select().from(userTable)).toMatchObject([{ status: "active", roles: ["driver"] }]);
    expect(await t.db.select().from(sessionTable)).toHaveLength(1);
    expect(await t.db.select().from(account)).toEqual(before);
  });

  it("while recording a refusal reports an error, not the refusal's success", async () => {
    await owner("one");
    await failing("fail_audit", "before insert on admin_audit", "NEW.command", async () => {
      const res = await cli(t, ["user", "disable", "one"]);
      expect(res.code).toBe(1);
      expectNothingPrivate(res.stdout + res.stderr);
    });
    expect(await activeOwners()).toHaveLength(1);
  });
});
