import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrationsFolderPath, runMigrations } from "../../src/db/migrate.js";
import { endPool } from "../helpers/db.js";

// Migration 0058 moves an invoice's load into invoice_load (decision RC2) and
// says which load and revenue line each invoice line bills (RC3). A live
// invoice's lines are its load's lines as they stand, matched by position; a
// voided invoice's lines may no longer match, so they name no revenue line.
const TARGET = 58;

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
const WHO = id(1);
const CUSTOMER = id(10);
const LIVE_LOAD = id(20);
const VOID_LOAD = id(21);
const LIVE = id(30);
const VOIDED = id(31);

async function addLoad(lid: string, num: string) {
  await pool.query(
    `insert into load (id, load_number, customer_id, kind, created_by) values ($1, $2, $3, 'administrative', $4)`,
    [lid, num, CUSTOMER, WHO],
  );
  await pool.query(
    `insert into load_rate_item (id, load_id, position, type, description, amount) values
       (gen_random_uuid(), $1, 1, 'other', 'Fee', 1000), (gen_random_uuid(), $1, 2, 'detention', null, 50)`,
    [lid],
  );
}

async function addInvoice(iid: string, lid: string, num: string, voided: boolean) {
  await pool.query(
    `insert into invoice (id, invoice_number, customer_id, load_id, invoiced_on, due_on, bill_to_name, total,
       created_by, voided_at, voided_by, void_reason)
     values ($1, $2, $3, $4, '2026-06-01', '2026-07-01', 'Acme', 1050, $5, $6, $7, $8)`,
    [
      iid,
      num,
      CUSTOMER,
      lid,
      WHO,
      voided ? "2026-06-02T00:00:00Z" : null,
      voided ? WHO : null,
      voided ? "x" : null,
    ],
  );
  await pool.query(
    `insert into invoice_line (invoice_id, id, position, type, description, amount) values
       ($1, gen_random_uuid(), 1, 'other', 'Fee', 1000), ($1, gen_random_uuid(), 2, 'detention', null, 50)`,
    [iid],
  );
  if (!voided) await pool.query("update load set invoice_id = $1 where id = $2", [iid, lid]);
}

beforeAll(async () => {
  container = await new PostgreSqlContainer("pgvector/pgvector:pg17").start();
  // Rows written here belong to the default tenant, as on a single-tenant install.
  pool = new pg.Pool({
    connectionString: container.getConnectionUri(),
    options: "-c app.tenant_id=00000000-0000-0000-0000-000000000001",
  });
  await migrate(TARGET);
  await pool.query(
    `insert into principal (id, kind, issuer, subject, status, display_name) values ($1, 'service', 'test', $2, 'active', 'p')`,
    [WHO, WHO],
  );
  await pool.query(`insert into customer (id, name, created_by) values ($1, 'Acme', $2)`, [CUSTOMER, WHO]);
  await addLoad(LIVE_LOAD, "L-1");
  await addLoad(VOID_LOAD, "L-2");
  await addInvoice(LIVE, LIVE_LOAD, "1001", false);
  await addInvoice(VOIDED, VOID_LOAD, "1002", true);
  await migrate();
});
afterAll(async () => {
  if (pool) await endPool(pool);
  await container?.stop();
});

describe("migration 0058", () => {
  it("links every invoice to its load, as a standard invoice", async () => {
    expect(
      await rows(
        "select invoice_id, load_id, position, tenant_id is not null as tenant from invoice_load order by invoice_id",
      ),
    ).toEqual([
      { invoice_id: LIVE, load_id: LIVE_LOAD, position: 1, tenant: true },
      { invoice_id: VOIDED, load_id: VOID_LOAD, position: 1, tenant: true },
    ]);
    expect(await rows("select kind, supplements_id from invoice order by id")).toEqual([
      { kind: "standard", supplements_id: null },
      { kind: "standard", supplements_id: null },
    ]);
  });

  it("names the load of every line, and the revenue line of a live invoice's lines", async () => {
    const lines = await rows<{ invoice_id: string; load_id: string; billed: string | null }>(
      `select l.invoice_id, l.load_id, r.position::text as billed
       from invoice_line l left join load_rate_item r on r.id = l.rate_item_id
       order by l.invoice_id, l.position`,
    );
    expect(lines).toEqual([
      { invoice_id: LIVE, load_id: LIVE_LOAD, billed: "1" },
      { invoice_id: LIVE, load_id: LIVE_LOAD, billed: "2" },
      { invoice_id: VOIDED, load_id: VOID_LOAD, billed: null },
      { invoice_id: VOIDED, load_id: VOID_LOAD, billed: null },
    ]);
  });

  it("drops invoice.load_id and keeps the load pointing at its live invoice", async () => {
    expect(
      await rows(
        "select column_name from information_schema.columns where table_name = 'invoice' and column_name = 'load_id'",
      ),
    ).toEqual([]);
    expect(await rows("select id, invoice_id from load order by id")).toEqual([
      { id: LIVE_LOAD, invoice_id: LIVE },
      { id: VOID_LOAD, invoice_id: null },
    ]);
  });
});
