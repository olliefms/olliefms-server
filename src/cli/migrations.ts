import { readFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { migrationsFolderPath } from "../db/migrate.js";

export type SchemaState = "current" | "pending" | "ahead";

// drizzle records each applied migration's journal time in created_at, and its
// migrator applies the entries later than the newest one recorded.
export async function schemaState(pool: pg.Pool): Promise<SchemaState> {
  const journal = JSON.parse(readFileSync(join(migrationsFolderPath(), "meta", "_journal.json"), "utf8")) as {
    entries: Array<{ when: number }>;
  };
  const known = journal.entries.map((entry) => entry.when);
  const table = await pool.query<{ found: string | null }>(
    "select to_regclass('drizzle.__drizzle_migrations')::text as found",
  );
  if (!table.rows[0]?.found) return "pending";
  const applied = await pool.query<{ latest: string | null }>(
    "select max(created_at) as latest from drizzle.__drizzle_migrations",
  );
  const latest = applied.rows[0]?.latest;
  if (latest === null || latest === undefined) return "pending";
  if (Number(latest) > Math.max(...known)) return "ahead";
  return known.some((when) => when > Number(latest)) ? "pending" : "current";
}
