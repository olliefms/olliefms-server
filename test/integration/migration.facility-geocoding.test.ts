import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrationsFolderPath, runMigrations } from "../../src/db/migrate.js";
import { endPool } from "../helpers/db.js";

// Migration 0032 adds geocoding to facilities made before it: coordinates and a
// time zone they had were set by hand, and each facility without coordinates
// gets a geocode job.
const TARGET = 32;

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

beforeAll(async () => {
  container = await new PostgreSqlContainer("pgvector/pgvector:pg17").start();
  pool = new pg.Pool({ connectionString: container.getConnectionUri() });
  await migrate(TARGET);
  await pool.query(
    `insert into principal (id, kind, issuer, subject, status, display_name)
     values ('0190a0a0-0000-7000-8000-000000000001', 'service', 'test', 'seed', 'active', 'seed')`,
  );
  const insert = (id: string, lat: number | null, lng: number | null, timezone: string | null) =>
    pool.query(
      `insert into facility (id, name, address_line1, city, state, lat, lng, timezone, created_by)
       values ($1, 'F', '1 Main St', 'Memphis', 'TN', $2, $3, $4, '0190a0a0-0000-7000-8000-000000000001')`,
      [id, lat, lng, timezone],
    );
  await insert("0190a0a0-0000-7000-8000-00000000000a", 35.1, -90.0, "America/Chicago");
  await insert("0190a0a0-0000-7000-8000-00000000000b", null, null, null);
  await migrate();
});
afterAll(async () => {
  if (pool) await endPool(pool);
  await container?.stop();
});

describe("migration 0032", () => {
  it("keeps coordinates and a time zone a facility had as set by hand", async () => {
    expect(
      await rows("select geocode_status, timezone_source from facility where id = $1", [
        "0190a0a0-0000-7000-8000-00000000000a",
      ]),
    ).toEqual([{ geocode_status: "manual", timezone_source: "manual" }]);
  });

  it("queues a geocode for each facility without coordinates", async () => {
    expect(
      await rows("select geocode_status, timezone_source from facility where id = $1", [
        "0190a0a0-0000-7000-8000-00000000000b",
      ]),
    ).toEqual([{ geocode_status: "pending", timezone_source: null }]);
    expect(await rows("select kind, payload, dedupe_key, status, attempts, max_attempts from job")).toEqual([
      {
        kind: "facility.geocode",
        payload: { facilityId: "0190a0a0-0000-7000-8000-00000000000b" },
        dedupe_key: "facility.geocode:0190a0a0-0000-7000-8000-00000000000b",
        status: "queued",
        attempts: 0,
        max_attempts: 10,
      },
    ]);
  });
});
