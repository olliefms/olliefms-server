import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { createDb, type Db } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";

export type TestDb = {
  db: Db;
  pool: pg.Pool;
  url: string;
  container: StartedPostgreSqlContainer;
  stop(): Promise<void>;
};

export async function startTestDb(): Promise<TestDb> {
  const container = await new PostgreSqlContainer("pgvector/pgvector:pg17").start();
  const url = container.getConnectionUri();
  const { db, pool } = createDb(url);
  await runMigrations(db);
  return {
    db,
    pool,
    url,
    container,
    stop: async () => {
      await pool.end();
      await container.stop();
    },
  };
}
