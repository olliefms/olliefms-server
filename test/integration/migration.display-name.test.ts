import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "../../src/db/client.js";
import { migrationsFolderPath, runMigrations } from "../../src/db/migrate.js";
import { asSystem, DEFAULT_TENANT_ID, runInTenant, setFallbackTenant } from "../../src/tenancy/context.js";
import { asAppRole, endPool } from "../helpers/db.js";

// Migration 0073 shows people by name: a display name that was only the username
// gives way to the name the account holds. One a person chose stays.
const TARGET = 73;
const OTHER = "0190a0a0-0000-7000-8000-0000000000ff";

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

const id = (n: number) => `0190a0a0-0000-7000-8000-0000000000${String(n).padStart(2, "0")}`;

async function account(
  n: number,
  username: string,
  name: string,
  now: { name?: string; label?: string } = {},
) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query(
      `insert into "user" (id, name, email, username, status) values ($1, $2, $3, $4, 'active')`,
      [id(n), now.name ?? name, `${username}@local.invalid`, username],
    );
    await client.query(
      `insert into principal (id, kind, issuer, subject, status, display_name, username, name)
       values ($1, 'user', 'builtin', $2, 'active', $3, $4, $5)`,
      [id(n), id(n), now.label ?? username, username, name],
    );
    await client.query("commit");
  } finally {
    client.release();
  }
}

const external = (n: number, kind: string, label: string, username: string | null, name: string | null) =>
  pool.query(
    `insert into principal (id, kind, issuer, subject, status, display_name, username, name)
     values ($1, $2, 'https://idp.example', $3, 'active', $4, $5, $6)`,
    [id(n), kind, id(n), label, username, name],
  );

beforeAll(async () => {
  container = await new PostgreSqlContainer("pgvector/pgvector:pg17").start();
  // As the server's own role, so row-level security holds while it migrates.
  setFallbackTenant(DEFAULT_TENANT_ID);
  ({ pool } = createDb(await asAppRole(container)));
  await migrate(TARGET);
  await account(1, "bsmith", "Bob Smith");
  await account(2, "owner", "owner");
  // Renamed since: a chosen label stays, whatever the principal's own name says.
  await account(3, "dana", "Dana", { name: "Dana Diaz", label: "Dana Diaz" });
  // Went back to the username on purpose.
  await account(4, "ray", "Raymond", { name: "ray" });
  await external(5, "user", "ann@acme.example", "ann@acme.example", "Ann Lee");
  await external(6, "user", "Front desk", "desk", "Desk");
  await external(7, "user", "lone", "lone", null);
  await external(8, "service", "sync", "sync", "Sync robot");
  // Another company's people too.
  await asSystem(() =>
    pool.query("insert into tenant (id, slug, name) values ($1, 'other', 'Other')", [OTHER]),
  );
  await runInTenant(OTHER, () => external(9, "user", "cy", "cy", "Cy Young"));
  await migrate();
});
afterAll(async () => {
  if (pool) await endPool(pool);
  await container?.stop();
});

describe("migration 0073", () => {
  it("shows people by name, and leaves a label somebody chose", async () => {
    expect(await rows("select display_name from principal order by id")).toEqual(
      ["Bob Smith", "owner", "Dana Diaz", "ray", "Ann Lee", "Front desk", "lone", "sync"].map(
        (display_name) => ({ display_name }),
      ),
    );
    expect(await runInTenant(OTHER, () => rows("select display_name from principal"))).toEqual([
      { display_name: "Cy Young" },
    ]);
  });
});
