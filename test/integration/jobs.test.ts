import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { job } from "../../src/db/schema/index.js";
import {
  claim,
  complete,
  enqueue,
  MAX_RUNNING_PER_GROUP,
  MAX_RUNNING_PER_KEY,
} from "../../src/jobs/queue.js";
import {
  createJobRunner,
  type JobHandler,
  MAX_RETRY_AFTER_MS,
  RetryableJobError,
} from "../../src/jobs/runner.js";
import { startTestDb, type TestDb } from "../helpers/db.js";

let t: TestDb;
beforeAll(async () => {
  t = await startTestDb();
});
afterAll(async () => {
  await t?.stop();
});
beforeEach(async () => {
  await t.db.delete(job);
});

const quiet = { log() {}, warn() {}, error() {} };
const rows = () => t.db.select().from(job).orderBy(job.createdAt);
// Makes every queued job due now, as if its backoff had passed.
const due = () =>
  t.db.execute(sql`update job set run_after = now() - interval '1 second' where status = 'queued'`);

function handler(run: JobHandler["run"], extra: Partial<JobHandler> = {}): JobHandler {
  return {
    kind: "test.job",
    lane: "default",
    maxAttempts: 3,
    backoff: { baseMs: 60_000, capMs: 600_000 },
    run,
    ...extra,
  };
}

