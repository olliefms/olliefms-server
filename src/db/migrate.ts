import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Db } from "./client.js";

export function migrationsFolderPath(): string {
  return process.env.MIGRATIONS_DIR ?? fileURLToPath(new URL("../drizzle", import.meta.url));
}

export async function runMigrations(db: Db) {
  await migrate(db, { migrationsFolder: migrationsFolderPath() });
}
