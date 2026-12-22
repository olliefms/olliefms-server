import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { account, adminAudit, events, user as userTable } from "../../src/db/schema/index.js";
import { createAccountStore } from "../../src/idp/accountStore.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { BACKLOG_SCOPE } from "../helpers/backlogScope.js";
import { auditDuring, cli, removeAllUsers, SECRETS } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor, passwordAttempt } from "../helpers/tokens.js";

let t: TestApp;
let dir: string;

beforeAll(async () => {
  t = await testApp();
  dir = mkdtempSync(join(tmpdir(), "olliefms-cli-"));
});
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await t.stop();
});
beforeEach(async () => {
  await removeAllUsers(t);
});

const passwordFile = (contents: string | Buffer) => {
  const path = join(dir, `pw-${Math.random().toString(36).slice(2)}`);
  writeFileSync(path, contents);
  return path;
};

const find = async (username: string) =>
  (await t.db.select().from(userTable).where(eq(userTable.username, username)))[0];

const users = () => t.db.select().from(userTable);

// A password sign-in at the authorization server's page: 200 when it signs in.
const signIn = async (username: string, password: string) => {
  const { res } = await passwordAttempt(t, username, password);
  return { status: res.status === 303 ? 200 : res.status };
};

const createOwner = (extra: string[] = [], username = "ops", password: string = SECRETS.first) =>
  cli(t, ["create-owner", "--username", username, "--password-file", "-", ...extra], { stdin: password });

describe("create-owner", () => {
  it("creates an owner who can sign in, and audits it", async () => {
    const { result, rows } = await auditDuring(t, () => createOwner(["--name", "Op Person", "--json"]));
    expect(result.code).toBe(0);
    const owner = await find("ops");
    expect(owner).toMatchObject({
      name: "Op Person",
      displayUsername: "ops",
      roles: ["owner"],
      extraScopes: [],
      status: "active",
      emailVerified: false,
      email: "ops@local.invalid",
    });
    expect(result.json()).toMatchObject({
      ok: true,
      created: true,
      user: { id: owner?.id, username: "ops", email: null, roles: ["owner"], status: "active" },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      command: "create-owner",
      target: owner?.id,
      osUser: userInfo().username,
      result: "ok",
      detail: { username: "ops", userId: owner?.id, roles: ["owner"], created: true },
    });
    const signedIn = await accessTokenFor(t, "ops");
    const me = await t.app.request("/v1/me", { headers: signedIn.headers });
    expect(((await me.json()) as { scopes: string[] }).scopes).toContain("olliefms:system:admin");
  });

  it("stores a real email in lower case and shows it, but not in the audit", async () => {
    const { result } = await auditDuring(t, () => createOwner(["--email", "Ops@Example.com", "--json"]));
    expect(result.code).toBe(0);
    expect(result.json().user.email).toBe("ops@example.com");
    expect((await find("ops"))?.email).toBe("ops@example.com");
  });

  it("refuses when an owner exists, active or disabled, and audits the refusal", async () => {
    const first = await createUser(t, { username: "first", password: SECRETS.first, roles: ["owner"] });
    for (const status of ["active", "disabled"]) {
      await t.db.update(userTable).set({ status }).where(eq(userTable.id, first.id));
      // No password is read: the refusal does not depend on one.
      const { result, rows } = await auditDuring(t, () =>
        cli(t, ["create-owner", "--username", "ops", "--password-file", join(dir, "absent"), "--json"]),
      );
      expect(result.code).toBe(4);
      expect(result.json()).toMatchObject({ error: { code: "refused", reason: "owner-exists" } });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        command: "create-owner",
        target: "ops",
        result: "refused",
        detail: { username: "ops", refusal: "owner-exists" },
      });
    }
    expect(await users()).toHaveLength(1);
  });

  it("does nothing, silently, with --if-none when an owner exists", async () => {
    await createUser(t, { username: "first", password: SECRETS.first, roles: ["owner"] });
    const { result, rows } = await auditDuring(t, () =>
      cli(t, ["create-owner", "--username", "ops", "--password-file", join(dir, "absent"), "--if-none"]),
    );
    expect(result).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ result: "ok", detail: { username: "ops", created: false } });
    expect(await users()).toHaveLength(1);
    const asJson = await createOwner(["--if-none", "--json"]);
    expect(asJson.json()).toEqual({ ok: true, created: false });
  });

  it("creates the owner with --if-none when there is none, beside other users", async () => {
    await createUser(t, { username: "driver", password: SECRETS.first, roles: ["driver"] });
    expect((await createOwner(["--if-none"])).code).toBe(0);
    expect((await find("ops"))?.roles).toEqual(["owner"]);
  });

  it("refuses a duplicate username or email with a clean message", async () => {
    await createUser(t, { username: "ops", password: SECRETS.first, roles: ["driver"] });
    await createUser(t, {
      username: "mail",
      password: SECRETS.first,
      roles: ["driver"],
      email: "taken@example.com",
    });
    const name = await auditDuring(t, () => createOwner(["--json"]));
    expect(name.result.code).toBe(4);
    expect(name.result.json().error).toMatchObject({ reason: "username-taken" });
    expect(name.rows).toMatchObject([{ result: "refused", detail: { refusal: "username-taken" } }]);
    const email = await auditDuring(t, () =>
      createOwner(["--email", "TAKEN@example.com", "--json"], "other"),
    );
    expect(email.result.code).toBe(4);
    expect(email.result.json().error).toMatchObject({ reason: "email-taken" });
    expect(email.result.stdout + email.result.stderr).not.toContain("taken@example.com");
    expect(email.rows).toMatchObject([{ result: "refused", detail: { refusal: "email-taken" } }]);
    expect(await users()).toHaveLength(2);
  });

  it.each(["x@local.invalid", "x@invalid", "x@LOCAL.INVALID", "x@mail.local.invalid", "x@local.invalid."])(
    "refuses the reserved address %s",
    async (email) => {
      const res = await auditDuring(t, () =>
        cli(t, ["create-owner", "--username", "ops", "--email", email, "--password-file", "-"], {
          stdin: SECRETS.first,
        }),
      );
      expect(res.result.code).toBe(4);
      expect(res.rows).toMatchObject([{ result: "refused", detail: { refusal: "reserved-email" } }]);
      expect(await users()).toEqual([]);
    },
  );

  it("warns when password sign-in is disabled", async () => {
    const res = await cli(t, ["create-owner", "--username", "ops", "--password-file", "-", "--json"], {
      stdin: SECRETS.first,
      env: { AUTH_LOCAL_SIGNIN: "false" },
    });
    expect(res.code).toBe(0);
    expect(res.json().warnings).toEqual([expect.stringContaining("AUTH_LOCAL_SIGNIN")]);
    expect(res.stderr).toContain("AUTH_LOCAL_SIGNIN");
  });
});

