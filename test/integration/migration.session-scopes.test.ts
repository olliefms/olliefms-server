import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "../../src/db/client.js";
import { migrationsFolderPath, runMigrations } from "../../src/db/migrate.js";
import { endPool } from "../helpers/db.js";

// The migration that replaces the roles columns with scopes columns.
const TARGET = 14;
// Device sessions are removed by 0021 (migration.device-credentials.test.ts), so
// this file stops before it to see what 0014 left.
const DEVICE_SESSIONS_REMOVED = 21;

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;

// A migrations folder that stops before the given migration.
function migrationsBefore(target: number): string {
  const dir = mkdtempSync(join(tmpdir(), "olliefms-migrations-"));
  cpSync(migrationsFolderPath(), dir, { recursive: true });
  const path = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(path, "utf8")) as { entries: Array<{ idx: number }> };
  journal.entries = journal.entries.filter((entry) => entry.idx < target);
  writeFileSync(path, JSON.stringify(journal));
  return dir;
}

const columns = async (table: string) =>
  (
    await pool.query("select column_name from information_schema.columns where table_name = $1", [table])
  ).rows.map((row: { column_name: string }) => row.column_name);

const USER = "00000000-0000-7000-8000-000000000001";
const NARROWED_DEVICE = "00000000-0000-7000-8000-0000000000d1";
const FULL_DEVICE = "00000000-0000-7000-8000-0000000000d2";
const REVOKED_DEVICE = "00000000-0000-7000-8000-0000000000d3";
const EMPTY_DEVICE = "00000000-0000-7000-8000-0000000000d4";
// Minted by the narrowed device, and by that child. Neither is narrowed itself.
const CHILD_DEVICE = "00000000-0000-7000-8000-0000000000d5";
const GRANDCHILD_DEVICE = "00000000-0000-7000-8000-0000000000d6";
// Minted by the unrestricted device.
const FULL_CHILD_DEVICE = "00000000-0000-7000-8000-0000000000d7";
const REVOKED_AT = "2026-01-02T03:04:05.000Z";

// Who minted each API key and passkey, by name. null is a full session.
const MINTED: Array<[string, string | null]> = [
  ["narrowed", NARROWED_DEVICE],
  ["grandchild", GRANDCHILD_DEVICE],
  ["revoked", REVOKED_DEVICE],
  ["empty", EMPTY_DEVICE],
  ["full-device", FULL_DEVICE],
  ["full-child", FULL_CHILD_DEVICE],
  ["full-session", null],
];
const SURVIVORS = [{ name: "full-child" }, { name: "full-device" }, { name: "full-session" }];

beforeAll(async () => {
  container = await new PostgreSqlContainer("pgvector/pgvector:pg17").start();
  pool = createDb(container.getConnectionUri()).pool;
  await migrateBefore(TARGET);
  expect(await columns("session")).toContain("roles");

  await pool.query(`insert into "user" (id, name, email, roles) values ($1, 'm', 'm@local.invalid', $2)`, [
    USER,
    ["owner", "driver"],
  ]);
  const device = (
    id: string,
    name: string,
    roles: string[] | null,
    revokedAt: string | null = null,
    mintedBy: string | null = null,
  ) =>
    pool.query(
      `insert into device_sessions
         (id, user_id, device_name, platform, secret_hash, roles, revoked_at, minted_by_device_session_id)
       values ($1, $2, $3, 'ios', 'x', $4, $5, $6)`,
      [id, USER, name, roles, revokedAt, mintedBy],
    );
  await device(NARROWED_DEVICE, "narrowed", ["driver"]);
  await device(FULL_DEVICE, "full", null);
  await device(REVOKED_DEVICE, "revoked", ["driver"], REVOKED_AT);
  await device(EMPTY_DEVICE, "empty", []);
  await device(CHILD_DEVICE, "child", null, null, NARROWED_DEVICE);
  await device(GRANDCHILD_DEVICE, "grandchild", null, null, CHILD_DEVICE);
  await device(FULL_CHILD_DEVICE, "full-child", null, null, FULL_DEVICE);
  const session = (token: string, roles: string[] | null, deviceId: string | null = null) =>
    pool.query(
      `insert into session (id, user_id, token, expires_at, updated_at, roles, device_session_id)
       values (gen_random_uuid(), $1, $2, now() + interval '1 day', now(), $3, $4)`,
      [USER, token, roles, deviceId],
    );
  await session("narrowed", ["driver"]);
  await session("empty", []);
  await session("full", null);
  await session("narrowed-device-copy", ["driver"], NARROWED_DEVICE);
  // Not narrowed itself, as a password sign-in under an unlocked caller writes it.
  await session("narrowed-device-full", null, NARROWED_DEVICE);
  await session("revoked-device-full", null, REVOKED_DEVICE);
  await session("empty-device-full", null, EMPTY_DEVICE);
  await session("full-device", null, FULL_DEVICE);
  await session("grandchild-device-full", null, GRANDCHILD_DEVICE);
  await session("full-child-device", null, FULL_CHILD_DEVICE);
  for (const [name, mintedBy] of MINTED) {
    await pool.query(
      `insert into apikey (id, name, reference_id, key, created_at, updated_at, minted_by_device_session_id)
       values (gen_random_uuid(), $1, $2, $1, now(), now(), $3)`,
      [name, USER, mintedBy],
    );
    await pool.query(
      `insert into passkey
         (id, name, public_key, user_id, credential_id, counter, device_type, backed_up, minted_by_device_session_id)
       values (gen_random_uuid(), $1, 'x', $2, $1, 0, 'singleDevice', false, $3)`,
      [name, USER, mintedBy],
    );
  }

  await migrateBefore(DEVICE_SESSIONS_REMOVED);
});

