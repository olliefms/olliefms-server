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

// Migration 0095 notes which accounts were ever set up, so a company from
// before it can't be opened with an owner invitation.
const TARGET = 95;
const OTHER_TENANT = "0190a0a0-0000-7000-8000-0000000000aa";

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
  const id = (n: number) => `0190a0a0-0000-7000-8000-0000000001${String(n).padStart(2, "0")}`;
  const person = async (n: number, name: string, seen: boolean) => {
    await pool.query(
      `with p as (insert into principal (id, kind, issuer, subject, status, display_name, username, name, last_seen_at)
         values ($1::uuid, 'user', 'https://idp.example', $2::text, 'active', $2::text, $2::text, $2::text, $3)
         returning id)
       insert into "user" (id, name, email, username)
       select id, $2::text, $2::text || '@fleet.test', $2::text from p`,
      [id(n), name, seen ? new Date() : null],
    );
  };
  const password = (n: number, value: string | null) =>
    pool.query(
      `insert into account (id, account_id, provider_id, user_id, password, updated_at)
       values (gen_random_uuid(), $1::uuid::text, 'credential', $1::uuid, $2, now())`,
      [id(n), value],
    );
  await person(1, "password", false);
  await password(1, "hash");
  await person(2, "passkey", false);
  await pool.query(
    `insert into passkey (id, public_key, user_id, credential_id, counter, device_type, backed_up)
     values (gen_random_uuid(), 'k', $1, 'c', 0, 'singleDevice', false)`,
    [id(2)],
  );
  await person(3, "seen", true);
  await person(4, "invited", false);
  await password(4, null);
  // Another company's people are looked at too.
  await asSystem(() =>
    pool.query("insert into tenant (id, slug, name) values ($1, 'other', 'Other')", [OTHER_TENANT]),
  );
  await runInTenant(OTHER_TENANT, async () => {
    await person(5, "elsewhere", false);
    await password(5, "hash");
  });
  await asSystem(() => migrate());
}, 180_000);

afterAll(async () => {
  setFallbackTenant(undefined);
  if (pool) await endPool(pool);
  await container?.stop();
});

describe("migration 0095", () => {
  const setUp = async () => {
    const { rows } = await asSystem(() =>
      pool.query(`select name from "user" where set_up_at is not null order by 1`),
    );
    return rows.map((r) => r.name);
  };

  it("counts an account with a credential, or one that was used, as set up", async () => {
    expect(await setUp()).toEqual(["elsewhere", "passkey", "password", "seen"]);
  });

  it("counts one from its first password on, whatever happens to it later", async () => {
    await pool.query(`update account set password = 'hash' where password is null`);
    expect(await setUp()).toContain("invited");
    await pool.query("delete from account");
    expect(await setUp()).toContain("invited");
  });
});
