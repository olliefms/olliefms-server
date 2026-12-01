import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { enrol } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor, passwordAttempt } from "../helpers/tokens.js";

// Loopback addresses: no usable client network, so the sign-in limiter keys on
// the identifier alone (src/idp/LIMITER.md), which is what these tests count.
const PASSWORD = "correct horse battery";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});

const post = (path: string, body: unknown, ip = "127.0.113.10") =>
  t.app.request(
    path,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    from(ip),
  );

// A password attempt at the authorization server's sign-in page: 303 signs in,
// 401 is a wrong password.
const attempt = async (username: string, password: string, ip: string) =>
  (await passwordAttempt(t, username, password, { peer: ip })).res;

async function failureCount(key: string): Promise<number | null> {
  const result = await t.db.execute(sql`select failures from auth_failure where key = ${key}`);
  const rows = (result as { rows?: Array<{ failures?: unknown }> }).rows;
  if (!rows?.length) return null;
  return Number(rows[0]?.failures);
}

describe("device unlock and the sign-in limiter", () => {
  it("keeps a password failure from blocking unlock, and unlock writes no limiter row", async () => {
    await createUser(t, { username: "m1.owner", password: PASSWORD, roles: ["owner"] });
    const { device, secret } = await enrol(t.app, (await accessTokenFor(t, "m1.owner")).headers);
    expect((await attempt("m1.owner", "nope", "127.0.113.2")).status).toBe(401);
    expect((await post(`/v1/devices/${device.id}/unlock`, { secret: "wrong" }, "127.0.113.3")).status).toBe(
      401,
    );
    expect((await post(`/v1/devices/${device.id}/unlock`, { secret }, "127.0.113.3")).status).toBe(200);
    expect(await failureCount("name:m1.owner")).toBe(1);
    const keys = await t.db.execute(
      sql`select key from auth_failure where key not like 'name:%' and key not like 'pace:name:%'`,
    );
    expect((keys as { rows: unknown[] }).rows).toEqual([]);
  });

  it("keeps a wrong device secret from blocking sign-in", async () => {
    await createUser(t, { username: "m1.pin", password: PASSWORD, roles: ["owner"] });
    const { device } = await enrol(t.app, (await accessTokenFor(t, "m1.pin")).headers);
    expect((await post(`/v1/devices/${device.id}/unlock`, { secret: "wrong" }, "127.0.113.5")).status).toBe(
      401,
    );
    expect((await attempt("m1.pin", PASSWORD, "127.0.113.6")).status).toBe(303);
  });
});

describe("auth_failure retention", () => {
  it("prunes rows whose wait ended more than a day ago, and only a bounded batch", async () => {
    for (let i = 0; i < 40; i++) {
      await t.db.execute(sql`
        insert into auth_failure (key, failures, next_allowed_at)
        values (${`name:m3.old.${i}`}, 1, now() - interval '2 days')
      `);
    }
    await t.db.execute(sql`
      insert into auth_failure (key, failures, next_allowed_at)
      values ('name:m3.recent', 1, now() - interval '23 hours')
    `);
    await createUser(t, { username: "m3.trigger", password: PASSWORD, roles: ["owner"] });
    expect((await attempt("m3.trigger", "x", "127.0.113.42")).status).toBe(401);
    const oldLeft = await t.db.execute(
      sql`select count(*)::int as n from auth_failure where key like 'name:m3.old.%'`,
    );
    const left = Number((oldLeft as { rows?: Array<{ n?: unknown }> }).rows?.[0]?.n);
    expect(left).toBe(8);
    expect(await failureCount("name:m3.recent")).toBe(1);
    expect(await failureCount("name:m3.trigger")).toBe(1);
  });

  it("indexes next_allowed_at", async () => {
    const result = await t.db.execute(sql`
      select indexname from pg_indexes
      where tablename = 'auth_failure' and indexdef ilike '%next_allowed_at%'
    `);
    const rows = (result as { rows?: unknown[] }).rows ?? [];
    expect(rows.length).toBe(1);
  });
});