describe("the job queue", () => {
  it("keeps one queued job per dedupe key, moved to now with its attempts reset", async () => {
    const later = new Date(Date.now() + 3_600_000);
    await enqueue(t.db, {
      kind: "test.job",
      payload: { n: 1 },
      dedupeKey: "k",
      maxAttempts: 3,
      runAfter: later,
    });
    await t.db.update(job).set({ attempts: 2 });
    await enqueue(t.db, { kind: "test.job", payload: { n: 2 }, dedupeKey: "k", maxAttempts: 3 });
    const [only, ...rest] = await rows();
    expect(rest).toHaveLength(0);
    expect(only).toMatchObject({ payload: { n: 2 }, attempts: 0, status: "queued" });
    expect(only?.runAfter.getTime()).toBeLessThan(later.getTime());
  });

  it("queues beside a running job of the same key, and replaces a failed one", async () => {
    await enqueue(t.db, { kind: "test.job", dedupeKey: "k", maxAttempts: 3 });
    await claim(t.db, ["test.job"], "r1", 60_000);
    await enqueue(t.db, { kind: "test.job", dedupeKey: "k", maxAttempts: 3 });
    expect((await rows()).map((r) => r.status).sort()).toEqual(["queued", "running"]);
    await t.db.update(job).set({ status: "failed", lockedUntil: null }).where(eq(job.status, "running"));
    await t.db.delete(job).where(eq(job.status, "queued"));
    await enqueue(t.db, { kind: "test.job", dedupeKey: "k", maxAttempts: 3 });
    expect((await rows()).map((r) => r.status)).toEqual(["queued"]);
  });

  it("runs two jobs of a key and three of a group at a time, however many claim at once", async () => {
    const add = (group: string, key: string, times: number) =>
      Promise.all(
        Array.from({ length: times }, () =>
          enqueue(t.db, { kind: "test.job", concurrency: { group, key }, maxAttempts: 1 }),
        ),
      );
    await add("a", "slow", 6);
    await add("a", "fast", 6);
    await add("b", "slow", 1);
    await enqueue(t.db, { kind: "test.job", maxAttempts: 1 });
    const claims = await Promise.all(
      Array.from({ length: 10 }, (_, i) => claim(t.db, ["test.job"], `r${i}`, 60_000)),
    );
    const got = claims.filter((c) => c !== undefined);
    const of = (prefix: string) => got.filter((c) => c.concurrencyKey?.startsWith(prefix));
    expect(of("a|")).toHaveLength(MAX_RUNNING_PER_GROUP);
    expect(of("a|slow").length).toBeLessThanOrEqual(MAX_RUNNING_PER_KEY);
    expect(of("a|fast").length).toBeLessThanOrEqual(MAX_RUNNING_PER_KEY);
    expect(got).toHaveLength(MAX_RUNNING_PER_GROUP + 2);
    // One done: the next of the group has its place.
    expect(await claim(t.db, ["test.job"], "r9", 60_000)).toBeUndefined();
    await complete(t.db, of("a|")[0] as (typeof got)[number]);
    expect((await claim(t.db, ["test.job"], "r9", 60_000))?.concurrencyKey).toMatch(/^a\|/);
    // A runner that died holds its place only until its claim lapses.
    await t.db
      .update(job)
      .set({ lockedUntil: new Date(Date.now() - 1000) })
      .where(eq(job.status, "running"));
    expect(await claim(t.db, ["test.job"], "r9", 60_000)).toBeDefined();
  });

  it("takes back a recurring job however often its runner died", async () => {
    let ran = 0;
    const runner = createJobRunner({
      db: t.db,
      handlers: [
        handler(
          async () => {
            ran++;
          },
          { recurring: true },
        ),
      ],
      log: quiet,
    });
    await enqueue(t.db, { kind: "test.job", maxAttempts: 3 });
    await claim(t.db, ["test.job"], "dead", 60_000);
    await t.db.update(job).set({ attempts: 9, lockedUntil: new Date(Date.now() - 1000) });
    await runner.runOnce();
    expect(ran).toBe(1);
    expect(await rows()).toHaveLength(0);
  });

  it("puts a job off no longer than 12 hours, whatever the service asks", async () => {
    const runner = createJobRunner({
      db: t.db,
      handlers: [
        handler(async () => {
          throw new RetryableJobError("busy", 400 * 86_400_000);
        }),
      ],
      log: quiet,
    });
    await enqueue(t.db, { kind: "test.job", maxAttempts: 3 });
    await runner.runOnce();
    const wait = ((await rows())[0]?.runAfter.getTime() ?? 0) - Date.now();
    expect(wait).toBeLessThanOrEqual(MAX_RETRY_AFTER_MS);
    expect(wait).toBeGreaterThan(MAX_RETRY_AFTER_MS - 60_000);
  });

  it("claims only due jobs of the kinds asked, each once", async () => {
    await enqueue(t.db, { kind: "test.job", maxAttempts: 1, runAfter: new Date(Date.now() + 60_000) });
    await enqueue(t.db, { kind: "other.job", maxAttempts: 1 });
    expect(await claim(t.db, ["test.job"], "r1", 60_000)).toBeUndefined();
    for (let i = 0; i < 5; i++) await enqueue(t.db, { kind: "test.job", maxAttempts: 1 });
    const claims = await Promise.all(
      Array.from({ length: 8 }, (_, i) => claim(t.db, ["test.job"], `r${i}`, 60_000)),
    );
    const got = claims.filter((c) => c !== undefined);
    expect(got).toHaveLength(5);
    expect(new Set(got.map((c) => c.id)).size).toBe(5);
    expect(got.every((c) => c.attempts === 1 && c.status === "running")).toBe(true);
  });

  it("takes back a job whose claim lapsed", async () => {
    await enqueue(t.db, { kind: "test.job", maxAttempts: 3 });
    const first = await claim(t.db, ["test.job"], "r1", 60_000);
    expect(await claim(t.db, ["test.job"], "r2", 60_000)).toBeUndefined();
    await t.db.execute(sql`update job set locked_until = now() - interval '1 second'`);
    const again = await claim(t.db, ["test.job"], "r2", 60_000);
    expect(again).toMatchObject({ id: first?.id, attempts: 2, lockedBy: "r2" });
  });
});

