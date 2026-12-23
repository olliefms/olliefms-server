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

// Migration 0094 marks the trips whose trailers are only what their truck pulls.
const TARGET = 94;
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
  const id = (n: number) => `0190a0a0-0000-7000-8000-0000000001${String(n).padStart(2, "0")}`;
  const [truck, bare, first, second] = [id(1), id(2), id(3), id(4)];
  for (const t of [truck, bare])
    await pool.query("insert into truck (id, unit_number, created_by) values ($1, $2, $3)", [t, t, PERSON]);
  for (const t of [first, second])
    await pool.query(
      "insert into trailer (id, unit_number, type, created_by) values ($1, $2, 'dry_van', $3)",
      [t, t, PERSON],
    );
  const hitch = (n: number, trailer: string, position: number, dropped: boolean) =>
    pool.query(
      `insert into trailer_hitch (id, truck_id, trailer_id, position, hooked_at, hooked_by, dropped_at, dropped_by)
       values ($1, $2, $3, $4, now(), $5, $6, $7)`,
      [
        id(n),
        truck,
        trailer,
        position,
        PERSON,
        dropped ? new Date(Date.now() + 1000) : null,
        dropped ? PERSON : null,
      ],
    );
  await hitch(11, second, 0, true);
  await hitch(12, first, 0, false);
  const trip = async (n: number, on: string | null, trailers: string[], dispatched = false) => {
    await pool.query(
      `insert into trip (id, trip_number, truck_id, created_by, dispatched_at, dispatched_by)
       values ($1, $2, $3, $4, $5, $6)`,
      [id(n), `T${n}`, on, PERSON, dispatched ? new Date() : null, dispatched ? PERSON : null],
    );
    for (const [position, t] of trailers.entries())
      await pool.query("insert into trip_trailer (trip_id, trailer_id, position) values ($1, $2, $3)", [
        id(n),
        t,
        position,
      ]);
  };
  await trip(21, truck, [first]);
  await trip(22, truck, [second]);
  await trip(23, truck, []);
  await trip(24, bare, []);
  await trip(25, null, []);
  await trip(26, truck, [first], true);
  await asSystem(() => migrate());
}, 180_000);

afterAll(async () => {
  setFallbackTenant(undefined);
  if (pool) await endPool(pool);
  await container?.stop();
});

describe("migration 0094", () => {
  it("lets trips not dispatched with just their truck's trailers follow it", async () => {
    const { rows } = await pool.query(
      "select trip_number, trailers_follow_truck as follows from trip order by 1",
    );
    expect(rows.map((r) => [r.trip_number, r.follows])).toEqual([
      ["T21", true],
      ["T22", false],
      ["T23", false],
      ["T24", true],
      ["T25", false],
      ["T26", false],
    ]);
  });
});
