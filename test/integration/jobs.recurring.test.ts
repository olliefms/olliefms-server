import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { queueAccountingTick } from "../../src/accounting/job.js";
import { jobHandlers } from "../../src/boot.js";
import { loadConfig } from "../../src/config.js";
import { queueAppsPrune } from "../../src/core/auth/companyAppsPrune.js";
import { createDb, surviveDrops } from "../../src/db/client.js";
import { driver, iftaProfile, job, principal, terminal } from "../../src/db/schema/index.js";
import { queueDemoDrive, queueDemoSweep } from "../../src/demo/jobs.js";
import { queueAccessPrune } from "../../src/documents/prune.js";
import { queueEmailPrune } from "../../src/email/send.js";
import { createJobRunner } from "../../src/jobs/runner.js";
import { queueComplianceScan, queueNotificationsPrune } from "../../src/notifications/jobs.js";
import { queuePrune } from "../../src/positions/prune.js";
import { queueRouteTick } from "../../src/routing/job.js";
import { asSystem, DEFAULT_TENANT_ID, runInTenant } from "../../src/tenancy/context.js";
import { queueDeletionNotices } from "../../src/tenancy/deletionNotices.js";
import { createTenant } from "../../src/tenancy/store.js";
import { queueTrackingTick } from "../../src/tracking/updates.js";
import { queueMeasure } from "../../src/usage/measure.js";
import { queueUploadPrune } from "../../src/v2import/jobs.js";
import { startTestDb, type TestDb } from "../helpers/db.js";

// The jobs that repeat for as long as the server runs. Each queues its own
// next run, so one that stopped on an error would stay stopped until a restart.

let t: TestDb;
let config: ReturnType<typeof loadConfig>;
beforeAll(async () => {
  t = await startTestDb();
  config = loadConfig({
    DATABASE_URL: t.url,
    AUTH_SECRET: "x".repeat(40),
    PUBLIC_BASE_URL: "http://localhost:3000",
    RP_ID: "localhost",
    VALHALLA_URL: "http://localhost:8002",
  });
});
afterAll(async () => {
  await t?.stop();
});
beforeEach(async () => {
  await asSystem(() => t.db.delete(job));
});

const quiet = { log() {}, warn() {}, error() {} };
const runnerOf = () => createJobRunner({ db: t.db, handlers: jobHandlers(t.db, config, "test"), log: quiet });
const jobs = (kind: string) => asSystem(() => t.db.select().from(job).where(eq(job.kind, kind)));
const due = () => asSystem(() => t.db.update(job).set({ runAfter: new Date(Date.now() - 1000) }));

const RECURRING = {
  "accounting.tick": queueAccountingTick,
  "auth.company-apps-prune": queueAppsPrune,
  "compliance.scan": queueComplianceScan,
  "demo.drive": queueDemoDrive,
  "demo.sweep": queueDemoSweep,
  "documents.access-prune": queueAccessPrune,
  "email.prune": queueEmailPrune,
  "miles.tick": queueRouteTick,
  "notifications.prune": queueNotificationsPrune,
  "positions.prune": queuePrune,
  "tenancy.deletion-notices": queueDeletionNotices,
  "tracking.tick": queueTrackingTick,
  "usage.measure": queueMeasure,
  "v2.prune": queueUploadPrune,
};

describe("a job that repeats", () => {
  it("is marked recurring, and no other is", () => {
    const marked = jobHandlers(t.db, config, "test").filter((h) => h.recurring);
    // demo.refresh runs in a demo company only, and ends with its code
    // (test/integration/demo-company.test.ts). demo.spares runs with
    // DEMO_VISITOR_URL only (test/integration/demo-visitors.test.ts).
    expect(marked.map((h) => h.kind).sort()).toEqual(
      [...Object.keys(RECURRING), "demo.refresh", "demo.spares"].sort(),
    );
  });

  it.each(Object.entries(RECURRING))("%s runs again after an error, however many", async (kind, queue) => {
    await queue(t.db);
    // The error every one of them can meet: the next run cannot be queued.
    await t.db.execute(sql`create function no_jobs() returns trigger language plpgsql as
      $$ begin raise exception 'the database hiccuped'; end $$`);
    await t.db.execute(
      sql`create trigger no_jobs before insert on job for each row execute function no_jobs()`,
    );
    try {
      for (let i = 1; i <= 7; i++) {
        await due();
        expect(await runnerOf().runOnce()).toBe(true);
        const [only, ...rest] = await jobs(kind);
        expect(rest).toHaveLength(0);
        expect(only).toMatchObject({ status: "queued", attempts: i });
        expect(only?.runAfter.getTime()).toBeGreaterThan(Date.now());
      }
    } finally {
      await t.db.execute(sql`drop trigger no_jobs on job`);
      await t.db.execute(sql`drop function no_jobs()`);
    }
    await due();
    await runnerOf().runOnce();
    const [next, ...rest] = await jobs(kind);
    expect(rest).toHaveLength(0);
    expect(next).toMatchObject({ status: "queued", attempts: 0, lastError: null });
    expect(next?.runAfter.getTime()).toBeGreaterThan(Date.now());
  });
});

