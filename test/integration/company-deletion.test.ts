import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { and, desc, eq, like, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { accountingTickHandler } from "../../src/accounting/job.js";
import { loadConfig } from "../../src/config.js";
import { adminAudit, emailMessage, events, tenant } from "../../src/db/schema/index.js";
import { fsBlobStore } from "../../src/documents/blobStore.js";
import type { JobRow } from "../../src/jobs/queue.js";
import { asSystem, DEFAULT_TENANT_ID, runInTenant } from "../../src/tenancy/context.js";
import { beginDeletion, deleteFiles, deleteRows, holdingsOf } from "../../src/tenancy/deletion.js";
import { sendDeletionNotices } from "../../src/tenancy/deletionNotices.js";
import { findTenantBySlug } from "../../src/tenancy/store.js";
import { cli, cliEnv, SECRETS } from "../helpers/cli.js";
import { startTestDb, type TestDb } from "../helpers/db.js";

// Deleting one closed company for good, beside others that must not lose a
// thing (docs/design/closed-companies.md, DC1 to DC10).

const EXPORT = fileURLToPath(new URL("../fixtures/v2-export", import.meta.url));
const DAY = 86_400_000;

let t: TestDb;
let dir: string;
let env: Record<string, string>;
let config: ReturnType<typeof loadConfig>;
const ids: Record<string, string> = {};

const run = (...argv: string[]) => cli(t, argv, { env });
async function ok(...argv: string[]) {
  const r = await cli(t, [...argv, "--json"], { env, stdin: `${SECRETS.first}\n` });
  expect(r.code, r.stderr).toBe(0);
  return r.json();
}
const row = async (slug: string) => {
  const found = await findTenantBySlug(t.db, slug);
  if (!found) throw new Error(`no tenant ${slug}`);
  return found;
};
// As if everything about its closing and deletion had happened days ago: the
// database's own clock is not the test's to move.
const age = (slug: string, days: number) =>
  t.db.execute(sql`
    update tenant set closed_from = closed_from - ${`${days} days`}::interval,
      records_kept_until = records_kept_until - ${`${days} days`}::interval,
      delete_after = delete_after - ${`${days} days`}::interval,
      delete_noticed_at = delete_noticed_at - ${`${days} days`}::interval
    where slug = ${slug}`);
const mails = (slug: string) =>
  runInTenant(ids[slug] ?? "", () =>
    t.db.select().from(emailMessage).where(eq(emailMessage.purpose, "company.deletion")),
  );
const sent = (slug: string, status: "sent" | "failed") =>
  runInTenant(ids[slug] ?? "", () => t.db.update(emailMessage).set({ status }));

async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: t.adminUrl });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

// Every table with a tenant's rows, and a fingerprint of one tenant's in each.
async function fingerprint(id: string): Promise<Record<string, string>> {
  return admin(async (c) => {
    const { rows } = await c.query<{ name: string }>(
      `select format('%I.%I', table_schema, table_name) as name from information_schema.columns
       where column_name = 'tenant_id' order by 1`,
    );
    const out: Record<string, string> = {};
    for (const { name } of rows) {
      const r = await c.query<{ n: string; h: string }>(
        `select count(*) as n, md5(coalesce(string_agg(x::text, '|' order by x::text), '')) as h
         from ${name} x where tenant_id = $1`,
        [id],
      );
      out[name] = Number(r.rows[0]?.n) === 0 ? "none" : `${r.rows[0]?.n} ${r.rows[0]?.h}`;
    }
    return out;
  });
}

// A row in every table that has none of the tenant's yet, whatever it says: the
// checks are off, since what matters is that each table lets go of it.
async function fillEveryTable(id: string): Promise<void> {
  const has = await fingerprint(id);
  await admin(async (c) => {
    await c.query("set session_replication_role = replica");
    for (const [name, held] of Object.entries(has)) {
      if (held !== "none") continue;
      const cols = await c.query<{ col: string; type: string }>(
        `select a.attname as col, format_type(a.atttypid, null) as type
         from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
         where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped and a.attnotnull
           and d.oid is null and a.attidentity = '' and a.attname <> 'tenant_id'`,
        [name],
      );
      const checks = await c.query<{ conname: string }>(
        "select conname from pg_constraint where contype = 'c' and conrelid = $1::regclass",
        [name],
      );
      for (const k of checks.rows) await c.query(`alter table ${name} drop constraint "${k.conname}"`);
      const value = (type: string) => {
        if (type === "uuid") return randomUUID();
        if (type.endsWith("[]")) return "{}";
        if (/json/.test(type)) return "{}";
        if (/time|date/.test(type)) return "2026-01-01";
        if (/int|numeric|double|real/.test(type)) return "1";
        if (type === "boolean") return "true";
        return "x";
      };
      const names = ["tenant_id", ...cols.rows.map((r) => `"${r.col}"`)];
      const values = [id, ...cols.rows.map((r) => value(r.type))];
      await c.query(
        `insert into ${name} (${names.join()}) values (${values.map((_, i) => `$${i + 1}`).join()})`,
        values,
      );
    }
  });
}

