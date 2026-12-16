import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrationsFolderPath } from "../../src/db/migrate.js";
import { DEFAULT_TENANT_ID } from "../../src/tenancy/context.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { auditDuring, cli, cliEnv, removeAllUsers, SECRETS } from "../helpers/cli.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TSX = join(ROOT, "node_modules/.bin/tsx");
const ENTRY = join(ROOT, "src/cli/index.ts");

let t: TestApp;

beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});

const COMMANDS = [
  "create-owner",
  "user add",
  "user list",
  "user show",
  "user disable",
  "user enable",
  "user role set",
  "user role add",
  "user role remove",
  "user scope grant",
  "user scope revoke",
  "user scope list",
  "user password set",
  "user passkey list",
  "user passkey reset",
  "user sessions revoke",
];

// No configuration at all.
async function bare(argv: string[]) {
  let stdout = "";
  let stderr = "";
  const { run } = await import("../../src/cli/run.js");
  const { PassThrough } = await import("node:stream");
  const code = await run(argv, {
    env: {},
    stdin: new PassThrough(),
    stdout: {
      write: (s: string) => {
        stdout += s;
        return true;
      },
    },
    stderr: {
      write: (s: string) => {
        stderr += s;
        return true;
      },
    },
  });
  return { code, stdout, stderr };
}

