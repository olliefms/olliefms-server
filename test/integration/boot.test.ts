import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boot } from "../../src/boot.js";
import { loadConfig } from "../../src/config.js";
import { getSetting } from "../../src/db/schema/settings.js";
import { startTestDb, type TestDb } from "../helpers/db.js";

let t: TestDb;
beforeAll(async () => {
  t = await startTestDb();
});
afterAll(async () => {
  await t.stop();
});

describe("boot", () => {
  it("migrates, seeds first-boot settings and serves version", async () => {
    const config = loadConfig({
      DATABASE_URL: t.url,
      AUTH_SECRET: "t".repeat(40),
      PUBLIC_BASE_URL: "http://localhost:3000",
      RP_ID: "localhost",
      RP_ORIGIN: "http://localhost:3000",
    });
    const b = await boot(config, "9.9.9");
    const res = await b.app.request("/v1/system/version");
    expect((await res.json()).version).toBe("9.9.9");
    expect(await getSetting<string>(b.db, "install_id")).toMatch(/^[0-9a-f-]{36}$/);
    await b.stop();
  });
});
