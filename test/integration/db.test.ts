import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getSetting, setSetting } from "../../src/db/schema/settings.js";
import { startTestDb, type TestDb } from "../helpers/db.js";

let t: TestDb;
beforeAll(async () => {
  t = await startTestDb();
});
afterAll(async () => {
  await t.stop();
});

describe("database", () => {
  it("migrates and round-trips a setting", async () => {
    await setSetting(t.db, "vapid", { publicKey: "a", privateKey: "b" });
    expect(await getSetting(t.db, "vapid")).toEqual({ publicKey: "a", privateKey: "b" });
    expect(await getSetting(t.db, "missing")).toBeNull();
  });
  it("has pgvector available", async () => {
    const r = await t.pool.query("select extname from pg_extension where extname = 'vector'");
    expect(r.rowCount).toBe(1);
  });
});
