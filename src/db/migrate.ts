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
export async function runMigrations(pool: pg.Pool) {
  const client = await pool.connect();
  let failed: Error | undefined;
  try {
    await client.query("select pg_advisory_lock($1::bigint)", [MIGRATION_LOCK]);
    await migrate(drizzle(client), { migrationsFolder: migrationsFolderPath() });
    await client.query("select pg_advisory_unlock($1::bigint)", [MIGRATION_LOCK]);
  } catch (err) {
    failed = err instanceof Error ? err : new Error(String(err));
    throw err;
  } finally {
    client.release(failed);
  }
}
