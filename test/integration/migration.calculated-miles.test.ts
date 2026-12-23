import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "../../src/db/client.js";
import { migrationsFolderPath, runMigrations } from "../../src/db/migrate.js";
import { asSystem, DEFAULT_TENANT_ID, setFallbackTenant } from "../../src/tenancy/context.js";
import { asAppRole, endPool } from "../helpers/db.js";

// Migration 0089 lets miles be filled in, but not on a trip delivered before it.
const TARGET = 89;
const PERSON = "0190a0a0-0000-7000-8000-000000000001";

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

beforeAll(async () => {
  container = await new PostgreSqlContainer("pgvector/pgvector:pg17").start();
  pool = createDb(await asAppRole(container)).pool;
  await migrate(TARGET);
  setFallbackTenant(DEFAULT_TENANT_ID);
  await pool.query(
    `insert into principal (id, kind, issuer, subject, status, display_name, username, name)
     values ($1, 'user', 'https://idp.example', 'a', 'active', 'A', 'a', 'A')`,
    [PERSON],
  );
  const trip = (n: number, loaded: number | null, deadhead: number | null, delivered: boolean) =>
    pool.query(
      `insert into trip (id, trip_number, loaded_miles, deadhead_miles, created_by, dispatched_at, dispatched_by,
         started_at, delivered_at)
       values ($1, $2, $3, $4, $5, now(), $5, $6, $6)`,
      [
        `0190a0a0-0000-7000-8000-0000000001${String(n).padStart(2, "0")}`,
        `T${n}`,
        loaded,
        deadhead,
        PERSON,
        delivered ? new Date() : null,
      ],
    );
  await trip(1, null, 10, true);
  await trip(2, 500, null, true);
  await trip(3, null, null, false);
  await asSystem(() => migrate());
}, 180_000);

afterAll(async () => {
  setFallbackTenant(undefined);
  if (pool) await endPool(pool);
  await container?.stop();
});

describe("migration 0089", () => {
  it("leaves the empty miles of a trip already delivered for a person", async () => {
    const { rows } = await pool.query(
      `select trip_number, loaded_miles_source as loaded, deadhead_miles_source as deadhead from trip order by 1`,
    );
    expect(rows).toEqual([
      { trip_number: "T1", loaded: "entered", deadhead: null },
      { trip_number: "T2", loaded: null, deadhead: "entered" },
      { trip_number: "T3", loaded: null, deadhead: null },
    ]);
  });
});
