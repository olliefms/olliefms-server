import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type pg from "pg";
import { asSystem } from "../tenancy/context.js";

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
  // Its migrations table is its own bookkeeping, not tenant data.
  const bad = await unscopedTables(client, m.schema, [MODULE_MIGRATIONS_TABLE]);
  if (bad.length) {
    throw new Error(
      `module schema ${m.schema}: ${bad.join(", ")} must have tenant_id and row-level security ` +
        "(docs/operations/modules.md, Tenancy)",
    );
  }
}

// System work: a migration that moves data sees every tenant's rows.
// Tables of the instance itself, which have no tenant_id and no row-level
// security: the tenant list and the instance's own settings.
export const INSTANCE_TABLES = ["tenant", "settings", "rate_limit_bucket", "ifta_rate"] as const;

// Every table in the schema that is not tenant-scoped as migration 0046 scopes
// the core's: tenant_id, row-level security enabled and forced, and a policy.
// Boot fails on a module table listed here (docs/operations/modules.md); a test
// holds the core's tables to the same rule.
export async function unscopedTables(
  client: Pick<pg.PoolClient, "query">,
  schema: string,
  except: readonly string[] = [],
): Promise<string[]> {
  const { rows } = await client.query<{ name: string }>(
    `select c.relname as name
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1 and c.relkind in ('r', 'p')
        and c.relname <> all($2::text[])
        and not (
          c.relrowsecurity and c.relforcerowsecurity
          and exists (select 1 from pg_attribute a
                       where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)
          and exists (select 1 from pg_policy p where p.polrelid = c.oid)
        )
      order by 1`,
    [schema, [...except]],
  );
  return rows.map((r) => r.name);
}

export async function runMigrations(pool: pg.Pool, modules: readonly ModuleMigrations[] = []) {
  const client = await asSystem(() => pool.connect());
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
