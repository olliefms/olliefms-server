import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { createDb, type Db } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";
import { DEFAULT_TENANT_ID, setFallbackTenant } from "../../src/tenancy/context.js";

export type TestDb = {
  db: Db;
  pool: pg.Pool;
  url: string;
  // The container's superuser, for the few tests that need what the server's
  // role may not do (session_replication_role). Row-level security does not
  // hold for it.
  adminUrl: string;
  container: StartedPostgreSqlContainer;
  stop(): Promise<void>;
};

// pool.end() resolves once every client has been asked to close, not once its
// socket has closed. Stopping the container before then sends those clients a
// shutdown error (57P01) after the pool has detached its error handler, which
// fails the run as an unhandled error. The pool emits "remove" after a client's
// socket closes, so wait for one per open client.
export async function endPool(pool: pg.Pool): Promise<void> {
  let open = pool.totalCount;
  const closed = new Promise<void>((resolve) => {
    if (open === 0) return resolve();
    pool.on("remove", () => {
      if (--open <= 0) resolve();
    });
  });
  await pool.end();
  await closed;
}

// The role the server runs as in tests: it owns the schema (so migrations run
// as it) but is no superuser and has no BYPASSRLS, so row-level security holds
// for every test, as on a hosted server (docs/operations/tenancy.md). The
// extensions need a superuser, so they are made first.
export const APP_ROLE = "olliefms_app";

export async function asAppRole(container: StartedPostgreSqlContainer): Promise<string> {
  const admin = new pg.Client({ connectionString: container.getConnectionUri() });
  await admin.connect();
  try {
    const database = container.getDatabase();
    await admin.query("create extension if not exists vector");
    await admin.query("create extension if not exists pg_trgm");
    await admin.query(
      `create role ${APP_ROLE} login password '${APP_ROLE}' nosuperuser nobypassrls createdb`,
    );
    await admin.query(`alter database "${database}" owner to ${APP_ROLE}`);
    await admin.query(`alter schema public owner to ${APP_ROLE}`);
  } finally {
    await admin.end();
  }
  const url = new URL(container.getConnectionUri());
  url.username = APP_ROLE;
  url.password = APP_ROLE;
  return url.toString();
}

export async function startTestDb(): Promise<TestDb> {
  const container = await new PostgreSqlContainer("pgvector/pgvector:pg17").start();
  const url = await asAppRole(container);
  // Tests call stores directly, outside any request: they work as the default
  // tenant, as a single-tenant server does.
  setFallbackTenant(DEFAULT_TENANT_ID);
  const { db, pool } = createDb(url);
  await runMigrations(pool);
  return {
    db,
    pool,
    url,
    adminUrl: container.getConnectionUri(),
    container,
    stop: async () => {
      await endPool(pool);
      await container.stop();
    },
  };
}
