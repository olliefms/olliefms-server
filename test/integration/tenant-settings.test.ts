import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { LIMITS } from "../../src/core/http/limiter.js";
import { PostgresRateLimiter } from "../../src/core/http/pgLimiter.js";
import { asSystem, DEFAULT_TENANT_ID, runInTenant, setFallbackTenant } from "../../src/tenancy/context.js";
import {
  forgetTunables,
  setInstanceTunablesFrom,
  tenantOverrides,
  tenantTunables,
} from "../../src/tenancy/settings.js";
import { createTenant } from "../../src/tenancy/store.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { auditDuring, cli } from "../helpers/cli.js";

// Decisions T14 and T15: per-tenant values for the fleet tunables, and rate
// limit buckets shared between instances.

let t: TestApp;
let tenantB: string;

beforeAll(async () => {
  t = await testApp({ GEOFENCE_RADIUS_METERS: "300", COMPLIANCE_NOTICE_DAYS: "30,7,0" });
  tenantB = (await asSystem(() => createTenant(t.db, { slug: "b", name: "Fleet B" }))).id;
});
afterAll(async () => {
  setFallbackTenant(DEFAULT_TENANT_ID);
  await t?.stop();
});

// The CLI sets the process's fallback tenant to the one it worked in.
async function inTenant(slug: string | null, argv: string[]) {
  try {
    return await cli(t, slug ? ["--tenant", slug, ...argv] : argv, {
      env: { GEOFENCE_RADIUS_METERS: "300" },
    });
  } finally {
    setFallbackTenant(DEFAULT_TENANT_ID);
  }
}

describe("tenant settings", () => {
  it("lists every setting with the instance's value, and the tenant's once set", async () => {
    const listed = await inTenant(null, ["tenant", "settings", "list", "--json"]);
    expect(listed.code).toBe(0);
    const rows = listed.json().settings as Array<{ name: string; value: string | null; instance: string }>;
    expect(rows.map((r) => r.name)).toEqual([
      "GEOFENCE",
      "GEOFENCE_RADIUS_METERS",
      "GEOFENCE_DWELL_SECONDS",
      "RUNNING_LATE_NOTIFY_MINUTES",
      "COMPLIANCE_NOTICE_DAYS",
      "TRACKING_EXPIRE_AFTER_DELIVERY_DAYS",
      "TRACKING_MAX_DAYS",
      "MAINTENANCE_DUE_SOON_DAYS",
      "MAINTENANCE_DUE_SOON_MILES",
      "MAINTENANCE_DUE_SOON_ENGINE_HOURS",
      "HOS_CYCLE",
      "HOS_AVERAGE_SPEED_MPH",
      "HOS_SERVICE_MINUTES",
      "HOS_PRE_TRIP_MINUTES",
      "HOS_SPLIT_SLEEPER",
      "HOS_FROM_POSITIONS",
      "ATTENTION_SILENT_MINUTES",
      "ATTENTION_FREE_MINUTES",
      "ATTENTION_PICKUP_HOURS",
      "MILES_FILL",
    ]);
    expect(rows.find((r) => r.name === "GEOFENCE_RADIUS_METERS")).toMatchObject({
      value: null,
      instance: "300",
    });
  });

  it("sets a value for one tenant only, audited in that tenant, and unsets it", async () => {
    const { result, rows } = await auditDuring(t, () =>
      inTenant("b", ["tenant", "settings", "set", "GEOFENCE_RADIUS_METERS", "800", "--json"]),
    );
    expect(result.code, result.stderr).toBe(0);
    expect(result.json()).toMatchObject({ setting: "GEOFENCE_RADIUS_METERS", value: "800" });
    // The audit row is tenant B's: the default tenant's connection doesn't see it.
    expect(rows).toEqual([]);
    const own = await runInTenant(tenantB, () =>
      t.pool.query("select command, detail from admin_audit where command like 'tenant settings%'"),
    );
    expect(own.rows).toEqual([
      { command: "tenant settings set", detail: { setting: "GEOFENCE_RADIUS_METERS", value: "800" } },
    ]);

    forgetTunables();
    expect((await runInTenant(tenantB, () => tenantTunables(t.db))).geofenceRadiusMeters).toBe(800);
    expect((await runInTenant(DEFAULT_TENANT_ID, () => tenantTunables(t.db))).geofenceRadiusMeters).toBe(300);
    expect(await runInTenant(DEFAULT_TENANT_ID, () => tenantOverrides(t.db))).toEqual({});

    const unset = await inTenant("b", ["tenant", "settings", "unset", "GEOFENCE_RADIUS_METERS", "--json"]);
    expect(unset.json()).toMatchObject({ setting: "GEOFENCE_RADIUS_METERS", removed: true });
    expect((await runInTenant(tenantB, () => tenantTunables(t.db))).geofenceRadiusMeters).toBe(300);
  });

  it("refuses an unknown setting or a value out of range, changing nothing", async () => {
    for (const argv of [
      ["tenant", "settings", "set", "DATABASE_URL", "x"],
      ["tenant", "settings", "set", "GEOFENCE", "sometimes"],
      ["tenant", "settings", "set", "GEOFENCE_RADIUS_METERS", "10"],
      ["tenant", "settings", "set", "COMPLIANCE_NOTICE_DAYS", "400"],
      ["tenant", "settings", "unset", "PORT"],
    ]) {
      const res = await inTenant(null, argv);
      expect(res.code, argv.join(" ")).toBe(2);
    }
    forgetTunables();
    expect(await runInTenant(DEFAULT_TENANT_ID, () => tenantOverrides(t.db))).toEqual({});
  });

  it("normalises a list and keeps a tenant's value for ten seconds", async () => {
    const res = await inTenant(null, ["tenant", "settings", "set", "COMPLIANCE_NOTICE_DAYS", "7, 30,7"]);
    expect(res.code, res.stderr).toBe(0);
    const at = Date.now();
    expect(
      (await runInTenant(DEFAULT_TENANT_ID, () => tenantTunables(t.db, at))).complianceNoticeDays,
    ).toEqual([30, 7]);
    // Written behind the cache's back: still the old value until it lapses.
    const changed = await runInTenant(DEFAULT_TENANT_ID, () =>
      t.pool.query(
        "update tenant_setting set value = '\"1\"' where key = 'tunable:COMPLIANCE_NOTICE_DAYS' returning value",
      ),
    );
    expect(changed.rows).toEqual([{ value: "1" }]);
    const read = (when: number) =>
      runInTenant(DEFAULT_TENANT_ID, () => tenantTunables(t.db, when)).then((v) => v.complianceNoticeDays);
    expect(await read(at + 9_000)).toEqual([30, 7]);
    expect(await read(at + 10_001)).toEqual([1]);
    await inTenant(null, ["tenant", "settings", "unset", "COMPLIANCE_NOTICE_DAYS"]);
  });

  it("takes the instance's values from the environment", () => {
    setInstanceTunablesFrom(
      loadConfig({
        DATABASE_URL: t.url,
        AUTH_SECRET: "t".repeat(40),
        PUBLIC_BASE_URL: "http://localhost:3000",
        RP_ID: "localhost",
        GEOFENCE: "arrival",
        RUNNING_LATE_NOTIFY_MINUTES: "45",
      }),
    );
    return runInTenant(tenantB, async () => {
      forgetTunables();
      expect(await tenantTunables(t.db)).toMatchObject({ geofence: "arrival", runningLateMinutes: 45 });
      setInstanceTunablesFrom(t.config);
    });
  });
});

