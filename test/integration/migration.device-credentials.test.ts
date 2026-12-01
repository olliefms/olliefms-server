import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createDb, type Db } from "../../src/db/client.js";
import { migrationsFolderPath, runMigrations } from "../../src/db/migrate.js";
import { createEventBus } from "../../src/events/bus.js";
import { createAuth } from "../../src/idp/betterAuth.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { cliEnv } from "../helpers/cli.js";
import { endPool } from "../helpers/db.js";

// The migration that removes device sessions and adds device credentials.
const TARGET = 21;

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let db: Db;
let app: ReturnType<typeof buildApp>;
let bus: Awaited<ReturnType<typeof createEventBus>>;

function previousMigrations(): string {
  const dir = mkdtempSync(join(tmpdir(), "olliefms-migrations-"));
  cpSync(migrationsFolderPath(), dir, { recursive: true });
  const path = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(path, "utf8")) as { entries: Array<{ idx: number }> };
  journal.entries = journal.entries.filter((entry) => entry.idx < TARGET);
  writeFileSync(path, JSON.stringify(journal));
  return dir;
}

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const USER = id(1);
const DEVICE = id(10);
const CHILD = id(11);
const token = (name: string) => `${name}-${randomBytes(24).toString("base64url")}`;
const tokens = { plain: token("plain"), unlocked: token("unlocked"), child: token("child") };

async function count(query: string, params: unknown[] = []): Promise<number> {
  return (
    (await pool.query<{ n: number }>(`select count(*)::int as n from (${query}) q`, params)).rows[0]?.n ?? -1
  );
}

beforeAll(async () => {
  container = await new PostgreSqlContainer("pgvector/pgvector:pg17").start();
  const created = createDb(container.getConnectionUri());
  pool = created.pool;
  db = created.db;
  const before = previousMigrations();
  const saved = process.env.MIGRATIONS_DIR;
  process.env.MIGRATIONS_DIR = before;
  try {
    await runMigrations(pool);
  } finally {
    if (saved === undefined) delete process.env.MIGRATIONS_DIR;
    else process.env.MIGRATIONS_DIR = saved;
    rmSync(before, { recursive: true, force: true });
  }
  expect((await pool.query("select to_regclass('device_sessions') as found")).rows).toEqual([
    { found: "device_sessions" },
  ]);

  // An owner with every kind of credential the old schema could hold.
  // The principal first: the user's key to it is checked at commit.
  await pool.query(
    `insert into principal (id, kind, issuer, subject, status, display_name)
     values ($1, 'user', 'builtin', $2, 'active', 'ops')`,
    [USER, USER],
  );
  await pool.query(
    `insert into "user" (id, name, email, username, roles, status)
     values ($1, 'Ops', 'ops@example.com', 'ops', '{owner}', 'active')`,
    [USER],
  );
  for (const [device, parent] of [
    [DEVICE, null],
    [CHILD, DEVICE],
  ]) {
    await pool.query(
      `insert into device_sessions (id, user_id, device_name, platform, secret_hash, minted_by_device_session_id)
       values ($1, $2, 'phone', 'ios', $3, $4)`,
      [device, USER, randomBytes(32).toString("hex"), parent],
    );
  }
  const session = (value: string, device: string | null) =>
    pool.query(
      `insert into session (id, user_id, token, expires_at, updated_at, device_session_id)
       values (gen_random_uuid(), $1, $2, now() + interval '30 days', now(), $3)`,
      [USER, value, device],
    );
  await session(tokens.plain, null);
  await session(tokens.unlocked, DEVICE);
  await session(tokens.child, CHILD);
  const passkey = (name: string, device: string | null) =>
    pool.query(
      `insert into passkey (id, name, public_key, user_id, credential_id, counter, device_type, backed_up,
                            minted_by_device_session_id)
       values (gen_random_uuid(), $1, 'pk', $2, $1, 0, 'singleDevice', false, $3)`,
      [name, USER, device],
    );
  await passkey("own", null);
  await passkey("from-device", DEVICE);
  await passkey("from-child", CHILD);
  for (const key of [`dev:${DEVICE}`, `dev:${CHILD}`, "name:ops", "mail:ops@example.com"]) {
    await pool.query(
      `insert into auth_failure (key, failures, next_allowed_at) values ($1, 3, now() + interval '1 minute')`,
      [key],
    );
  }

  await runMigrations(pool);

  const config = loadConfig(cliEnv(container.getConnectionUri()));
  const auth = createAuth(db, config);
  bus = await createEventBus(db, pool);
  app = buildApp({
    db,
    builtin: createBuiltinAccounts({ db, config, auth }),
    config,
    version: "test",
    driverProfileIdFor: async () => null,
    eventBus: bus,
  });
});

afterAll(async () => {
  await bus?.stop();
  await endPool(pool);
  await container.stop();
});

const me = (value: string) => app.request("/v1/me", { headers: { authorization: `Bearer ${value}` } });

describe("removing device sessions", () => {
  it("deletes every session a device unlocked, and nothing else", async () => {
    expect(await count("select token from session")).toBe(1);
    expect((await me(tokens.plain)).status).toBe(200);
    expect((await me(tokens.unlocked)).status).toBe(401);
    expect((await me(tokens.child)).status).toBe(401);
  });

  it("deletes every passkey a device registered, and keeps the user's own", async () => {
    expect((await pool.query("select name from passkey order by name")).rows).toEqual([{ name: "own" }]);
  });

  it("deletes the devices' limiter rows and keeps the sign-in ones", async () => {
    expect((await pool.query("select key from auth_failure order by key")).rows).toEqual([
      { key: "mail:ops@example.com" },
      { key: "name:ops" },
    ]);
  });

  it("drops the table and both provenance columns", async () => {
    expect((await pool.query("select to_regclass('device_sessions') as found")).rows).toEqual([
      { found: null },
    ]);
    const columns = await pool.query(
      `select table_name, column_name from information_schema.columns
       where column_name in ('device_session_id', 'minted_by_device_session_id')`,
    );
    expect(columns.rows).toEqual([]);
  });

  it("adds the device and device credential tables, empty", async () => {
    expect(await count("select * from device")).toBe(0);
    expect(await count("select * from device_credential")).toBe(0);
    expect(await count("select * from principal where kind = 'device'")).toBe(0);
  });

  it("refuses a device row with no scopes", async () => {
    await expect(
      pool.query(
        `insert into device (id, truck_id, name, secret_hash, scopes, enrolled_by)
         values ($1, gen_random_uuid(), 'x', 'h', '{}', $1)`,
        [USER],
      ),
    ).rejects.toThrow(/device_scopes_not_empty/);
  });
});