const filesOf = (id: string) =>
  runInTenant(id, async () => {
    const out: string[] = [];
    for await (const f of fsBlobStore(join(dir, "store")).list()) out.push(f.sha256);
    return out.sort();
  });

async function company(slug: string) {
  const made = await ok(
    "tenant",
    "create",
    slug,
    "--name",
    `Fleet ${slug}`,
    "--base-url",
    `https://${slug}.test`,
  );
  ids[slug] = String(made.id);
  await ok(
    ...["create-owner", "--tenant", slug, "--username", "olive", "--email", `olive@${slug}.example`],
    ...["--password-file", "-"],
  );
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "olliefms-deletion-"));
  t = await startTestDb();
  env = {
    DOCUMENT_STORE_PATH: join(dir, "store"),
    EMAIL_PROVIDER: "log",
    EMAIL_FROM: "no-reply@fleet.test",
    ACCOUNT_URL: "https://billing.test/?company={tenant}",
  };
  config = loadConfig(cliEnv(t.url, env));
  // A module's table: its rows are the company's too.
  await t.pool.query(`create schema mod_extra;
    create table mod_extra.thing (tenant_id uuid not null references public.tenant(id), what text)`);
  for (const slug of ["acme", "other"]) {
    await company(slug);
    await ok("v2", "import", EXPORT, "--pay-from", "all", "--tenant", slug);
    await t.pool.query("insert into mod_extra.thing values ($1, 'a')", [ids[slug]]);
  }
  await ok("v2", "import", EXPORT, "--pay-from", "all");
  for (const id of [ids.acme, ids.other, DEFAULT_TENANT_ID])
    await runInTenant(id ?? "", () =>
      t.db
        .insert(events)
        .values({ type: "load.created", entityKind: "load", entityId: "x", actorKind: "system" }),
    );
  await accountingTickHandler(t.db).run({}, {} as JobRow);
}, 120_000);
afterAll(async () => {
  await t?.stop();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  if ((await row("acme")).deletedAt === null) {
    await ok("tenant", "reopen", "acme");
    await runInTenant(ids.acme ?? "", () => t.db.delete(emailMessage));
  }
});
afterEach(() => vi.restoreAllMocks());

const until = (days: number) => new Date(Date.now() + days * DAY).toISOString();

describe("scheduling a deletion", () => {
  it("takes a closed company and a time far enough ahead", async () => {
    const schedule = (...more: string[]) =>
      run("tenant", "deletion", "schedule", "acme", "--reason", ...more);
    expect((await schedule("requested")).stderr).toContain("close it first");
    await ok("tenant", "close", "acme", "--reason", "canceled", "--from", until(3));
    expect((await schedule("requested")).stderr).toContain("close it first");
    await ok("tenant", "close", "acme", "--reason", "canceled");
    expect((await schedule("year-over")).stderr).toContain("how long its records are kept");
    expect((await schedule("requested", "--after", until(2))).stderr).toContain("cannot be deleted before");
    expect((await schedule("someone-said-so")).code).toBe(2);
    expect((await row("acme")).deleteAfter).toBeNull();

    const kept = until(365);
    await ok("tenant", "close", "acme", "--reason", "canceled", "--records-kept-until", kept);
    expect((await schedule("year-over", "--after", until(300))).stderr).toContain("cannot be deleted before");
    const done = await ok("tenant", "deletion", "schedule", "acme", "--reason", "year-over");
    expect(done.closing.deletion).toEqual({ after: kept, reason: "year-over" });
    expect((await run("tenant", "deletion", "schedule", "default", "--reason", "requested")).code).not.toBe(
      0,
    );
  });

  it("is called off by hand, by opening the company and by closing it on other terms", async () => {
    const planned = async () => {
      await ok("tenant", "close", "acme", "--reason", "canceled");
      await ok("tenant", "deletion", "schedule", "acme", "--reason", "requested");
      expect((await row("acme")).deleteAfter).not.toBeNull();
    };
    await planned();
    // The same terms once more change nothing.
    await ok("tenant", "close", "acme", "--reason", "canceled");
    expect((await row("acme")).deleteAfter).not.toBeNull();
    await ok("tenant", "close", "acme", "--reason", "unpaid");
    expect((await row("acme")).deleteAfter).toBeNull();
    await planned();
    await ok("tenant", "deletion", "cancel", "acme");
    expect((await row("acme")).deleteAfter).toBeNull();
    await planned();
    await ok("tenant", "reopen", "acme");
    expect(await row("acme")).toMatchObject({ deleteAfter: null, deleteReason: null, closedFrom: null });
  });
});

