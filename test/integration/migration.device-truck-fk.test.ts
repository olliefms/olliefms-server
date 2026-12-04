import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrationsFolderPath, runMigrations } from "../../src/db/migrate.js";
import { endPool } from "../helpers/db.js";

// Migration 0034 makes device.truck_id a foreign key to truck. Devices enrolled
// before it could name any uuid, so each truck id no truck has gets a stand-in
// truck: active while one of its devices is unrevoked, archived otherwise.
const TARGET = 34;

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;

async function migrate(before?: number) {
  const saved = process.env.MIGRATIONS_DIR;
  let dir: string | undefined;
  if (before !== undefined) {
    dir = mkdtempSync(join(tmpdir(), "olliefms-migrations-"));
    cpSync(migrationsFolderPath(), dir, { recursive: true });
    const path = join(dir, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(path, "utf8")) as { entries: Array<{ idx: number }> };
    journal.entries = journal.entries.filter((entry) => entry.idx < before);
    writeFileSync(path, JSON.stringify(journal));
    process.env.MIGRATIONS_DIR = dir;
  }
  try {
    await runMigrations(pool);
  } finally {
    if (saved === undefined) delete process.env.MIGRATIONS_DIR;
    else process.env.MIGRATIONS_DIR = saved;
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

const rows = async <T>(query: string, params: unknown[] = []) =>
  (await pool.query(query, params)).rows as T[];

const id = (n: number) => `0190a0a0-0000-7000-8000-${String(n).padStart(12, "0")}`;
const FIRST = id(1);
const SECOND = id(2);
// A truck that exists, one id with a live device, one with only revoked ones.
const REAL = id(100);
const LIVE = id(101);
const GONE = id(102);

async function principal(pid: string, kind: string) {
  await pool.query(
    `insert into principal (id, kind, issuer, subject, status, display_name)
     values ($1, $2, $3, $4, 'active', 'p')`,
    [pid, kind, kind === "device" ? "device" : "test", pid],
  );
}

async function device(n: number, truckId: string, enrolledBy: string, createdAt: string, revoked: boolean) {
  await principal(id(n), "device");
  await pool.query(
    `insert into device (id, truck_id, name, secret_hash, scopes, enrolled_by, created_at, revoked_at)
     values ($1, $2, 'tablet', 'x', '{olliefms:positions:write:self}', $3, $4, $5)`,
    [id(n), truckId, enrolledBy, createdAt, revoked ? createdAt : null],
  );
}

beforeAll(async () => {
  container = await new PostgreSqlContainer("pgvector/pgvector:pg17").start();
  pool = new pg.Pool({ connectionString: container.getConnectionUri() });
  await migrate(TARGET);
  await principal(FIRST, "service");
  await principal(SECOND, "service");
  await pool.query(`insert into truck (id, unit_number, created_by) values ($1, '101', $2)`, [REAL, FIRST]);
  await device(10, REAL, FIRST, "2026-01-01T00:00:00Z", false);
  await device(11, LIVE, SECOND, "2026-02-01T00:00:00Z", true);
  await device(12, LIVE, FIRST, "2026-03-01T00:00:00Z", false);
  await device(13, GONE, SECOND, "2026-04-01T00:00:00Z", true);
  await migrate();
});
afterAll(async () => {
  if (pool) await endPool(pool);
  await container?.stop();
});

describe("migration 0034", () => {
  it("leaves a truck that exists as it was", async () => {
    expect(await rows("select unit_number, notes, archived_at from truck where id = $1", [REAL])).toEqual([
      { unit_number: "101", notes: null, archived_at: null },
    ]);
  });

  it("gives each missing truck id a stand-in truck, made by its first device's enroller", async () => {
    const made = await rows<Record<string, unknown>>(
      `select id, unit_number, created_by, created_at, archived_at is not null as archived, notes
       from truck where id <> $1 order by id`,
      [REAL],
    );
    expect(made).toEqual([
      {
        id: LIVE,
        unit_number: `unknown-${LIVE}`,
        created_by: SECOND,
        created_at: new Date("2026-02-01T00:00:00Z"),
        archived: false,
        notes: expect.stringMatching(/^Created by migration 0034/),
      },
      {
        id: GONE,
        unit_number: `unknown-${GONE}`,
        created_by: SECOND,
        created_at: new Date("2026-04-01T00:00:00Z"),
        archived: true,
        notes: expect.stringMatching(/^Created by migration 0034/),
      },
    ]);
  });

  it("keeps every device, and the foreign key now refuses a missing truck", async () => {
    expect(await rows("select count(*)::int as n from device")).toEqual([{ n: 4 }]);
    await expect(
      pool.query("update device set truck_id = $1 where id = $2", [id(999), id(10)]),
    ).rejects.toMatchObject({ code: "23503" });
  });
});
