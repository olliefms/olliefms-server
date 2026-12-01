import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { session as sessionTable } from "../../src/db/schema/index.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";

let t: TestApp;
let userId: string;
beforeAll(async () => {
  t = await testApp();
  userId = (
    await createUser(t, {
      username: "dora.dispatcher",
      password: "correct horse battery",
      roles: ["owner", "dispatcher"],
    })
  ).id;
});
afterAll(async () => {
  await t.stop();
});

describe("a scoped-down sign-in", () => {
  it("writes the narrowed scopes on the session insert, never an unrestricted row first", async () => {
    // Any follow-up UPDATE of the session row fails, as a dropped connection would.
    await t.db.execute(sql`
      create function session_no_update() returns trigger language plpgsql as $$
      begin raise exception 'injected failure updating session'; end $$`);
    await t.db.execute(sql`
      create trigger session_no_update before update on session
      for each row execute function session_no_update()`);
    try {
      const res = await t.app.request(
        "/v1/auth/sign-in",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            username: "dora.dispatcher",
            password: "correct horse battery",
            scopes: ["trips:read"],
          }),
        },
        from("127.0.0.1"),
      );
      const rows = await t.db
        .select({ scopes: sessionTable.scopes })
        .from(sessionTable)
        .where(eq(sessionTable.userId, userId));
      expect(rows.filter((r) => r.scopes === null)).toEqual([]);
      expect(res.status).toBe(200);
      expect(rows).toEqual([{ scopes: ["trips:read"] }]);
    } finally {
      await t.db.execute(sql`drop trigger session_no_update on session`);
      await t.db.execute(sql`drop function session_no_update()`);
    }
  });
});
