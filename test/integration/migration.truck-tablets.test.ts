import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDb } from "../../src/db/client.js";
import { migrationsFolderPath, runMigrations } from "../../src/db/migrate.js";
import { asSystem, DEFAULT_TENANT_ID, runInTenant, setFallbackTenant } from "../../src/tenancy/context.js";
import { asAppRole, endPool } from "../helpers/db.js";

// Migration 0087 drops the scopes stored with a tablet. A truck whose live
// tablet could do something the company default leaves off keeps it as the
// truck's own choice; a revoked tablet leaves nothing.
const TARGET = 87;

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

const id = (n: number) => `0190a0a0-0000-7000-8000-${String(n).padStart(12, "0")}`;
const OFFICE = id(1);
const OTHER = id(9000);

async function principal(pid: string, kind: string) {
  await pool.query(
    `insert into principal (id, kind, issuer, subject, status, display_name)
     values ($1, $2, $3, $4, 'active', 'p')`,
    [pid, kind, kind === "device" ? "device" : "test", pid],
  );
}
async function truck(n: number, by = OFFICE) {
  await pool.query(`insert into truck (id, unit_number, created_by) values ($1, $2, $3)`, [
    id(n),
    String(n),
    by,
  ]);
}
async function device(n: number, truckId: string, scopes: string[], revoked = false, by = OFFICE) {
  await principal(id(n), "device");
  await pool.query(
    `insert into device (id, truck_id, name, secret_hash, scopes, enrolled_by, revoked_at)
     values ($1, $2, 'tablet', 'x', $3, $4, $5)`,
    [id(n), truckId, scopes, by, revoked ? "2026-01-01T00:00:00Z" : null],
  );
}

const OLD = ["me:read", "positions:write:self", "trips:read:self"];

beforeAll(async () => {
  container = await new PostgreSqlContainer("pgvector/pgvector:pg17").start();
  // As the server's own role, so row-level security holds while it migrates.
  setFallbackTenant(DEFAULT_TENANT_ID);
  ({ pool } = createDb(await asAppRole(container)));
  await migrate(TARGET);
  await principal(OFFICE, "service");
  for (const n of [100, 101, 102, 103]) await truck(n);
  // Two tablets in one truck add up.
  await device(10, id(100), [...OLD, "maintenance:write:self"]);
  await device(11, id(100), [...OLD, "blobs:read:self", "blobs:write:self"]);
  await device(12, id(101), OLD);
  await device(13, id(102), [...OLD, "scale-tickets:write:self"], true);
  await device(14, id(103), [
    ...OLD,
    "maintenance:write:self",
    "scale-tickets:write:self",
    "blobs:write:self",
  ]);
  // Another company's truck too.
  await asSystem(() =>
    pool.query("insert into tenant (id, slug, name) values ($1, 'other', 'Other')", [OTHER]),
  );
  await runInTenant(OTHER, async () => {
    await principal(id(2), "service");
    await truck(200, id(2));
    await device(20, id(200), [...OLD, "maintenance:write:self"], false, id(2));
  });
  await migrate();
});
afterAll(async () => {
  await endPool(pool);
  await container?.stop();
});

it("keeps what each truck's live tablets could do", async () => {
  const { rows } = await pool.query("select truck_id, settings from truck_tablet order by truck_id");
  expect(rows).toEqual([
    { truck_id: id(100), settings: { defects: true, photos: true } },
    { truck_id: id(103), settings: { defects: true, photos: true, scaleTickets: true } },
  ]);
});

it("keeps another company's as its own", async () => {
  const { rows } = await runInTenant(OTHER, () => pool.query("select truck_id, settings from truck_tablet"));
  expect(rows).toEqual([{ truck_id: id(200), settings: { defects: true } }]);
});

it("keeps every tablet and its secret, and stores no scopes", async () => {
  const { rows } = await pool.query("select id, secret_hash from device order by id");
  expect(rows.map((r) => [r.id, r.secret_hash])).toEqual([10, 11, 12, 13, 14].map((n) => [id(n), "x"]));
  const columns = await pool.query(
    "select 1 from information_schema.columns where table_name = 'device' and column_name = 'scopes'",
  );
  expect(columns.rowCount).toBe(0);
});