describe("the job runner", () => {
  it("deletes a job that succeeds", async () => {
    const seen: unknown[] = [];
    const runner = createJobRunner({
      db: t.db,
      handlers: [handler(async (p) => void seen.push(p))],
      log: quiet,
    });
    await enqueue(t.db, { kind: "test.job", payload: { a: 1 }, maxAttempts: 3 });
    expect(await runner.runOnce()).toBe(true);
    expect(seen).toEqual([{ a: 1 }]);
    expect(await rows()).toHaveLength(0);
    expect(await runner.runOnce()).toBe(false);
  });

  it("retries a retryable failure with backoff, then gives up", async () => {
    const gaveUp: string[] = [];
    const runner = createJobRunner({
      db: t.db,
      handlers: [
        handler(
          async () => {
            throw new RetryableJobError("service down");
          },
          { giveUp: async (_p, error) => void gaveUp.push(error) },
        ),
      ],
      log: quiet,
    });
    await enqueue(t.db, { kind: "test.job", maxAttempts: 3 });
    const before = Date.now();
    await runner.runOnce();
    const [retry] = await rows();
    expect(retry).toMatchObject({
      status: "queued",
      attempts: 1,
      lastError: "service down",
      lockedUntil: null,
    });
    // About a minute, give or take a fifth.
    expect(retry?.runAfter.getTime()).toBeGreaterThanOrEqual(before + 48_000);
    expect(await runner.runOnce()).toBe(false);
    await due();
    await runner.runOnce();
    await due();
    await runner.runOnce();
    const [failed] = await rows();
    expect(failed).toMatchObject({ status: "failed", attempts: 3, lastError: "service down" });
    expect(gaveUp).toEqual(["service down"]);
  });

  it("waits at least as long as the service asked", async () => {
    const runner = createJobRunner({
      db: t.db,
      handlers: [
        handler(async () => {
          throw new RetryableJobError("busy", 3_600_000);
        }),
      ],
      log: quiet,
    });
    await enqueue(t.db, { kind: "test.job", maxAttempts: 3 });
    await runner.runOnce();
    const [retry] = await rows();
    expect(retry?.runAfter.getTime()).toBeGreaterThan(Date.now() + 3_500_000);
  });

  it("gives up at once on any other error", async () => {
    let gaveUp = 0;
    const runner = createJobRunner({
      db: t.db,
      handlers: [
        handler(
          async () => {
            throw new Error("a bug");
          },
          { giveUp: async () => void gaveUp++ },
        ),
      ],
      log: quiet,
    });
    await enqueue(t.db, { kind: "test.job", maxAttempts: 5 });
    await runner.runOnce();
    expect(await rows()).toMatchObject([{ status: "failed", attempts: 1, lastError: "a bug" }]);
    expect(gaveUp).toBe(1);
  });

  it("drops a failing job that a newer one of its key superseded while it ran", async () => {
    let gaveUp = 0;
    for (const error of [new RetryableJobError("service down"), new Error("a bug")]) {
      await t.db.delete(job);
      const runner = createJobRunner({
        db: t.db,
        handlers: [
          handler(
            async () => {
              await enqueue(t.db, { kind: "test.job", payload: { n: 2 }, dedupeKey: "k", maxAttempts: 3 });
              throw error;
            },
            { giveUp: async () => void gaveUp++ },
          ),
        ],
        log: quiet,
      });
      await enqueue(t.db, { kind: "test.job", payload: { n: 1 }, dedupeKey: "k", maxAttempts: 3 });
      await runner.runOnce();
      expect(await rows()).toMatchObject([{ status: "queued", attempts: 0, payload: { n: 2 } }]);
    }
    expect(gaveUp).toBe(0);
  });

  it("drops rather than gives up on a lapsed job a newer one superseded", async () => {
    const runner = createJobRunner({ db: t.db, handlers: [handler(async () => {})], log: quiet });
    await enqueue(t.db, { kind: "test.job", dedupeKey: "k", maxAttempts: 1 });
    await claim(t.db, ["test.job"], "dead", 60_000);
    await enqueue(t.db, { kind: "test.job", dedupeKey: "k", maxAttempts: 1 });
    await t.db.execute(
      sql`update job set locked_until = now() - interval '1 second' where status = 'running'`,
    );
    // The lapsed one is older and claimed first.
    await runner.runOnce();
    expect(await rows()).toMatchObject([{ status: "queued", attempts: 0 }]);
  });

  it("gives up on a job whose runner died on its last attempt", async () => {
    let ran = 0;
    const runner = createJobRunner({ db: t.db, handlers: [handler(async () => void ran++)], log: quiet });
    await enqueue(t.db, { kind: "test.job", maxAttempts: 1 });
    await claim(t.db, ["test.job"], "dead", 60_000);
    await t.db.execute(sql`update job set locked_until = now() - interval '1 second'`);
    await runner.runOnce();
    expect(ran).toBe(0);
    expect(await rows()).toMatchObject([{ status: "failed", attempts: 2 }]);
  });

  it("a runner that lost its claim changes nothing", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slow = createJobRunner({ db: t.db, handlers: [handler(() => gate)], leaseMs: 1, log: quiet });
    await enqueue(t.db, { kind: "test.job", maxAttempts: 3 });
    const running = slow.runOnce();
    await new Promise((r) => setTimeout(r, 50));
    // The claim lapsed; another runner takes the job and holds it.
    const taken = await claim(t.db, ["test.job"], "other", 60_000);
    expect(taken?.attempts).toBe(2);
    release();
    await running;
    expect(await rows()).toMatchObject([{ status: "running", lockedBy: "other" }]);
  });

  it("runs queued jobs in the background until stopped, woken early", async () => {
    const seen: number[] = [];
    const runner = createJobRunner({
      db: t.db,
      handlers: [handler(async (p) => void seen.push(p.n as number))],
      pollMs: 60_000,
      log: quiet,
    });
    runner.start();
    await new Promise((r) => setTimeout(r, 50));
    await enqueue(t.db, { kind: "test.job", payload: { n: 1 }, maxAttempts: 1 });
    runner.wake();
    for (let i = 0; i < 100 && !seen.length; i++) await new Promise((r) => setTimeout(r, 20));
    await runner.stop();
    expect(seen).toEqual([1]);
  });

  it("runs each lane on its own, so a stuck job in one never holds up another", async () => {
    let release = () => {};
    const stuck = new Promise<void>((r) => {
      release = r;
    });
    const delivered: number[] = [];
    const runner = createJobRunner({
      db: t.db,
      handlers: [
        handler(() => stuck, { kind: "slow.geocode", lane: "geocode" }),
        handler(async (p) => void delivered.push(p.n as number), { kind: "fast.deliver", lane: "delivery" }),
      ],
      lanes: { delivery: 2 },
      pollMs: 60_000,
      log: quiet,
    });
    await enqueue(t.db, { kind: "slow.geocode", maxAttempts: 1 });
    runner.start();
    await new Promise((r) => setTimeout(r, 50));
    for (let n = 1; n <= 3; n++)
      await enqueue(t.db, { kind: "fast.deliver", payload: { n }, maxAttempts: 1 });
    runner.wake();
    for (let i = 0; i < 100 && delivered.length < 3; i++) await new Promise((r) => setTimeout(r, 20));
    expect(delivered.sort()).toEqual([1, 2, 3]);
    // A finished job's row goes just after its handler returns.
    for (let i = 0; i < 100 && (await rows()).length > 1; i++) await new Promise((r) => setTimeout(r, 20));
    expect((await rows()).map((r) => r.kind)).toEqual(["slow.geocode"]);
    release();
    await runner.stop();
    expect(await rows()).toEqual([]);
  });

  it("claims only the named lane's kinds", async () => {
    const runner = createJobRunner({
      db: t.db,
      handlers: [handler(async () => {}, { kind: "a.job", lane: "delivery" })],
      log: quiet,
    });
    await enqueue(t.db, { kind: "a.job", maxAttempts: 1 });
    expect(await runner.runOnce("default")).toBe(false);
    expect(await runner.runOnce("delivery")).toBe(true);
  });
});
