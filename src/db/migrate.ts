import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type pg from "pg";

// drizzle's migrator takes no lock. Two instances booting on one database
// would both apply the same pending migration and one would fail.
export const MIGRATION_LOCK = 0x6f6c6c69656d;

export function migrationsFolderPath(): string {
  return process.env.MIGRATIONS_DIR ?? fileURLToPath(new URL("../drizzle", import.meta.url));
}

// The lock and the migrations share one connection, so the session lock is
// held for exactly as long as the migrations run and needs no second client.
// A connection that failed is destroyed, which also drops its session lock.
// A module's migrations (docs/operations/modules.md): its own folder, applied
// in its own schema and recorded there, after the core's.
export type ModuleMigrations = { schema: string; folder: string };

export const MODULE_MIGRATIONS_TABLE = "__migrations";

// A module's tables land in its schema: search_path names it first, for the
// migrations of that module only.
async function migrateModule(client: pg.PoolClient, m: ModuleMigrations) {
  const schema = `"${m.schema}"`;
  await client.query(`create schema if not exists ${schema}`);
  await client.query(`set search_path to ${schema}, public`);
  try {
    await migrate(drizzle(client), {
      migrationsFolder: m.folder,
      migrationsSchema: m.schema,
      migrationsTable: MODULE_MIGRATIONS_TABLE,
    });
  } finally {
    await client.query("reset search_path");
  }
}

export async function runMigrations(pool: pg.Pool, modules: readonly ModuleMigrations[] = []) {
  const client = await pool.connect();
  let failed: Error | undefined;
  try {
    await client.query("select pg_advisory_lock($1::bigint)", [MIGRATION_LOCK]);
    await migrate(drizzle(client), { migrationsFolder: migrationsFolderPath() });
    for (const m of modules) await migrateModule(client, m);
    await client.query("select pg_advisory_unlock($1::bigint)", [MIGRATION_LOCK]);
  } catch (err) {
    failed = err instanceof Error ? err : new Error(String(err));
    throw err;
  } finally {
    client.release(failed);
  }
}