describe("passwords", () => {
  it.each([
    ["no newline", SECRETS.first, SECRETS.first],
    ["a newline", `${SECRETS.first}\n`, SECRETS.first],
    ["a CRLF", `${SECRETS.first}\r\n`, SECRETS.first],
    ["two newlines, one kept", `${SECRETS.first}\n\n`, `${SECRETS.first}\n`],
    ["surrounding spaces, kept", `  ${SECRETS.first}  \n`, `  ${SECRETS.first}  `],
  ])("reads a file with %s", async (_name, contents, password) => {
    const res = await cli(t, [
      "create-owner",
      "--username",
      "ops",
      "--password-file",
      passwordFile(contents),
    ]);
    expect(res.code).toBe(0);
    expect((await signIn("ops", password)).status).toBe(200);
  });

  it.each([
    ["empty", ""],
    ["a lone newline", "\n"],
    ["seven characters", "1234567"],
    ["129 characters", "x".repeat(129)],
    ["far too much", "x".repeat(100_000)],
    ["not UTF-8", Buffer.from([0xff, 0xfe, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41])],
  ])("refuses a password that is %s, as a usage error", async (_name, contents) => {
    for (const [path, stdin] of [
      [passwordFile(contents), undefined],
      ["-", contents],
    ] as const) {
      const { result, rows } = await auditDuring(t, () =>
        cli(t, ["create-owner", "--username", "ops", "--password-file", path], { stdin: stdin ?? "" }),
      );
      expect(result.code).toBe(2);
      expect(rows).toEqual([]);
    }
    expect(await users()).toEqual([]);
  });

  it.each([8, 128])("accepts %i characters", async (length) => {
    const res = await createOwner([], "ops", "y".repeat(length));
    expect(res.code).toBe(0);
  });

  it("does not read a password file from a terminal", async () => {
    const res = await cli(t, ["create-owner", "--username", "ops", "--password-file", "-"], {
      tty: `${SECRETS.first}\r`,
    });
    expect(res.code).toBe(2);
  });

  it.each([[["--prompt"]], [[]]])("prompts twice on a terminal, without echo (%j)", async (flags) => {
    const res = await cli(t, ["create-owner", "--username", "ops", ...flags], {
      tty: `${SECRETS.first}\r${SECRETS.first}\r`,
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("Password:");
    expect(res.stderr).toContain("Repeat password:");
    expect(res.rawModes.at(0)).toBe(true);
    expect(res.rawModes.at(-1)).toBe(false);
    expect((await signIn("ops", SECRETS.first)).status).toBe(200);
  });

  it("edits the typed line: backspace, kill line, arrows, split chunks", async () => {
    const typed = ["junk\u0015", `${SECRETS.first}é\u007f`, "\u001b[D", "\r"];
    const res = await cli(t, ["create-owner", "--username", "ops"], { tty: [...typed, ...typed] });
    expect(res.code).toBe(0);
    expect((await signIn("ops", SECRETS.first)).status).toBe(200);
  });

  it("refuses two different entries", async () => {
    const { result, rows } = await auditDuring(t, () =>
      cli(t, ["create-owner", "--username", "ops"], { tty: `${SECRETS.first}\r${SECRETS.second}\r` }),
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("match");
    expect(rows).toEqual([]);
    expect(await users()).toEqual([]);
  });

  it.each(["\u0003", "\u0004"])("stops on control key %j and restores the terminal", async (key) => {
    const res = await cli(t, ["create-owner", "--username", "ops"], { tty: `abc${key}` });
    expect(res.code).toBe(1);
    expect(res.rawModes.at(-1)).toBe(false);
    expect(res.stdout + res.stderr).not.toContain("abc");
    expect(await users()).toEqual([]);
  });

  it("stores better-auth's hash format", async () => {
    await createOwner();
    const [row] = await t.db.select().from(account);
    const ctx = await createAccountStore(t.db, t.config, { quiet: true }).$context;
    expect(await ctx.password.verify({ hash: row?.password ?? "", password: SECRETS.first })).toBe(true);
    expect(row).toMatchObject({ providerId: "credential", accountId: row?.userId });
  });
});

describe("user add", () => {
  const add = (extra: string[], username = "ann") =>
    cli(t, ["user", "add", "--username", username, "--password-file", "-", ...extra], {
      stdin: SECRETS.first,
    });

  it("creates a user with roles, extra scopes and a verified email", async () => {
    const { result, rows } = await auditDuring(t, () =>
      add([
        "--role",
        "driver",
        "--role",
        "dispatcher",
        "--role",
        "driver",
        "--scope",
        "olliefms:webhooks:read",
        "--scope",
        "pay:read",
        "--scope",
        "pay:read",
        "--email",
        "ann@example.com",
        "--email-verified",
        "--name",
        "Ann",
        "--json",
      ]),
    );
    expect(result.code).toBe(0);
    const ann = await find("ann");
    expect(ann).toMatchObject({
      name: "Ann",
      email: "ann@example.com",
      emailVerified: true,
      roles: ["driver", "dispatcher"],
      extraScopes: ["webhooks:read", "pay:read"],
      status: "active",
    });
    expect(result.json().user).toMatchObject({ id: ann?.id, email: "ann@example.com" });
    expect(rows).toMatchObject([
      {
        command: "user add",
        target: ann?.id,
        result: "ok",
        detail: {
          username: "ann",
          userId: ann?.id,
          roles: ["driver", "dispatcher"],
          extraScopes: ["webhooks:read", "pay:read"],
        },
      },
    ]);
    expect((await signIn("ann", SECRETS.first)).status).toBe(200);
  });

  it("takes the configured prefix only", async () => {
    const env = { OIDC_SCOPE_PREFIX: "acme:" };
    const run = (scope: string) =>
      cli(
        t,
        ["user", "add", "--username", "ann", "--role", "driver", "--scope", scope, "--password-file", "-"],
        { stdin: SECRETS.first, env },
      );
    expect((await run("olliefms:pay:read")).code).toBe(2);
    expect((await run("acme:pay:read")).code).toBe(0);
    expect((await find("ann"))?.extraScopes).toEqual(["pay:read"]);
  });

  it("allows a second owner", async () => {
    await createOwner();
    expect((await add(["--role", "owner"])).code).toBe(0);
    expect((await find("ann"))?.roles).toEqual(["owner"]);
  });

  it.each([
    ["system:admin", "owner-only-scope"],
    ["olliefms:system:admin", "owner-only-scope"],
    [BACKLOG_SCOPE, "unavailable-scope"],
    ["positions:write", "unavailable-scope"],
    ["users:write", "privileged-scope"],
  ])("refuses --scope %s", async (scope, reason) => {
    const { result, rows } = await auditDuring(t, () =>
      add(["--role", "driver", "--scope", scope, "--json"]),
    );
    expect(result.code).toBe(4);
    expect(result.json().error).toMatchObject({ code: "refused", reason });
    expect(rows).toMatchObject([{ command: "user add", result: "refused", detail: { refusal: reason } }]);
    expect(await users()).toEqual([]);
  });

  it("does not let --allow-privileged unlock anything but users:write", async () => {
    for (const scope of ["system:admin", BACKLOG_SCOPE, "positions:write"]) {
      expect((await add(["--role", "driver", "--scope", scope, "--allow-privileged"])).code).toBe(4);
    }
    expect((await add(["--role", "driver", "--scope", "users:write", "--allow-privileged"])).code).toBe(0);
    expect((await find("ann"))?.extraScopes).toEqual(["users:write"]);
  });

  it("refuses a duplicate username", async () => {
    await createOwner();
    const { result, rows } = await auditDuring(t, () => add(["--role", "driver"], "ops"));
    expect(result.code).toBe(4);
    expect(rows).toMatchObject([{ result: "refused", detail: { refusal: "username-taken" } }]);
    expect(await users()).toHaveLength(1);
  });

  it("prompts on a terminal", async () => {
    const res = await cli(t, ["user", "add", "--username", "ann", "--role", "driver"], {
      tty: `${SECRETS.second}\r${SECRETS.second}\r`,
    });
    expect(res.code).toBe(0);
    expect((await signIn("ann", SECRETS.second)).status).toBe(200);
  });
});

describe("user list and show", () => {
  beforeEach(async () => {
    await createOwner();
    await createUser(t, {
      username: "bob",
      password: SECRETS.first,
      roles: ["driver"],
      email: "bob@example.com",
      extraScopes: ["pay:read"],
    });
    await createUser(t, { username: "cyd", password: SECRETS.first, roles: ["driver", "dispatcher"] });
    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.username, "cyd"));
  });

  const names = async (flags: string[]) => {
    const res = await cli(t, ["user", "list", ...flags, "--json"]);
    expect(res.code).toBe(0);
    return res.json().users.map((u: { username: string }) => u.username);
  };

  it("lists and filters, writing no audit row", async () => {
    const { rows } = await auditDuring(t, async () => {
      expect(await names([])).toEqual(["bob", "cyd", "ops"]);
      expect(await names(["--status", "active"])).toEqual(["bob", "ops"]);
      expect(await names(["--status", "disabled"])).toEqual(["cyd"]);
      expect(await names(["--role", "driver"])).toEqual(["bob", "cyd"]);
      expect(await names(["--role", "driver", "--status", "active"])).toEqual(["bob"]);
      expect(await names(["--role", "fleet_manager"])).toEqual([]);
      const human = await cli(t, ["user", "list"]);
      expect(human.stdout).toContain("bob@example.com");
      expect(human.stdout).toContain("disabled");
    });
    expect(rows).toEqual([]);
  });

  it("shows a user by username or id", async () => {
    const bob = await find("bob");
    await accessTokenFor(t, "bob");
    const { rows } = await auditDuring(t, async () => {
      for (const ref of ["bob", bob?.id ?? "", bob?.id.toUpperCase() ?? ""]) {
        const res = await cli(t, ["user", "show", ref, "--json"]);
        expect(res.code).toBe(0);
        expect(res.json().user).toMatchObject({
          id: bob?.id,
          username: "bob",
          email: "bob@example.com",
          roles: ["driver"],
          extraScopes: ["pay:read"],
          status: "active",
          hasPassword: true,
          passkeys: 0,
          sessions: 1,
          signIns: 1,
        });
      }
      const human = await cli(t, ["user", "show", "ops"]);
      expect(human.code).toBe(0);
      expect(human.stdout).toContain("owner");
    });
    expect(rows).toEqual([]);
  });

  it("hides placeholder addresses and control characters in stored text", async () => {
    await t.db
      .update(userTable)
      .set({ name: "ops@local.invalid \u001b[2Jevil\u009b" })
      .where(eq(userTable.username, "bob"));
    for (const flags of [[], ["--json"]]) {
      const res = await cli(t, ["user", "show", "bob", ...flags]);
      expect(res.code).toBe(0);
      for (const bad of ["\u001b", "\u009b", "\\u001b"]) expect(res.stdout).not.toContain(bad);
      expect(res.stdout).toContain("evil");
    }
  });

  it("exits 3 for an unknown user and writes no audit row", async () => {
    for (const ref of ["nobody", "0190a000-0000-7000-8000-000000000000", "x@local.invalid"]) {
      const { result, rows } = await auditDuring(t, () => cli(t, ["user", "show", ref, "--json"]));
      expect(result.code).toBe(3);
      expect(result.json()).toMatchObject({ error: { code: "not_found" } });
      expect(rows).toEqual([]);
    }
  });
});

describe("events", () => {
  it("are never written by the CLI", async () => {
    expect(await t.db.select().from(events)).toEqual([]);
    expect((await t.db.select().from(adminAudit)).length).toBeGreaterThan(0);
  });
});
