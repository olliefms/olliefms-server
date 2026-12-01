import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// The forwarded and direct sign-in cases went with /v1/auth (#18); the sign-in
// page's own are in signin-pages.test.ts.

const PASSWORD = "correct horse battery";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});

const rows = async (query: ReturnType<typeof sql>) =>
  ((await t.db.execute(query)) as { rows: Record<string, unknown>[] }).rows;

describe("malformed JSON", () => {
  it("returns a 400 problem on JSON routes and writes no limiter row", async () => {
    await createUser(t, { username: "r7.json", password: PASSWORD, roles: ["owner"] });
    const { headers } = await accessTokenFor(t, "r7.json");
    const before = Number((await rows(sql`select count(*)::int as n from auth_failure`))[0]?.n);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const send = (path: string, extra: Record<string, string> = {}) =>
      t.app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json", ...extra },
        body: "{not json",
      });
    const problem = {
      type: "https://olliefms.org/problems/bad-request",
      title: "Bad Request",
      status: 400,
      detail: "Malformed JSON in request body",
    };
    try {
      const unlock = await send("/v1/devices/00000000-0000-7000-8000-000000000001/unlock");
      const enrol = await send("/v1/devices", headers);
      for (const res of [unlock, enrol]) {
        expect(res.status).toBe(400);
        expect(res.headers.get("content-type")).toContain("application/problem+json");
        expect(await res.json()).toEqual(problem);
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    const after = Number((await rows(sql`select count(*)::int as n from auth_failure`))[0]?.n);
    expect(after).toBe(before);
  });
});

describe("prune index", () => {
  it("uses the composite index and does not sort a tied timestamp", async () => {
    await t.db.execute(sql`
      insert into auth_failure (key, failures, next_allowed_at)
      select 'name:tie' || g, 1, timestamptz '2020-01-01+00'
      from generate_series(1, 4000) g
    `);
    try {
      await t.db.execute(sql`analyze auth_failure`);
      const plan = await rows(sql`
        explain (costs off)
        with doomed as (
          select key from auth_failure
          where next_allowed_at < now() - make_interval(secs => 86400)
          order by next_allowed_at, key
          limit 32
          for update skip locked
        )
        delete from auth_failure where key in (select key from doomed)
      `);
      const text = plan.map((row) => String(Object.values(row)[0])).join("\n");
      expect(text).toContain("auth_failure_next_allowed_at_key_idx");
      expect(text).not.toMatch(/\bSort\b/);
    } finally {
      await t.db.execute(sql`delete from auth_failure where key like 'name:tie%'`);
    }
  });
});