async function migrateBefore(target: number) {
  const before = migrationsBefore(target);
  const saved = process.env.MIGRATIONS_DIR;
  process.env.MIGRATIONS_DIR = before;
  try {
    await runMigrations(pool);
  } finally {
    if (saved === undefined) delete process.env.MIGRATIONS_DIR;
    else process.env.MIGRATIONS_DIR = saved;
    rmSync(before, { recursive: true, force: true });
  }
}

afterAll(async () => {
  await endPool(pool);
  await container.stop();
});

describe("migrating narrowed sessions from roles to scopes", () => {
  it("keeps only the sessions that were never narrowed, by role or by device tree", async () => {
    const { rows } = await pool.query("select token, scopes from session order by token");
    expect(rows).toEqual([
      { token: "full", scopes: null },
      { token: "full-child-device", scopes: null },
      { token: "full-device", scopes: null },
    ]);
  });

  it("revokes every narrowed device session and the devices it minted, and leaves the others", async () => {
    const { rows } = await pool.query("select id, revoked_at, scopes from device_sessions order by id");
    expect(rows).toEqual([
      { id: NARROWED_DEVICE, revoked_at: expect.any(Date), scopes: null },
      { id: FULL_DEVICE, revoked_at: null, scopes: null },
      { id: REVOKED_DEVICE, revoked_at: new Date(REVOKED_AT), scopes: null },
      { id: EMPTY_DEVICE, revoked_at: expect.any(Date), scopes: null },
      { id: CHILD_DEVICE, revoked_at: expect.any(Date), scopes: null },
      { id: GRANDCHILD_DEVICE, revoked_at: expect.any(Date), scopes: null },
      { id: FULL_CHILD_DEVICE, revoked_at: null, scopes: null },
    ]);
  });

  it("deletes each passkey a revoked device minted and keeps the others", async () => {
    const { rows } = await pool.query("select name from passkey order by name");
    expect(rows).toEqual(SURVIVORS);
  });

  it("goes on to drop the apikey table, rows and all", async () => {
    expect((await pool.query("select to_regclass('apikey') as found")).rows).toEqual([{ found: null }]);
  });

  it("drops the session and device roles columns and keeps the user's", async () => {
    expect(await columns("session")).not.toContain("roles");
    expect(await columns("device_sessions")).not.toContain("roles");
    expect((await pool.query(`select roles from "user"`)).rows).toEqual([{ roles: ["owner", "driver"] }]);
  });

  it("adds nullable scopes columns with no default", async () => {
    const { rows } = await pool.query(
      `select table_name, is_nullable, column_default from information_schema.columns
       where column_name = 'scopes' order by table_name`,
    );
    expect(rows).toEqual([
      { table_name: "device_sessions", is_nullable: "YES", column_default: null },
      { table_name: "session", is_nullable: "YES", column_default: null },
    ]);
  });

  it("refuses an empty scopes list on both tables", async () => {
    await expect(pool.query("update session set scopes = '{}'")).rejects.toMatchObject({
      constraint: "session_scopes_not_empty",
    });
    await expect(pool.query("update device_sessions set scopes = '{}'")).rejects.toMatchObject({
      constraint: "device_sessions_scopes_not_empty",
    });
    await pool.query("update session set scopes = '{me:read}' where token = 'full'");
  });
});
