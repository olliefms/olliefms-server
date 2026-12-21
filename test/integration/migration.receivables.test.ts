import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrationsFolderPath, runMigrations } from "../../src/db/migrate.js";
import { endPool } from "../helpers/db.js";

// Migration 0059 gives each invoice a stored balance (decision RC4) and turns
// each invoice recorded as paid into a payment applied in full (a shortcut
// payment, so DELETE /v1/invoices/{id}/payment still takes it off).
const TARGET = 59;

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
const PAID = id(30);
const OWED = id(31);
const VOIDED = id(32);

async function addInvoice(iid: string, num: string, state: "paid" | "owed" | "void") {
  await pool.query(
    `insert into invoice (id, invoice_number, customer_id, invoiced_on, due_on, bill_to_name, total, created_by,
       paid_on, paid_at, paid_by, voided_at, voided_by, void_reason)
     values ($1, $2, $3, '2026-06-01', '2026-07-01', 'Acme', 1050.25, $4, $5, $6, $7, $8, $9, $10)`,
    [
      iid,
      num,
      CUSTOMER,
      WHO,
      state === "paid" ? "2026-06-20" : null,
      state === "paid" ? "2026-06-21T15:00:00Z" : null,
      state === "paid" ? WHO : null,
      state === "void" ? "2026-06-02T00:00:00Z" : null,
      state === "void" ? WHO : null,
      state === "void" ? "x" : null,
    ],
  );
}

beforeAll(async () => {
  container = await new PostgreSqlContainer("pgvector/pgvector:pg17").start();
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
  await addInvoice(PAID, "1001", "paid");
  await addInvoice(OWED, "1002", "owed");
  await addInvoice(VOIDED, "1003", "void");
  await migrate();
});
afterAll(async () => {
  if (pool) await endPool(pool);
  await container?.stop();
});

describe("migration 0059", () => {
  it("stores each invoice's balance, and its status follows", async () => {
    expect(await rows("select id, balance::text, status, paid_on::text from invoice order by id")).toEqual([
      { id: PAID, balance: "0.00", status: "paid", paid_on: "2026-06-20" },
      { id: OWED, balance: "1050.25", status: "issued", paid_on: null },
      { id: VOIDED, balance: "1050.25", status: "void", paid_on: null },
    ]);
  });

  it("turns a paid invoice into one shortcut payment applied in full", async () => {
    const pays = await rows<Record<string, unknown>>(
      `select p.id, p.customer_id, p.method, p.received_on::text, p.amount::text, p.shortcut, p.created_by,
         p.created_at = '2026-06-21T15:00:00Z'::timestamptz as dated, p.tenant_id is not null as tenant
       from payment p`,
    );
    expect(pays).toHaveLength(1);
    expect(pays[0]).toMatchObject({
      customer_id: CUSTOMER,
      method: "other",
      received_on: "2026-06-20",
      amount: "1050.25",
      shortcut: true,
      created_by: WHO,
      dated: true,
      tenant: true,
    });
    // A version 7 id, from the time it was recorded.
    expect(String(pays[0]?.id)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(
      await rows(
        "select payment_id, invoice_id, amount::text, applied_on::text, reversed_at from payment_application",
      ),
    ).toEqual([
      {
        payment_id: pays[0]?.id,
        invoice_id: PAID,
        amount: "1050.25",
        applied_on: "2026-06-20",
        reversed_at: null,
      },
    ]);
  });
});
