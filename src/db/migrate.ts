import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import type { Db } from "./client.js";

// drizzle's migrator takes no lock. Two instances booting on one database
// would both apply the same pending migration and one would fail.
export const MIGRATION_LOCK = 0x6f6c6c69656d;

export function migrationsFolderPath(): string {
  return process.env.MIGRATIONS_DIR ?? fileURLToPath(new URL("../drizzle", import.meta.url));
}

// The lock and the migrations share one connection, so the session lock is
// held for exactly as long as the migrations run and needs no second client.
export async function runMigrations(db: Db) {
  const pool = (db as Db & { $client?: unknown }).$client;
  if (!(pool instanceof pg.Pool)) throw new Error("runMigrations needs a database created by createDb");
  const client = await pool.connect();
  try {
    await client.query("select pg_advisory_lock($1::bigint)", [MIGRATION_LOCK]);
    try {
      await migrate(drizzle(client), { migrationsFolder: migrationsFolderPath() });
    } finally {
      await client.query("select pg_advisory_unlock($1::bigint)", [MIGRATION_LOCK]);
    }
  } finally {
    client.release();
  }
}