describe("RATE_LIMIT_STORE=postgres", () => {
  it("shares one bucket between limiters, refills it on the database clock, and prunes it", async () => {
    const one = new PostgresRateLimiter(t.db);
    const two = new PostgresRateLimiter(t.db);
    const key = `${DEFAULT_TENANT_ID} 198.51.100.0/24`;
    const { burst } = LIMITS["sign-in"];
    // Concurrent takes from two "instances" spend exactly the burst between them.
    await one.take("sign-in", key);
    const results = await Promise.all(
      Array.from({ length: burst + 4 }, (_, i) => (i % 2 ? one : two).take("sign-in", key)),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(burst - 1);
    const refused = results.find((r) => !r.ok);
    expect(refused).toMatchObject({ ok: false });
    expect((refused as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(await two.peek("sign-in", key)).toMatchObject({ ok: false });
    // Another tenant behind the same network has its own bucket.
    expect(await one.peek("sign-in", `${tenantB} 198.51.100.0/24`)).toEqual({ ok: true });
    // Three seconds of refill at 20 a minute is one token.
    await t.pool.query("update rate_limit_bucket set at = at - interval '3 seconds' where id = $1", [
      `sign-in ${key}`,
    ]);
    expect(await one.take("sign-in", key)).toEqual({ ok: true });
    expect(await one.take("sign-in", key)).toMatchObject({ ok: false });
    // Expired buckets go.
    await t.pool.query("update rate_limit_bucket set expires_at = now() - interval '1 second'");
    expect(await one.prune()).toBeGreaterThanOrEqual(1);
    expect((await t.pool.query("select count(*)::int as n from rate_limit_bucket")).rows).toEqual([{ n: 0 }]);
  });
});