describe("the warnings", () => {
  it("go to the owners two weeks before and three days before, once each", async () => {
    await ok("tenant", "close", "acme", "--reason", "canceled", "--records-kept-until", until(40));
    await ok("tenant", "deletion", "schedule", "acme", "--reason", "year-over");
    expect(await sendDeletionNotices(t.db, config)).toBe(0);
    expect(await sendDeletionNotices(t.db, config, Date.now() + 27 * DAY)).toBe(1);
    expect(await sendDeletionNotices(t.db, config, Date.now() + 27 * DAY)).toBe(0);
    const [first, ...none] = await mails("acme");
    expect(none).toEqual([]);
    expect(first).toMatchObject({ toAddress: "olive@acme.example", status: "queued" });
    expect(first?.bodyText).toContain("This can't be undone.");
    expect(first?.bodyText).toContain("https://billing.test/?company=acme");
    expect(await sendDeletionNotices(t.db, config, Date.now() + 38 * DAY)).toBe(1);
    expect(await sendDeletionNotices(t.db, config, Date.now() + 39 * DAY)).toBe(0);
    expect(await mails("acme")).toHaveLength(2);
    expect(await mails("other")).toEqual([]);
  });

  it("stay unsent, and stand in the way, when no email can go out", async () => {
    await ok("tenant", "close", "acme", "--reason", "canceled");
    await ok("tenant", "deletion", "schedule", "acme", "--reason", "requested");
    const off = loadConfig(cliEnv(t.url, { ...env, EMAIL_PROVIDER: "off" }));
    expect(await sendDeletionNotices(t.db, off)).toBe(0);
    await age("acme", 9);
    const refused = await run("tenant", "delete", "acme", "--confirm", "acme");
    expect(refused.stderr).toContain("not warned by email");
    const day = (n: number) => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);
    const blockers = async (...more: string[]) => (await ok("tenant", "delete", "acme", ...more)).blockers;
    expect(await blockers("--told-on", day(3))).toEqual(["the company was told less than 7 days ago"]);
    expect(await blockers("--told-on", day(30))).toEqual(["the company was told before it closed"]);
    expect(await blockers("--told-on", day(8))).toEqual([]);
  });
});

