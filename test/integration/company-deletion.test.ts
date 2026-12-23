import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { and, desc, eq, like, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { accountingTickHandler } from "../../src/accounting/job.js";
import { loadConfig } from "../../src/config.js";
import { adminAudit, emailMessage, events, job, tenant } from "../../src/db/schema/index.js";
import { fsBlobStore } from "../../src/documents/blobStore.js";
import { sendQueuedEmail } from "../../src/email/send.js";
import { EmailSendError, type EmailTransport } from "../../src/email/transport.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { claim, enqueue, type JobRow } from "../../src/jobs/queue.js";
import { asSystem, currentTenantId, DEFAULT_TENANT_ID, runInTenant } from "../../src/tenancy/context.js";
import { beginDeletion, deleteFiles, deleteRows, holdingsOf, jobsDone } from "../../src/tenancy/deletion.js";
import { sendDeletionNotices } from "../../src/tenancy/deletionNotices.js";
import { findTenantBySlug } from "../../src/tenancy/store.js";
import { cli, cliEnv, SECRETS } from "../helpers/cli.js";
import { startTestDb, type TestDb } from "../helpers/db.js";

// Deleting one closed company for good, beside others that must not lose a
// thing (docs/design/closed-companies.md, DC1 to DC10).

const EXPORT = fileURLToPath(new URL("../fixtures/v2-export", import.meta.url));
const DAY = 86_400_000;
// Tips, factors' notices, corrections of pay and a demo's trucks: a few of each.
const FEW_ROWS = [
  "demo_truck.trip_id",
  "facility_tip.trip_id",
  "facility_tip_vote.trip_id",
  "factor_notice.document_id",
  "factor_notice.release_document_id",
  "pay_adjustment.corrects_settlement_id",
];

let t: TestDb;
let dir: string;
let env: Record<string, string>;
let config: ReturnType<typeof loadConfig>;
let builtin: ReturnType<typeof createBuiltinAccounts>;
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
      delete_noticed_at = delete_noticed_at - ${`${days} days`}::interval,
      delete_warned_at = delete_warned_at - ${`${days} days`}::interval
    where slug = ${slug}`);
const mails = (slug: string) =>
  runInTenant(ids[slug] ?? "", () =>
    t.db.select().from(emailMessage).where(eq(emailMessage.purpose, "company.deletion")),
  );
// Runs what email.send does for each warning that waits.
const deliver = async (slug: string, refusal?: EmailSendError) => {
  const to: string[] = [];
  const transport: EmailTransport = {
    kind: "log",
    send: async (m) => {
      if (refusal) throw refusal;
      to.push(m.to);
      return { response: "250 ok" };
    },
  };
  for (const m of await mails(slug))
    if (m.status === "queued")
      await runInTenant(ids[slug] ?? "", () =>
        sendQueuedEmail(t.db, { config, serverTransport: async () => transport }, m.id, 1),
      );
  return to;
};
const warnNow = (now?: number) => sendDeletionNotices(t.db, { config, builtin }, now);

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
  builtin = createBuiltinAccounts({ db: t.db, config });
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
    expect(await warnNow()).toBe(0);
    expect(await warnNow(Date.now() + 27 * DAY)).toBe(1);
    expect(await warnNow(Date.now() + 27 * DAY)).toBe(0);
    const [first, ...none] = await mails("acme");
    expect(none).toEqual([]);
    expect(first).toMatchObject({ toAddress: "olive@acme.example", status: "queued" });
    expect(first?.bodyText).toContain("This can't be undone.");
    expect(first?.bodyText).toContain("https://billing.test/?company=acme");
    expect(await warnNow(Date.now() + 38 * DAY)).toBe(1);
    expect(await warnNow(Date.now() + 39 * DAY)).toBe(0);
    expect(await mails("acme")).toHaveLength(2);
    expect(await mails("other")).toEqual([]);
  });

  it("stay unsent, and stand in the way, when no email can go out", async () => {
    await ok("tenant", "close", "acme", "--reason", "canceled");
    await ok("tenant", "deletion", "schedule", "acme", "--reason", "requested");
    const off = loadConfig(cliEnv(t.url, { ...env, EMAIL_PROVIDER: "off" }));
    expect(await sendDeletionNotices(t.db, { config: off, builtin })).toBe(0);
    await age("acme", 9);
    const refused = await run("tenant", "delete", "acme", "--confirm", "acme");
    expect(refused.stderr).toContain("no warning by email went out");
    const day = (n: number) => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);
    const blockers = async (...more: string[]) => (await ok("tenant", "delete", "acme", ...more)).blockers;
    expect(await blockers("--told-on", day(3))).toEqual(["the company was told less than 7 days ago"]);
    expect(await blockers("--told-on", day(30))).toEqual(["the company was told before it closed"]);
    expect(await blockers("--told-on", day(8))).toEqual([]);
  });
});

describe("a warning", () => {
  const planned = async (slug = "acme") => {
    await ok("tenant", "close", slug, "--reason", "canceled");
    await ok("tenant", "deletion", "schedule", slug, "--reason", "requested");
  };

  it("is not sent once the company is open again, nor for another plan", async () => {
    await planned();
    expect(await warnNow()).toBe(1);
    await ok("tenant", "reopen", "acme");
    expect(await deliver("acme")).toEqual([]);
    expect((await mails("acme")).map((m) => m.status)).toEqual(["cancelled"]);
    await planned();
    expect(await deliver("acme")).toEqual([]);
    expect((await row("acme")).deleteWarnedAt).toBeNull();
  });

  it("that comes late moves the day, so that a week is left", async () => {
    await planned();
    await age("acme", 30);
    expect(await warnNow()).toBe(1);
    const { deleteAfter } = await row("acme");
    expect(deleteAfter?.getTime()).toBeGreaterThan(Date.now() + 6.9 * DAY);
    const told = deleteAfter?.toLocaleDateString("en-US", {
      timeZone: "UTC",
      year: "numeric",
      month: "long",
      day: "numeric",
    });
    expect((await mails("acme"))[0]?.subject).toContain(`from ${told}`);
  });

  it("for one company does not depend on another's", async () => {
    await planned("acme");
    await planned("other");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const half = {
      ownerAddresses: async (db: Parameters<typeof builtin.ownerAddresses>[0]) => {
        if (currentTenantId() === ids.acme) throw new Error("boom");
        return builtin.ownerAddresses(db);
      },
    };
    expect(await sendDeletionNotices(t.db, { config, builtin: half })).toBe(1);
    expect(error).toHaveBeenCalledOnce();
    expect((await mails("other")).map((m) => m.toAddress)).toEqual(["olive@other.example"]);
    expect((await row("acme")).deleteNoticedAt).toBeNull();
    await ok("tenant", "reopen", "other");
    await runInTenant(ids.other ?? "", async () => {
      await t.db.delete(emailMessage);
      await t.db.delete(job);
    });
  });
});

describe("the tables", () => {
  // Deleting a row makes the database look for others that name it. Without an
  // index that is a read of the whole table, everyone's rows, each time.
  it("that name rows there are many of have an index to find them by", async () => {
    const many = [
      "load",
      "load_stop",
      "trip",
      "trip_stop",
      "document",
      "invoice",
      "invoice_rendition",
      "ledger_entry",
      "driver_hours",
      "check_call",
      "expense",
      "settlement",
      "payment",
      "bank_line",
    ];
    const { rows } = await t.pool.query<{ what: string }>(
      `select conrelid::regclass || '.' || a.attname as what
       from pg_constraint c join pg_attribute a
         on a.attrelid = c.conrelid and a.attnum = any(c.conkey) and a.attname <> 'tenant_id'
       where contype = 'f' and confrelid::regclass::text = any($1) and not exists (
         select 1 from pg_index i where i.indrelid = c.conrelid and i.indkey[0] = a.attnum)
       order by 1`,
      [many],
    );
    expect(rows.map((r) => r.what)).toEqual(FEW_ROWS);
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
    expect(await warnNow()).toBe(1);
    expect(await attempt()).toContain("not before");
    await age("acme", 9);
    expect(await attempt()).toContain("no warning by email went out");
    await deliver("acme", new EmailSendError("no such mailbox", true, false));
    expect(await attempt()).toContain("no warning by email went out");
    // The log of it is pruned after a while: still no warning.
    await runInTenant(ids.acme ?? "", () => t.db.delete(emailMessage));
    expect(await attempt()).toContain("no warning by email went out");
    // The reminder got through: the week counts from then.
    expect(await warnNow()).toBe(1);
    expect(await deliver("acme")).toEqual(["olive@acme.example"]);
    expect(await attempt()).toContain("warned less than 7 days ago");
    await age("acme", 7);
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
    await warnNow();
    expect(await deliver("acme")).toEqual(["olive@acme.example"]);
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
    const broken = { ...store, wipe: () => Promise.reject(new Error("store is down")) };
    await expect(deleteFiles(broken, stopped)).rejects.toThrow("store is down");
    // It shows, and none of its jobs is started any more.
    const seen = await ok("tenant", "list");
    expect(seen.tenants).toContainEqual(expect.objectContaining({ slug: "acme", status: "deleting" }));
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    await warnNow(Date.now() + DAY);
    expect(warned.mock.calls.flat().join()).toContain("tenant acme: its deletion was begun and not finished");
    await runInTenant(acme, () => enqueue(t.db, { kind: "email.send", payload: {}, maxAttempts: 1 }));
    const claimed = await claim(t.db, ["email.send"], "test", 1_000);
    expect(claimed).toBeUndefined();
    // One that was running when it began is waited for.
    await admin((c) =>
      c.query(
        "update job set status = 'running', locked_until = now() + interval '1 minute', locked_by = 'x' where tenant_id = $1",
        [acme],
      ),
    );
    await expect(jobsDone(t.db, acme, 0)).rejects.toThrow("still running");
    await admin((c) => c.query("update job set locked_until = now() where tenant_id = $1", [acme]));
    // The wrong store, and a file a crash left half written.
    const lost = await cli(t, ["tenant", "delete", "acme", "--confirm", "acme"], {
      env: { ...env, DOCUMENT_STORE_PATH: join(dir, "elsewhere") },
    });
    expect(lost.stderr).toContain("not in the document store");
    writeFileSync(join(dir, "store", "t", acme, "half.tmp"), "a page");

    const done = await ok("tenant", "delete", "acme", "--confirm", "acme");
    expect(done.files).toBeGreaterThan(0);
    expect(Object.values(await fingerprint(acme)).filter((held) => held !== "none")).toEqual([]);
    expect(existsSync(join(dir, "store", "t", acme))).toBe(false);
    expect(await others()).toEqual(before);

    // What stays: the slug, taken, and the record of the deletion.
    const left = await row("acme");
    expect(left).toMatchObject({
      name: "(deleted)",
      baseUrl: "https://acme.test",
      deleteReason: "requested",
    });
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
    const taken = await run("tenant", "create", "new", "--name", "New", "--base-url", "https://acme.test");
    expect(taken.stderr).toContain("already uses that host name");
    const list = await ok("tenant", "list");
    expect(list.tenants).toContainEqual(expect.objectContaining({ slug: "acme", status: "deleted" }));
  });
});
