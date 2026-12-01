import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { uuidv7 } from "../../src/ids.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { cli, SECRETS } from "../helpers/cli.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

// A refusal is recorded in admin_audit on its own, after the change rolled
// back. When that row cannot be written, the caller still gets the refusal it
// earned, and the failure is logged by its code, never in its place.

let t: TestApp;
let owner: Record<string, string>;

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "olly", password: SECRETS.first, roles: ["owner"] });
  owner = (await signInAs(t, "olly", SECRETS.first)).headers;
  await t.db.execute(
    sql.raw(`create or replace function refuse_refusals() returns trigger language plpgsql as $$
      begin
        if new.result = 'refused' then raise exception 'audit store unavailable' using errcode = '53100'; end if;
        return new;
      end $$`),
  );
  await t.db.execute(
    sql.raw(`create trigger refuse_refusals before insert on admin_audit
             for each row execute function refuse_refusals()`),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await t.stop();
});

const post = (path: string) => t.app.request(path, { method: "POST", headers: owner });

describe("a refusal whose audit row cannot be written", () => {
  it("still answers the refusal on every audited route, and logs the failure's code", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const missing = uuidv7();
    for (const path of [
      `/v1/idp/users/${missing}/disable`,
      `/v1/principals/${missing}/disable`,
      `/v1/devices/${missing}/revoke`,
    ]) {
      const res = await post(path);
      expect(res.status, path).toBe(404);
      expect(((await res.json()) as { type: string }).type).toBe("https://olliefms.org/problems/not-found");
    }
    const lines = logged.mock.calls.map((call) => call.join(" "));
    expect(lines.filter((line) => line.includes("53100"))).toHaveLength(3);
    expect(lines.join("\n")).not.toContain("audit store unavailable");
  });

  it("still exits with the CLI's refusal", async () => {
    const res = await cli(t, ["user", "disable", uuidv7()]);
    expect(res.code).toBe(3);
    expect(res.stderr).not.toContain("audit store unavailable");
  });
});
