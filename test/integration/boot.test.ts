import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { boot } from "../../src/boot.js";
import { loadConfig } from "../../src/config.js";
import { principal } from "../../src/db/schema/index.js";
import { getSetting } from "../../src/db/schema/settings.js";
import { defineModule } from "../../src/module-api/index.js";
import { DEFAULT_TENANT_ID } from "../../src/tenancy/context.js";
import { queueMeasure } from "../../src/usage/measure.js";
import { noteUsage } from "../../src/usage/meter.js";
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
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log");
    try {
      const b = await boot(config, "9.9.9");
      // With no routing setting, the built-in map is on.
      expect(log.mock.calls.flat().join("\n")).toContain("routing: by the built-in highway map");
      const res = await b.app.request("/v1/system/version");
      expect((await res.json()).version).toBe("9.9.9");
      expect(await getSetting<string>(b.db, "install_id")).toMatch(/^[0-9a-f-]{36}$/);
      await b.stop();
      // TRUSTED_PROXIES is empty: one warning, from the core, for both limiters.
      const trust = warn.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes("TRUSTED_PROXIES"));
      expect(trust).toHaveLength(1);
      expect(trust[0]).toMatch(/sign-in limiter/);
      expect(trust[0]).toMatch(/one bucket per class/);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  it("writes down what was used before it waits for a job that is slow to end", async () => {
    const config = loadConfig({
      DATABASE_URL: t.url,
      AUTH_SECRET: "t".repeat(40),
      PUBLIC_BASE_URL: "http://localhost:3000",
      RP_ID: "localhost",
    });
    const b = await boot(config, "9.9.9");
    const other = new pg.Client({ connectionString: t.url });
    await other.connect();
    try {
      await other.query("begin; lock table blob in access exclusive mode");
      await queueMeasure(b.db);
      const waiting = async () => {
        const { rows } = await other.query(
          "select 1 from pg_locks where relation = 'blob'::regclass and not granted",
        );
        return rows.length;
      };
      await vi.waitFor(async () => expect(await waiting()).toBe(1), { timeout: 20_000 });
      noteUsage("emails", 3, DEFAULT_TENANT_ID);
      let stopped = false;
      const stop = b.stop().then(() => {
        stopped = true;
      });
      const written = async () =>
        (
          await other.query(
            "select set_config('app.tenant_scope', 'all', true); select sum(amount)::int as n from tenant_usage where kind = 'emails'",
          )
        ).at(-1)?.rows[0]?.n;
      await vi.waitFor(async () => expect(await written()).toBe(3), { timeout: 5000 });
      expect(stopped).toBe(false);
      await other.query("rollback");
      await stop;
    } finally {
      await other.end();
    }
  });

  it.each(["create", "link-verified-email"])(
    "refuses OIDC_PROVISIONING=%s with a tenancy module, before anything is written",
    async (mode) => {
      const config = loadConfig({
        DATABASE_URL: t.url,
        AUTH_SECRET: "t".repeat(40),
        PUBLIC_BASE_URL: "http://localhost:3000",
        RP_ID: "localhost",
        OIDC_ISSUER: "https://id.example.com",
        OIDC_PROVISIONING: mode,
        OLLIE_MODULES: "tenants",
      });
      const tenants = defineModule({
        name: "tenants",
        title: "Tenants",
        publisher: "test",
        version: "1.0.0",
        license: "Apache-2.0",
        coreApi: "^0.3.0",
        tenancy: { resolve: async () => ({ notFound: true }) },
      });
      await expect(
        boot(config, "9.9.9", { importModule: async () => ({ default: tenants }) }),
      ).rejects.toThrow(`OIDC_PROVISIONING=${mode} is refused with a tenancy module`);
    },
  );

  it("logs that OIDC_BOOTSTRAP_SUBJECT is ignored once a user or service principal exists", async () => {
    const config = loadConfig({
      DATABASE_URL: t.url,
      AUTH_SECRET: "t".repeat(40),
      PUBLIC_BASE_URL: "http://localhost:3000",
      RP_ID: "localhost",
      OIDC_ISSUER: "https://id.example.com",
      OIDC_BOOTSTRAP_SUBJECT: "first-owner-subject",
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const quiet = await boot(config, "9.9.9");
      await quiet.stop();
      const said = () => log.mock.calls.map((call) => String(call[0]));
      expect(said().filter((line) => line.includes("OIDC_BOOTSTRAP_SUBJECT"))).toEqual([]);
      const { createDb } = await import("../../src/db/client.js");
      const { db, pool } = createDb(t.url);
      await db.insert(principal).values({
        kind: "service",
        issuer: "https://id.example.com",
        subject: "svc",
        displayName: "svc",
      });
      await pool.end();
      const loud = await boot(config, "9.9.9");
      await loud.stop();
      const lines = said().filter((line) => line.includes("OIDC_BOOTSTRAP_SUBJECT"));
      expect(lines).toEqual([
        "OIDC_BOOTSTRAP_SUBJECT is ignored: a user or service principal already exists",
      ]);
      expect(lines.join("")).not.toContain("first-owner-subject");
    } finally {
      log.mockRestore();
    }
  });
});
