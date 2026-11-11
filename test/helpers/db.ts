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

export async function startTestDb(): Promise<TestDb> {
  const container = await new PostgreSqlContainer("pgvector/pgvector:pg17").start();
  const url = container.getConnectionUri();
  const { db, pool } = createDb(url);
  await runMigrations(pool);
  return {
    db,
    pool,
    url,
    container,
    stop: async () => {
      await endPool(pool);
      await container.stop();
    },
  };
}