describe("the hourly scan", () => {
  it("goes on past a tenant and a check that fail, says which, and runs again next hour", async () => {
    // It is between 6 in the morning and midnight here, so notices go out.
    const zone = new Date().getUTCHours() >= 6 ? "UTC" : "Etc/GMT-10";
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(new Date());
    const inThirtyDays = new Date(Date.parse(day) + 30 * 86_400_000).toISOString().slice(0, 10);
    // The default tenant goes first, with a time zone nothing can read; the
    // second tenant is sound. Both report IFTA, which the scan queues last.
    const good = await asSystem(() => createTenant(t.db, { slug: "good", name: "Good Fleet" }));
    for (const [id, timezone] of [
      [DEFAULT_TENANT_ID, "Not/A_Zone"],
      [good.id, zone],
    ] as const) {
      await runInTenant(id, async () => {
        const [p] = await t.db
          .insert(principal)
          .values({ kind: "user", issuer: "test", subject: `pat-${id}`, displayName: "Pat" })
          .returning();
        const by = { createdBy: p?.id as string, updatedBy: p?.id as string };
        const [home] = await t.db
          .insert(terminal)
          .values({ name: "Home", timezone, isDefault: true, ...by })
          .returning();
        await t.db
          .insert(driver)
          .values({ name: "Dee", terminalId: home?.id as string, licenseExpiresOn: inThirtyDays, ...by });
        await t.db.insert(iftaProfile).values({ baseJurisdiction: "IL", ...by });
      });
    }
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await queueComplianceScan(t.db);
      await runnerOf().runOnce();
      const said = errors.mock.calls.map((c) => String(c[0]));
      expect(said).toContainEqual(
        expect.stringContaining(`compliance.scan: compliance for tenant ${DEFAULT_TENANT_ID}`),
      );
      expect(said.filter((s) => s.includes(good.id))).toEqual([]);
    } finally {
      errors.mockRestore();
    }
    const [next, ...rest] = await jobs("compliance.scan");
    expect(rest).toHaveLength(0);
    expect(next).toMatchObject({ status: "queued", attempts: 0 });
    expect(next?.runAfter.getTime()).toBeGreaterThan(Date.now());
    expect(await jobs("notifications.fanout")).toMatchObject([
      { tenantId: good.id, payload: { type: "compliance.expiring" } },
    ]);
    // The checks after the one that failed still ran, in both.
    expect((await jobs("ifta.distance")).map((j) => j.tenantId).sort()).toEqual(
      [DEFAULT_TENANT_ID, good.id].sort(),
    );
  });
});

it("outlives the database dropping its connections, in use and idle", async () => {
  const { db, pool } = createDb(t.url);
  const dropped: string[] = [];
  surviveDrops(pool, (err) => dropped.push(err.message));
  const kill = (pid: number) => t.pool.query("select pg_terminate_backend($1)", [pid]);
  const pidOf = async (q: Pick<typeof db, "execute">) =>
    Number((await q.execute(sql`select pg_backend_pid() as pid`)).rows[0]?.pid);
  try {
    await expect(
      db.transaction(async (tx) => {
        await kill(await pidOf(tx));
        await tx.execute(sql`select 1`);
      }),
    ).rejects.toThrow();
    expect(await pidOf(db)).toBeGreaterThan(0);
    const before = dropped.length;
    await kill(await pidOf(db));
    await vi.waitFor(() => expect(dropped.length).toBeGreaterThan(before));
    expect(before).toBeGreaterThan(0);
    expect(await pidOf(db)).toBeGreaterThan(0);
  } finally {
    await pool.end();
  }
});