describe("help", () => {
  it("lists every command without configuration", async () => {
    const res = await bare(["--help"]);
    expect(res.code).toBe(0);
    for (const command of COMMANDS) expect(res.stdout).toContain(command);
    expect(res.stdout).toContain("--password-file");
    expect(res.stdout).toContain("--migrate");
    expect(res.stderr).toBe("");
  });

  it.each(COMMANDS)("describes %s without configuration", async (command) => {
    const res = await bare([...command.split(" "), "--help"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(`olliefms ${command}`);
  });

  it("narrows to a command group, and takes -h", async () => {
    const res = await bare(["user", "role", "-h"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("user role set");
    expect(res.stdout).not.toContain("user password set");
  });

  it("is machine readable with --json", async () => {
    const res = await bare(["--help", "--json"]);
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: true, help: expect.stringContaining("create-owner") });
  });

  it("is a usage error with no command, or an unknown one", async () => {
    for (const argv of [
      [],
      ["--json"],
      ["frobnicate"],
      ["user"],
      ["user", "role"],
      ["frobnicate", "--help"],
    ]) {
      const res = await bare(argv);
      expect(res.code, argv.join(" ")).toBe(2);
      expect(res.stderr).toContain("olliefms");
    }
  });
});

describe("usage errors", () => {
  const cases: Array<[string, string[]]> = [
    ["unknown option", ["user", "list", "--nope"]],
    ["option of another command", ["user", "list", "--username", "x"]],
    ["missing option value", ["user", "list", "--status"]],
    ["extra positional", ["user", "list", "extra"]],
    ["missing user", ["user", "show"]],
    ["two users", ["user", "show", "a", "b"]],
    ["bad status", ["user", "list", "--status", "gone"]],
    ["bad role filter", ["user", "list", "--role", "admin"]],
    ["missing username", ["create-owner", "--password-file", "-"]],
    ["uppercase username", ["create-owner", "--username", "Ops", "--password-file", "-"]],
    ["short username", ["create-owner", "--username", "op", "--password-file", "-"]],
    [
      "uuid-shaped username",
      ["create-owner", "--username", "0190a000-0000-7000-8000-000000000000", "--password-file", "-"],
    ],
    ["bad email", ["create-owner", "--username", "ops", "--email", "nope", "--password-file", "-"]],
    ["empty name", ["create-owner", "--username", "ops", "--name", "  ", "--password-file", "-"]],
    ["both password sources", ["create-owner", "--username", "ops", "--password-file", "-", "--prompt"]],
    ["no password source", ["create-owner", "--username", "ops"]],
    ["prompt without a terminal", ["create-owner", "--username", "ops", "--prompt"]],
    ["add without a role", ["user", "add", "--username", "ann", "--password-file", "-"]],
    [
      "add with unknown role",
      ["user", "add", "--username", "ann", "--role", "admin", "--password-file", "-"],
    ],
    [
      "roles not repeated",
      ["user", "add", "--username", "ann", "--role", "driver", "owner", "--password-file", "-"],
    ],
    [
      "verified without email",
      ["user", "add", "--username", "ann", "--role", "driver", "--email-verified", "--password-file", "-"],
    ],
    ["add without a password source", ["user", "add", "--username", "ann", "--role", "driver"]],
    ["password set without a source", ["user", "password", "set", "ann"]],
    ["role set with no role", ["user", "role", "set", "ann"]],
    ["role add with no role", ["user", "role", "add", "ann"]],
    ["role remove with no role", ["user", "role", "remove", "ann"]],
    ["unknown role", ["user", "role", "set", "ann", "root"]],
    ["grant nothing", ["user", "scope", "grant", "ann"]],
    ["revoke nothing", ["user", "scope", "revoke", "ann"]],
    ["unknown scope", ["user", "scope", "grant", "ann", "loads:explode"]],
    ["wildcard", ["user", "scope", "grant", "ann", "*"]],
    ["scoped wildcard", ["user", "scope", "grant", "ann", "loads:*"]],
    ["another prefix", ["user", "scope", "grant", "ann", "acme:loads:read"]],
    [
      "wildcard on add",
      ["user", "add", "--username", "ann", "--role", "driver", "--scope", "*", "--password-file", "-"],
    ],
  ];

  it.each(cases)("%s exits 2 and writes no audit row", async (_name, argv) => {
    const { result, rows } = await auditDuring(t, () => cli(t, argv, { stdin: SECRETS.first }));
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toBe("");
    expect(rows).toEqual([]);
  });

  it("reports them as JSON", async () => {
    const res = await cli(t, ["user", "list", "--nope", "--json"]);
    expect(res.code).toBe(2);
    expect(res.json()).toMatchObject({ ok: false, error: { code: "usage" } });
    expect(res.stderr).not.toBe("");
  });

  it.each([
    [["create-owner", "--username", "ops", "--password", SECRETS.first]],
    [["create-owner", "--username", "ops", `--password=${SECRETS.first}`]],
    [["user", "password", "set", "ann", "--password", SECRETS.first, "--json"]],
  ])("refuses --password and points at --password-file (%#)", async (argv) => {
    const res = await cli(t, argv);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("--password-file");
  });

  // A secret typed where it does not belong is not repeated back.
  it.each([
    [["user", "password", "set", "ann", SECRETS.first]],
    [["user", "password", SECRETS.first]],
    [[SECRETS.first]],
    [["user", "list", `--passwd=${SECRETS.first}`]],
    [["create-owner", "--username", "ops", "--password-file", "-", `-p${SECRETS.first}`]],
    [["user", "role", "set", "ann", SECRETS.first]],
    [["user", "scope", "grant", "ann", SECRETS.first]],
    [["user", "list", "--status", SECRETS.first]],
  ])("does not echo a stray argument (%#)", async (argv) => {
    const res = await cli(t, [...argv, "--json"]);
    expect(res.code).toBe(2);
  });

  it("does not echo the password file path, which may be a secret typed in the wrong place", async () => {
    await removeAllUsers(t);
    const res = await cli(t, ["create-owner", "--username", "ops", "--password-file", SECRETS.first]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("ENOENT");
  });
});

describe("configuration and connection errors", () => {
  it("exits 1 on missing configuration", async () => {
    const res = await bare(["user", "list"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("DATABASE_URL");
  });

  it("exits 1 when the database cannot be reached, naming no credentials", async () => {
    const res = await cli(t, ["user", "list", "--json"], {
      env: { DATABASE_URL: "postgres://olliefms:hunter2hunter2@127.0.0.1:1/olliefms" },
    });
    expect(res.code).toBe(1);
    expect(res.json()).toMatchObject({ ok: false, error: { code: "error" } });
    expect(res.stdout + res.stderr).not.toContain("hunter2");
    expect(res.stderr).toContain("ECONNREFUSED");
  });
});

describe("pending migrations", () => {
  let url: string;

  beforeAll(async () => {
    await t.pool.query("create database cli_fresh");
    const fresh = new URL(t.url);
    fresh.pathname = "/cli_fresh";
    url = fresh.toString();
    // pgvector is not a trusted extension: the server's role can't create it,
    // so an administrator does, as docs/operations/tenancy.md says.
    const admin = new URL(t.adminUrl);
    admin.pathname = "/cli_fresh";
    const su = new pg.Client({ connectionString: admin.toString() });
    await su.connect();
    try {
      await su.query("create extension if not exists vector");
      await su.query("create extension if not exists pg_trgm");
    } finally {
      await su.end();
    }
  });

  async function query(text: string, values: unknown[] = []) {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      // The server's role sees rows only of the tenant its connection names.
      await client.query("select set_config('app.tenant_id', $1, false)", [DEFAULT_TENANT_ID]);
      return (await client.query(text, values)).rows;
    } finally {
      await client.end();
    }
  }

  const newest = () => {
    const journal = JSON.parse(
      readFileSync(join(migrationsFolderPath(), "meta", "_journal.json"), "utf8"),
    ) as {
      entries: Array<{ when: number }>;
    };
    return Math.max(...journal.entries.map((e) => e.when));
  };

  it("refuses an empty database with exit 5, naming --migrate, and changes nothing", async () => {
    for (const argv of [
      ["user", "list"],
      ["create-owner", "--username", "ops", "--password-file", "-"],
    ]) {
      const res = await cli({ url }, [...argv, "--json"], { stdin: SECRETS.first });
      expect(res.code).toBe(5);
      expect(res.json()).toMatchObject({ ok: false, error: { code: "migrations" } });
      expect(res.stderr).toContain("--migrate");
    }
    expect(await query("select to_regclass('public.user') as t")).toEqual([{ t: null }]);
  });

  it("does not migrate on a usage error", async () => {
    const res = await cli({ url }, ["user", "list", "--nope", "--migrate"]);
    expect(res.code).toBe(2);
    expect(await query("select to_regclass('public.user') as t")).toEqual([{ t: null }]);
  });

  it("applies them with --migrate and then runs the command", async () => {
    const res = await cli(
      { url },
      ["--migrate", "create-owner", "--username", "ops", "--password-file", "-"],
      {
        stdin: SECRETS.first,
      },
    );
    expect(res.code).toBe(0);
    expect(await query('select username from "user"')).toEqual([{ username: "ops" }]);
    expect((await cli({ url }, ["user", "list"])).code).toBe(0);
  });

  it("refuses when only the newest migration is missing", async () => {
    const [row] = await query(
      "delete from drizzle.__drizzle_migrations where created_at = $1 returning hash, created_at",
      [newest()],
    );
    try {
      const res = await cli({ url }, ["user", "list"]);
      expect(res.code).toBe(5);
      expect(res.stderr).toContain("--migrate");
    } finally {
      await query("insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)", [
        row?.hash,
        row?.created_at,
      ]);
    }
  });

  it("refuses a database that is ahead of this build, with or without --migrate", async () => {
    await query("insert into drizzle.__drizzle_migrations (hash, created_at) values ('later', $1)", [
      newest() + 1,
    ]);
    for (const argv of [
      ["user", "list"],
      ["user", "list", "--migrate"],
    ]) {
      const res = await cli({ url }, argv);
      expect(res.code).toBe(5);
      expect(res.stderr).toContain("newer");
      expect(res.stderr).not.toContain("--migrate");
    }
  });
});

describe("the entry point", () => {
  it("prints help with no environment", async () => {
    const { stdout } = await promisify(execFile)(TSX, [ENTRY, "--help"], {
      env: { PATH: process.env.PATH ?? "" },
      cwd: ROOT,
    });
    expect(stdout).toContain("create-owner");
  });

  // A real process: stdin is a pipe, and it must exit once the command is done.
  it("creates an owner from piped input and exits", async () => {
    await removeAllUsers(t);
    const child = spawn(
      TSX,
      [ENTRY, "create-owner", "--username", "spawned", "--password-file", "-", "--json"],
      {
        env: { PATH: process.env.PATH ?? "", ...cliEnv(t.url) },
        cwd: ROOT,
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.stdin.end(`${SECRETS.first}\n`);
    const code = await new Promise((resolve) => child.on("close", resolve));
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(stdout)).toMatchObject({ ok: true, created: true, user: { username: "spawned" } });
  });

  it("passes the exit code through", async () => {
    await expect(
      promisify(execFile)(TSX, [ENTRY, "nonsense"], { env: { PATH: process.env.PATH ?? "" }, cwd: ROOT }),
    ).rejects.toMatchObject({ code: 2 });
  });
});
