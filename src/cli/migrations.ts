import { readFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { MODULE_MIGRATIONS_TABLE, type ModuleMigrations, migrationsFolderPath } from "../db/migrate.js";

export type SchemaState = "current" | "pending" | "ahead";

// drizzle records each applied migration's journal time in created_at, and its
// migrator applies the entries later than the newest one recorded.
async function stateOf(pool: pg.Pool, folder: string, table: string): Promise<SchemaState> {
  const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as {
    entries: Array<{ when: number }>;
  };
  const known = journal.entries.map((entry) => entry.when);
  const found = await pool.query<{ found: string | null }>("select to_regclass($1)::text as found", [table]);
  if (!found.rows[0]?.found) return known.length ? "pending" : "current";
  const applied = await pool.query<{ latest: string | null }>(
    `select max(created_at) as latest from ${table}`,
  );
  const latest = applied.rows[0]?.latest;
  if (latest === null || latest === undefined) return known.length ? "pending" : "current";
  if (Number(latest) > Math.max(...known)) return "ahead";
  return known.some((when) => when > Number(latest)) ? "pending" : "current";
}

// The core's migrations, then each module's: ahead if any is ahead, else
// pending if any is pending.
export async function schemaState(
  pool: pg.Pool,
  modules: readonly ModuleMigrations[] = [],
): Promise<SchemaState> {
  const states = [await stateOf(pool, migrationsFolderPath(), "drizzle.__drizzle_migrations")];
  for (const m of modules) {
    states.push(await stateOf(pool, m.folder, `"${m.schema}"."${MODULE_MIGRATIONS_TABLE}"`));
  }
  if (states.includes("ahead")) return "ahead";
  return states.includes("pending") ? "pending" : "current";
}
