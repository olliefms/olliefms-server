import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { admitSignIn, setLimiterClock, signInKeys } from "../../src/idp/accountLimit.js";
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
// password path: 200 signs in, 401 is a wrong password, 429 is the limiter.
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
  it("holds the next attempt through a short wait, and then checks it", async () => {
    await createUser(t, { username: "backoff.user", password: PASSWORD, roles: ["owner"] });
    expect((await direct("backoff.user", "nope", "127.0.0.1")).status).toBe(401);
    const started = performance.now();
    expect((await direct("backoff.user", PASSWORD, "127.0.0.1")).status).toBe(200);
    expect(performance.now() - started).toBeGreaterThan(300);
  });

  it("refuses at once while a longer wait lasts, says how long, and keeps it as it is", async () => {
    await createUser(t, { username: "hold.user", password: PASSWORD, roles: ["owner"] });
    await t.db.execute(sql`
      insert into auth_failure (key, failures, next_allowed_at)
      values ('name:hold.user', 5, now() + make_interval(secs => 16)),
        ('name:hold.long', 40, now() + make_interval(secs => 890))
    `);
    const res = await direct("hold.user", PASSWORD, "127.0.0.2");
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(8);
    expect(await res.text()).toMatch(
      /Too many sign-in attempts for this username\. Try again in 1\d seconds\./,
    );
    const delay = await waitSeconds("name:hold.user");
    expect(delay).toBeGreaterThan(8);
    expect(delay).toBeLessThanOrEqual(16);
    // The same for a name nobody has.
    expect(await (await direct("hold.long", PASSWORD, "127.0.0.2")).text()).toContain(
      "Try again in 15 minutes.",
    );
  });

  it.each([
    ["no usable network", "127.0.0.5", "127.0.0.6"],
    ["one network", "203.0.113.5", "203.0.113.6"],
    ["two networks", "198.51.100.5", "192.0.2.6"],
  ])("signs one person in on two devices at the same moment, from %s", async (_, one, two) => {
    const username = `twin.${one.replaceAll(".", "-")}`;
    await createUser(t, { username, password: PASSWORD, roles: ["owner"] });
    const both = await Promise.all([direct(username, PASSWORD, one), direct(username, PASSWORD, two)]);
    expect(both.map((res) => res.status)).toEqual([200, 200]);
  });

  it("says only how long the name's pace lasts, whatever else is waiting on it", async () => {
    // A wait of 512 s would follow the next attempt from this network.
    await t.db.execute(sql`
      insert into auth_failure (key, failures, next_allowed_at)
      values ('name:busy net:203.0.113.0/24', 9, now() - interval '1 second'),
        ('pace:name:busy', 1, now() + interval '10 seconds')
    `);
    const keys = signInKeys("name:busy", "203.0.113.0/24");
    const charges = await Promise.all(Array.from({ length: 20 }, () => admitSignIn(t.db, keys)));
    for (const charge of charges) {
      expect(charge.ok).toBe(false);
      if (!charge.ok) expect(charge.waitSeconds).toBeLessThanOrEqual(10);
    }
  });

  it("holds at most 32 attempts at once", async () => {
    const frozen = new Date();
    setLimiterClock(() => frozen);
    try {
      const started = performance.now();
      let early = 0;
      await Promise.all(
        Array.from({ length: 40 }, async () => {
          const charge = await admitSignIn(t.db, signInKeys("name:crowd", null));
          if (!charge.ok && performance.now() - started < 1_000) early += 1;
        }),
      );
      // One was admitted.
      expect(early).toBe(40 - 1 - 32);
    } finally {
      setLimiterClock(undefined);
    }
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
    expect((await direct("cap.user", PASSWORD, "127.0.0.4")).status).toBe(200);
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
