import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureInstallId } from "../../src/boot.js";
import { createDb, type Db } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";
import { getSetting } from "../../src/db/schema/settings.js";
import { endPool } from "../helpers/db.js";

let container: StartedPostgreSqlContainer;
beforeAll(async () => {
  container = await new PostgreSqlContainer("pgvector/pgvector:pg17").start();
});
afterAll(async () => {
  await container.stop();
});

async function freshDatabase(name: string) {
  const admin = createDb(container.getConnectionUri());
  await admin.db.execute(sql.raw(`create database ${name}`));
  await endPool(admin.pool);
  const url = new URL(container.getConnectionUri());
  url.pathname = `/${name}`;
  return createDb(url.toString());
}

describe("two instances booting against one database", () => {
  it("both finish migrating an empty database", async () => {
    const a = await freshDatabase("migrate_race");
    const b = createDb(a.pool.options.connectionString as string);
    try {
      const results = await Promise.allSettled([runMigrations(a.pool), runMigrations(b.pool)]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    } finally {
      await endPool(a.pool);
      await endPool(b.pool);
    }
  });

  it("never replaces an install_id once one is stored", async () => {
    const { db, pool } = await freshDatabase("install_race");
    try {
      await runMigrations(pool);
      await recordInstallIdChanges(db);
      const seen = await Promise.all(Array.from({ length: 16 }, () => ensureInstallId(db)));
      const stored = await getSetting<string>(db, "install_id");
      expect(new Set(seen)).toEqual(new Set([stored]));
      const changes = await db.execute(sql`select count(*)::int as n from install_id_changes`);
      expect(changes.rows[0]?.n).toBe(0);
    } finally {
      await endPool(pool);
    }
  });
});

async function recordInstallIdChanges(db: Db) {
  await db.execute(sql`create table install_id_changes (old jsonb, new jsonb)`);
  await db.execute(sql`
    create function record_install_id_change() returns trigger language plpgsql as $$
    begin
      if new.key = 'install_id' and old.value is distinct from new.value then
        insert into install_id_changes values (old.value, new.value);
      end if;
      return new;
    end $$`);
  await db.execute(sql`
    create trigger record_install_id_change before update on settings
    for each row execute function record_install_id_change()`);
}
