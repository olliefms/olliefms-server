import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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

  it("steps aside for whoever is using a table, and migrates once it is free", async () => {
    const { pool } = await freshDatabase("migrate_busy");
    const quiet = vi.spyOn(console, "log").mockImplementation(() => {});
    const reader = await pool.connect();
    try {
      await runMigrations(pool);
      // As if the newest migration were still to come: it changes a table.
      await pool.query("create table busy (n int)");
      const folder = mkdtempSync(join(tmpdir(), "migrations-"));
      mkdirSync(join(folder, "meta"));
      const entry = { idx: 0, version: "7", when: Date.now(), tag: "0000_change", breakpoints: true };
      writeFileSync(join(folder, "meta/_journal.json"), JSON.stringify({ entries: [entry] }));
      writeFileSync(join(folder, "0000_change.sql"), "alter table busy add column more int");
      vi.stubEnv("MIGRATIONS_DIR", folder);
      await reader.query("begin");
      await reader.query("select * from busy");

      const waits = { lockWaitMs: 100, pauseMs: 200 };
      await expect(runMigrations(pool, [], { ...waits, tries: 2 })).rejects.toThrow();
      const migrated = runMigrations(pool, [], waits);
      await sleep(500);
      // Between tries nobody waits behind the change.
      const started = Date.now();
      await pool.query("select * from busy");
      expect(Date.now() - started).toBeLessThan(400);
      await reader.query("commit");
      await migrated;
      await pool.query("select more from busy");
      const { rows } = await pool.query<{ lock_timeout: string }>("show lock_timeout");
      expect(rows[0]?.lock_timeout).toBe("0");
    } finally {
      quiet.mockRestore();
      vi.unstubAllEnvs();
      reader.release();
      await endPool(pool);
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