describe("deleting", () => {
  it("is refused until everything is in place, and a trial run deletes nothing", async () => {
    const attempt = async () => (await run("tenant", "delete", "acme", "--confirm", "acme")).stderr;
    const before = await fingerprint(ids.acme ?? "");
    expect(await attempt()).toContain("not closed");
    await ok("tenant", "close", "acme", "--reason", "canceled");
    expect(await attempt()).toContain("no deletion is scheduled");
    await ok("tenant", "deletion", "schedule", "acme", "--reason", "requested");
    expect(await sendDeletionNotices(t.db, config)).toBe(1);
    expect(await attempt()).toContain("not before");
    await age("acme", 9);
    expect(await attempt()).toContain("no warning by email reached an owner");
    await sent("acme", "failed");
    expect(await attempt()).toContain("no warning by email reached an owner");
    await sent("acme", "sent");
    expect((await run("tenant", "delete", "acme", "--confirm", "other")).code).toBe(2);
    expect((await run("tenant", "delete", "default", "--confirm", "default")).code).not.toBe(0);

    const trial = await ok("tenant", "delete", "acme");
    expect(trial).toMatchObject({ dryRun: true, blockers: [] });
    expect(trial.files).toBe((await filesOf(ids.acme ?? "")).length);
    expect(trial.files).toBeGreaterThan(0);
    expect(trial.tables).toContainEqual({ table: "mod_extra.thing", rows: 1 });
    expect(await row("acme")).toMatchObject({ deletedAt: null, name: "Fleet acme" });
    const after = await fingerprint(ids.acme ?? "");
    for (const name of ["public.load", "public.document", "public.ledger_entry", "public.user"])
      expect(after[name], name).toBe(before[name]);
  });

  it("the append-only tables let go of a deleted company's rows only", async () => {
    const id = ids.acme ?? "";
    await fillEveryTable(id);
    for (const table of ["events", "ledger_line", "ledger_entry", "admin_audit"])
      await expect(
        runInTenant(id, () => t.pool.query(`delete from ${table} where tenant_id = $1`, [id])),
        table,
      ).rejects.toThrow("append-only");
    await expect(deleteRows(t.db, id)).rejects.toThrow("not being deleted");
    // The database itself refuses to call an open company deleted.
    await expect(t.pool.query("update tenant set deleted_at = now() where id = $1", [id])).rejects.toThrow(
      "tenant_delete_scheduled",
    );
    await expect(deleteRows(t.db, DEFAULT_TENANT_ID)).rejects.toThrow("default tenant");
    await expect(deleteFiles(fsBlobStore(join(dir, "store")), DEFAULT_TENANT_ID)).rejects.toThrow(
      "default tenant",
    );
    await expect(holdingsOf(t.db, fsBlobStore(join(dir, "store")), DEFAULT_TENANT_ID)).rejects.toThrow(
      "default tenant",
    );
  });

  it("takes every row and file of the company, and nothing of anyone else's", async () => {
    const [acme = "", other = ""] = [ids.acme, ids.other];
    await ok("tenant", "close", "acme", "--reason", "canceled");
    await ok("tenant", "deletion", "schedule", "acme", "--reason", "requested");
    await sendDeletionNotices(t.db, config);
    await sent("acme", "sent");
    await age("acme", 9);
    await fillEveryTable(acme);
    const full = await fingerprint(acme);
    expect(Object.entries(full).filter(([, held]) => held === "none")).toEqual([]);
    const others = async () => ({
      other: await fingerprint(other),
      otherFiles: await filesOf(other),
      defaults: await fingerprint(DEFAULT_TENANT_ID),
      defaultFiles: await filesOf(DEFAULT_TENANT_ID),
    });
    const before = await others();
    expect(before.otherFiles.length).toBeGreaterThan(0);
    expect(before.defaultFiles.length).toBeGreaterThan(0);

    // A store that fails half way: what is left is taken by the next run.
    const stopped = await t.db.transaction(async (tx) => {
      const [locked] = await tx.select().from(tenant).where(eq(tenant.id, acme)).for("update");
      if (!locked) throw new Error("gone");
      await beginDeletion(tx, locked);
      return locked.id;
    });
    const store = fsBlobStore(join(dir, "store"));
    const broken = { ...store, delete: () => Promise.reject(new Error("store is down")) };
    await deleteRows(t.db, stopped);
    await expect(deleteFiles(broken, stopped)).rejects.toThrow("store is down");
    expect((await row("acme")).deletionFinishedAt).toBeNull();

    const done = await ok("tenant", "delete", "acme", "--confirm", "acme");
    expect(done.files).toBeGreaterThan(0);
    expect(Object.values(await fingerprint(acme)).filter((held) => held !== "none")).toEqual([]);
    expect(await filesOf(acme)).toEqual([]);
    expect(await others()).toEqual(before);

    // What stays: the slug, taken, and the record of the deletion.
    const left = await row("acme");
    expect(left).toMatchObject({ name: "(deleted)", baseUrl: null, deleteReason: "requested" });
    expect(left.deletionFinishedAt).not.toBeNull();
    const audit = await asSystem(() =>
      t.db
        .select()
        .from(adminAudit)
        .where(and(like(adminAudit.command, "tenant delete%"), eq(adminAudit.target, "acme")))
        .orderBy(desc(adminAudit.id))
        .limit(2),
    );
    expect(audit.map((a) => [a.command, a.result])).toEqual([
      ["tenant delete finish", "ok"],
      ["tenant delete", "ok"],
    ]);
    expect(audit[0]?.detail).toMatchObject({ slug: "acme", files: done.files });
    expect(audit[1]?.detail).toMatchObject({ reason: "requested", again: true });
  }, 60_000);

  it("nothing brings a deleted company back", async () => {
    for (const argv of [
      ["tenant", "reopen", "acme"],
      ["tenant", "suspend", "acme"],
      ["tenant", "close", "acme", "--reason", "paused"],
      ["tenant", "deletion", "cancel", "acme"],
      ["user", "list", "--tenant", "acme"],
    ])
      expect((await run(...argv)).stderr, argv.join(" ")).toContain("was deleted");
    expect((await run("tenant", "create", "acme", "--name", "New")).stderr).toContain("has that slug");
    const list = await ok("tenant", "list");
    expect(list.tenants).toContainEqual(expect.objectContaining({ slug: "acme", status: "deleted" }));
  });
});
