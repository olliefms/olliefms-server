import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrationsFolderPath, runMigrations } from "../../src/db/migrate.js";
import { endPool } from "../helpers/db.js";

// Migration 0040 moves invoicing off the load row onto invoice records, and
// customers' single billing email into invoice_emails. Every load invoiced
// before it gets an invoice: its number (made unique, or made up from the load
// number when it had none), its date, due that day, the customer's billing
// details and the load's lines.
const TARGET = 40;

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
const NUMBERED = id(20);
const UNNUMBERED = id(21);
const SAME_NUMBER = id(22);
const TONU = id(23);
const OPEN = id(24);

async function addLoad(
  lid: string,
  num: string,
  invoice: { number: string | null; at: string; on: string } | null,
  tonu = false,
) {
  await pool.query(
    `insert into load (id, load_number, customer_id, kind, created_by, cancelled_at, cancelled_by, cancel_reason,
       invoiced_at, invoiced_by, invoice_number, invoiced_on)
     values ($1, $2, $3, 'administrative', $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      lid,
      num,
      CUSTOMER,
      WHO,
      tonu ? "2026-03-01T00:00:00Z" : null,
      tonu ? WHO : null,
      tonu ? "tonu" : null,
      invoice?.at ?? null,
      invoice ? WHO : null,
      invoice?.number ?? null,
      invoice?.on ?? null,
    ],
  );
  await pool.query(
    `insert into load_rate_item (id, load_id, position, type, description, amount) values
       (gen_random_uuid(), $1, 1, $2, 'Fee', 1000.25), (gen_random_uuid(), $1, 2, 'detention', null, 50)`,
    [lid, tonu ? "tonu" : "other"],
  );
}

beforeAll(async () => {
  container = await new PostgreSqlContainer("pgvector/pgvector:pg17").start();
  pool = new pg.Pool({ connectionString: container.getConnectionUri() });
  await migrate(TARGET);
  await pool.query(
    `insert into principal (id, kind, issuer, subject, status, display_name) values ($1, 'service', 'test', $2, 'active', 'p')`,
    [WHO, WHO],
  );
  await pool.query(
    `insert into customer (id, name, billing_line1, billing_city, billing_state, billing_country, billing_email, created_by)
     values ($1, 'Acme Freight', '1 Main', 'Memphis', 'TN', 'US', 'AP@Acme.example', $2)`,
    [CUSTOMER, WHO],
  );
  await addLoad(NUMBERED, "L-1", { number: "1001", at: "2026-01-05T15:00:00Z", on: "2026-01-05" });
  await addLoad(UNNUMBERED, "L-2", { number: null, at: "2026-02-05T15:00:00Z", on: "2026-02-05" });
  await addLoad(SAME_NUMBER, "L-3", { number: "1001", at: "2026-02-06T15:00:00Z", on: "2026-02-06" });
  await addLoad(TONU, "L-4", { number: "1002", at: "2026-03-02T15:00:00Z", on: "2026-03-02" }, true);
  await addLoad(OPEN, "L-5", null);
  await migrate();
});
afterAll(async () => {
  if (pool) await endPool(pool);
  await container?.stop();
});

describe("migration 0040", () => {
  it("moves the billing email into invoice_emails, lowercased", async () => {
    expect(await rows("select invoice_emails from customer")).toEqual([
      { invoice_emails: ["ap@acme.example"] },
    ]);
  });

  it("gives every invoiced load an invoice with a unique number, its lines and the bill-to", async () => {
    const made = await rows<Record<string, unknown>>(
      `select l.load_number, l.status, i.invoice_number, i.invoiced_on::text, i.due_on::text, i.total::text,
         i.bill_to_name, i.bill_to_city, i.bill_to_emails, i.status as invoice_status, i.created_by, i.created_at,
         (select count(*)::int from invoice_line x where x.invoice_id = i.id) as lines
       from load l join invoice i on i.id = l.invoice_id order by l.load_number`,
    );
    const common = {
      status: "invoiced",
      total: "1050.25",
      bill_to_name: "Acme Freight",
      bill_to_city: "Memphis",
      bill_to_emails: ["ap@acme.example"],
      invoice_status: "issued",
      created_by: WHO,
      lines: 2,
    };
    expect(made).toEqual([
      {
        ...common,
        load_number: "L-1",
        invoice_number: "1001",
        invoiced_on: "2026-01-05",
        due_on: "2026-01-05",
        created_at: new Date("2026-01-05T15:00:00Z"),
      },
      {
        ...common,
        load_number: "L-2",
        invoice_number: "INV-L-2",
        invoiced_on: "2026-02-05",
        due_on: "2026-02-05",
        created_at: new Date("2026-02-05T15:00:00Z"),
      },
      {
        ...common,
        load_number: "L-3",
        invoice_number: "1001-2",
        invoiced_on: "2026-02-06",
        due_on: "2026-02-06",
        created_at: new Date("2026-02-06T15:00:00Z"),
      },
      {
        ...common,
        load_number: "L-4",
        invoice_number: "1002",
        invoiced_on: "2026-03-02",
        due_on: "2026-03-02",
        created_at: new Date("2026-03-02T15:00:00Z"),
      },
    ]);
  });

  it("leaves a load not invoiced open, and ids order by when invoices were made", async () => {
    expect(await rows("select status, invoice_id from load where id = $1", [OPEN])).toEqual([
      { status: "open", invoice_id: null },
    ]);
    const order = await rows<{ load_number: string }>(
      "select l.load_number from invoice i join invoice_load il on il.invoice_id = i.id join load l on l.id = il.load_id order by i.id",
    );
    expect(order.map((r) => r.load_number)).toEqual(["L-1", "L-2", "L-3", "L-4"]);
  });

  it("keeps load_status_idx", async () => {
    expect(await rows("select indexname from pg_indexes where indexname = 'load_status_idx'")).toEqual([
      { indexname: "load_status_idx" },
    ]);
  });
});
