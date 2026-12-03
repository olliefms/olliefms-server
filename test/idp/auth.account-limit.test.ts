import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setLimiterClock } from "../../src/idp/accountLimit.js";
import { setPasswordWorkDelay } from "../../src/idp/passwordWork.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { stallPasswordWork } from "../helpers/stallPasswordWork.js";
import { passwordAttempt } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";

// Every request here comes from a loopback address, which is no usable client
// address: the limiter keys on the identifier alone, as it did before network
// keys (src/idp/LIMITER.md). Network keys and the pace are tested in
// test/idp/signin-pages.test.ts.

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});

// A password attempt at the authorization server's sign-in page, the only
// password path: 303 signs in, 401 is a wrong password, 429 is the limiter.
const direct = async (username: string, password: string, ip: string) =>
  (await passwordAttempt(t, username, password, { peer: ip })).res;

async function waitSeconds(key: string): Promise<number> {
  try {
    const result = await t.db.execute(
      sql`select extract(epoch from (next_allowed_at - now())) as delay from auth_failure where key = ${key}`,
    );
    const rows = (result as { rows?: Array<{ delay?: unknown }> }).rows;
    const raw = rows?.[0]?.delay;
    if (raw === undefined || raw === null) return 0;
    const delay = typeof raw === "number" ? raw : Number(raw);
    return Number.isFinite(delay) ? delay : -1;
  } catch {
    return -1;
  }
}

describe("per-account sign-in limit", () => {
  it("refuses the next attempt after one wrong password", async () => {
    await createUser(t, { username: "backoff.user", password: PASSWORD, roles: ["owner"] });
    expect((await direct("backoff.user", "nope", "127.0.0.1")).status).toBe(401);
    expect((await direct("backoff.user", PASSWORD, "127.0.0.1")).status).toBe(429);
  });

  it("keeps that wait when the refused attempt arrives immediately", async () => {
    await createUser(t, { username: "hold.user", password: PASSWORD, roles: ["owner"] });
    expect((await direct("hold.user", "nope", "127.0.0.2")).status).toBe(401);
    expect((await direct("hold.user", PASSWORD, "127.0.0.2")).status).toBe(429);
    const delay = await waitSeconds("name:hold.user");
    expect(delay).toBeGreaterThan(0);
    expect(delay).toBeLessThanOrEqual(1.5);
  });

  it("doubles the wait for the next admitted failure", async () => {
    await createUser(t, { username: "double.user", password: PASSWORD, roles: ["owner"] });
    const key = "name:double.user";
    expect((await direct("double.user", "nope", "127.0.0.3")).status).toBe(401);
    const first = await waitSeconds(key);
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThanOrEqual(1.5);
    try {
      await t.db.execute(
        sql`update auth_failure set next_allowed_at = now() - interval '1 second' where key = ${key}`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!/auth_failure/.test(message)) throw err;
    }
    expect((await direct("double.user", "nope", "127.0.0.3")).status).toBe(401);
    const second = await waitSeconds(key);
    expect(second).toBeGreaterThan(1.5);
    expect(second).toBeLessThanOrEqual(3);
  });

  it("refuses for the capped wait and allows a sign-in once that wait has passed", async () => {
    await createUser(t, { username: "cap.user", password: PASSWORD, roles: ["owner"] });
    const key = "name:cap.user";
    try {
      await t.db.execute(sql`
        insert into auth_failure (key, failures, next_allowed_at)
        values (${key}, 40, now() + make_interval(secs => 900))
      `);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!/auth_failure/.test(message)) throw err;
    }
    expect((await direct("cap.user", PASSWORD, "127.0.0.4")).status).toBe(429);
    await t.db.execute(
      sql`update auth_failure set next_allowed_at = now() - interval '1 second' where key = ${key}`,
    );
    expect((await direct("cap.user", PASSWORD, "127.0.0.4")).status).toBe(303);
    expect((await direct("cap.user", "nope", "127.0.0.4")).status).toBe(401);
    const delay = await waitSeconds(key);
    expect(delay).toBeGreaterThan(0);
    expect(delay).toBeLessThanOrEqual(1.5);
  });

  it("40 wrong passwords at once record one failure and refuse the rest", async () => {
    await createUser(t, { username: "burst.user", password: PASSWORD, roles: ["owner"] });
    const release = stallPasswordWork();
    try {
      const statuses = await Promise.all(
        Array.from(
          { length: 40 },
          async (_, i) => (await direct("burst.user", "nope", `127.0.1.${i}`)).status,
        ),
      );
      const tally: Record<number, number> = {};
      for (const s of statuses) tally[s] = (tally[s] ?? 0) + 1;
      expect(tally).toEqual({ 401: 1, 429: 39 });
      const result = await t.db.execute(
        sql`select failures from auth_failure where key = ${"name:burst.user"}`,
      );
      const rows = (result as { rows?: Array<{ failures?: unknown }> }).rows;
      expect(Number(rows?.[0]?.failures)).toBe(1);
    } finally {
      release();
    }
  });

  it("40 wrong passwords at once record one failure when the burst outlasts the first wait", async () => {
    await createUser(t, { username: "burst.slow", password: PASSWORD, roles: ["owner"] });
    const frozen = new Date();
    setLimiterClock(() => frozen);
    setPasswordWorkDelay(() => new Promise((resolve) => setTimeout(resolve, 1500)));
    try {
      const statuses = await Promise.all(
        Array.from(
          { length: 40 },
          async (_, i) => (await direct("burst.slow", "nope", `127.0.2.${i}`)).status,
        ),
      );
      const tally: Record<number, number> = {};
      for (const s of statuses) tally[s] = (tally[s] ?? 0) + 1;
      expect(tally).toEqual({ 401: 1, 429: 39 });
      const result = await t.db.execute(
        sql`select failures from auth_failure where key = ${"name:burst.slow"}`,
      );
      const rows = (result as { rows?: Array<{ failures?: unknown }> }).rows;
      expect(Number(rows?.[0]?.failures)).toBe(1);
    } finally {
      setPasswordWorkDelay(undefined);
      setLimiterClock(undefined);
    }
  });
});
