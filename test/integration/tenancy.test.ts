import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { TRUCK_DEVICE_SCOPES } from "../../src/core/auth/deviceScopes.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { tenantLockKey } from "../../src/db/locks.js";
import { INSTANCE_TABLES, unscopedTables } from "../../src/db/migrate.js";
import { terminal } from "../../src/db/schema/index.js";
import { fsBlobStore } from "../../src/documents/blobStore.js";
import { createEventBus } from "../../src/events/bus.js";
import type { EventRow } from "../../src/events/journal.js";
import { writeEvent } from "../../src/events/journal.js";
import { enqueue } from "../../src/jobs/queue.js";
import { createJobRunner } from "../../src/jobs/runner.js";
import { defineModule } from "../../src/module-api/index.js";
import { createModuleHost } from "../../src/modules/host.js";
import { loadModules } from "../../src/modules/load.js";
import {
  asSystem,
  currentTenantId,
  DEFAULT_TENANT_ID,
  runInTenant,
  setFallbackTenant,
} from "../../src/tenancy/context.js";
import type { Tenancy } from "../../src/tenancy/provider.js";
import { createTenant, setTenantStatus } from "../../src/tenancy/store.js";
import { TERMINAL_WRITE_LOCK } from "../../src/terminals/store.js";
import { LocalIssuer } from "../auth-matrix/localIssuer.js";
import { startTestDb, type TestDb } from "../helpers/db.js";
import { provision } from "../helpers/external.js";

// Two tenants on one database, as a hosted server runs them (ADR 0002 section
// 5): a multi-tenant server has no fallback tenant, so code outside any tenant
// sees nothing, and row-level security keeps each tenant to its own rows. The
// test database role is no superuser (test/helpers/db.ts), so the policies hold.

const RESOURCE = "http://localhost:3000";
const json = { "content-type": "application/json" };

let t: TestDb;
let local: LocalIssuer;
let bus: Awaited<ReturnType<typeof createEventBus>>;
let app: ReturnType<typeof buildApp>;
let tenantB: string;
let suspended: string;

// a.test is the default tenant, b.test and c.test two more; anything else is
// unknown.
const hosts = new Map<string, string>();
const tenancy: Tenancy = {
  multiTenant: true,
  resolve: async ({ host }) => {
    const id = hosts.get(host);
    return id ? { tenant: id } : { notFound: true };
  },
};

const headers = async () => ({
  ...json,
  authorization: `Bearer ${await local.sign({ claims: { scope: "olliefms:terminals:read olliefms:terminals:write" } })}`,
});

beforeAll(async () => {
  t = await startTestDb();
  // A multi-tenant server: no fallback.
  setFallbackTenant(undefined);
  local = await LocalIssuer.start(RESOURCE);
  const b = await asSystem(() => createTenant(t.db, { slug: "b", name: "Fleet B" }));
  const c = await asSystem(() => createTenant(t.db, { slug: "c", name: "Fleet C" }));
  tenantB = b.id;
  suspended = c.id;
  await setTenantStatus(t.db, c.id, "suspended");
  hosts.set("a.test", DEFAULT_TENANT_ID);
  hosts.set("b.test", b.id);
  hosts.set("c.test", c.id);
  // The same outside subject is a principal in each tenant.
  for (const id of [DEFAULT_TENANT_ID, b.id])
    await runInTenant(id, () => provision(t, local.issuer, "user-1"));
  bus = await createEventBus(t.db, t.pool);
  const config = loadConfig({
    DATABASE_URL: t.url,
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: RESOURCE,
    RP_ID: "localhost",
    OIDC_ISSUER: local.issuer,
    RATE_LIMIT: "off",
  });
  app = buildApp({
    db: t.db,
    config,
    version: "test",
    driverProfileIdFor: async () => null,
    eventBus: bus,
    notificationBus: bus.notifications,
    tenancy,
  });
});

afterAll(async () => {
  await bus?.stop();
  await local?.stop();
  await t?.stop();
});

const post = async (host: string, name: string) =>
  app.request(`http://${host}/v1/terminals`, {
    method: "POST",
    headers: await headers(),
    body: JSON.stringify({ name, timezone: "UTC" }),
  });
const list = async (host: string) => {
  const res = await app.request(`http://${host}/v1/terminals`, { headers: await headers() });
  expect(res.status).toBe(200);
  return ((await res.json()) as { items: Array<{ id: string; name: string }> }).items;
};

describe("every table is tenant-scoped", () => {
  it("has tenant_id, forced row-level security and a policy, but the instance's own tables", async () => {
    const client = await asSystem(() => t.pool.connect());
    try {
      expect(await unscopedTables(client, "public", INSTANCE_TABLES)).toEqual([]);
    } finally {
      client.release();
    }
  });
});

describe("the operator's scopes", () => {
  // One external issuer serves every tenant, so its token reaches each address.
  it("count only at the default tenant's address", async () => {
    const authorization = `Bearer ${await local.sign({
      claims: { scope: "olliefms:instance:read olliefms:instance:write olliefms:terminals:read" },
    })}`;
    const at = (host: string, path: string, method = "GET") =>
      app.request(`http://${host}${path}`, { method, headers: { ...json, authorization } });
    const listed = await at("a.test", "/v1/instance/tenants");
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as { items: unknown[] }).items).toHaveLength(3);
    expect((await at("b.test", "/v1/instance/tenants")).status).toBe(403);
    expect((await at("b.test", "/v1/instance/tenants/c/suspension", "DELETE")).status).toBe(403);
    const me = (await (await at("b.test", "/v1/me")).json()) as { scopes: string[] };
    expect(me.scopes).toEqual(["olliefms:terminals:read"]);
  });

  it("suspend and resume another tenant, which takes effect at its address", async () => {
    const authorization = `Bearer ${await local.sign({ claims: { scope: "olliefms:instance:write" } })}`;
    const set = (method: string) =>
      app.request("http://a.test/v1/instance/tenants/c/suspension", { method, headers: { authorization } });
    expect(((await (await set("DELETE")).json()) as { status: string }).status).toBe("active");
    expect(((await (await set("PUT")).json()) as { status: string }).status).toBe("suspended");
  });
});

describe("a token with only the operator's scopes", () => {
  it("provisions nobody at another tenant's address, as if it had none", async () => {
    const provisioning = buildApp({
      db: t.db,
      config: loadConfig({
        DATABASE_URL: t.url,
        AUTH_SECRET: "t".repeat(40),
        PUBLIC_BASE_URL: RESOURCE,
        RP_ID: "localhost",
        OIDC_ISSUER: local.issuer,
        OIDC_PROVISIONING: "create",
        RATE_LIMIT: "off",
      }),
      version: "test",
      driverProfileIdFor: async () => null,
      eventBus: bus,
      notificationBus: bus.notifications,
      tenancy,
    });
    const authorization = `Bearer ${await local.sign({
      claims: { sub: "stranger", scope: "olliefms:instance:write" },
    })}`;
    const res = await provisioning.request("http://b.test/v1/me", { headers: { authorization } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { type: string }).type).toContain("principal_not_provisioned");
    const { rows } = await asSystem(() => t.pool.query("select 1 from principal where subject = 'stranger'"));
    expect(rows).toEqual([]);
  });
});

describe("a module that serves the whole server", () => {
  it("is there for the operator's tenant only, and no other can switch it", async () => {
    const about = { publisher: "test", version: "1.0.0", license: "Apache-2.0", coreApi: "^0.3.0" };
    const defs: Record<string, ReturnType<typeof defineModule>> = {
      addresses: defineModule({
        ...about,
        name: "addresses",
        title: "Addresses",
        tenancy: { resolve: async () => ({ notFound: true }) },
      }),
      addon: defineModule({ ...about, name: "addon", title: "Add-on" }),
    };
    const modules = createModuleHost({
      db: t.db,
      modules: await loadModules(Object.keys(defs), async (name) => ({ default: defs[name] })),
      secretKey: null,
    });
    const served = buildApp({
      db: t.db,
      config: loadConfig({
        DATABASE_URL: t.url,
        AUTH_SECRET: "t".repeat(40),
        PUBLIC_BASE_URL: RESOURCE,
        RP_ID: "localhost",
        OIDC_ISSUER: local.issuer,
        RATE_LIMIT: "off",
      }),
      version: "test",
      driverProfileIdFor: async () => null,
      eventBus: bus,
      notificationBus: bus.notifications,
      tenancy,
      modules,
    });
    const authorization = `Bearer ${await local.sign({ claims: { scope: "olliefms:system:admin" } })}`;
    const ask = (host: string, method: string, path: string, body?: unknown) =>
      served.request(`http://${host}/v1/modules${path}`, {
        method,
        headers: { ...json, authorization },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const names = async (host: string) =>
      ((await (await ask(host, "GET", "")).json()) as { items: { name: string }[] }).items.map((m) => m.name);
    expect(await names("a.test")).toEqual(["addresses", "addon"]);
    expect(await names("b.test")).toEqual(["addon"]);

    for (const [method, path, body] of [
      ["GET", "/addresses"],
      ["PATCH", "/addresses", { enabled: true }],
      ["GET", "/addresses/settings"],
      ["PUT", "/addresses/settings", {}],
      ["POST", "/addresses/connect", {}],
      ["GET", "/addresses/connect/callback?state=x"],
      ["DELETE", "/addresses/connect"],
    ] as const) {
      const [here, unknown] = await Promise.all([
        ask("b.test", method, path, body),
        ask("b.test", method, path.replace("addresses", "nosuch"), body),
      ]);
      expect(here.status, `${method} ${path}`).toBe(404);
      // The same as for a module that isn't loaded, so nothing tells that it is there.
      const { instance: _, ...said } = (await here.json()) as Record<string, unknown>;
      expect(await unknown.json(), `${method} ${path}`).toMatchObject(said);
    }
    expect((await ask("b.test", "PATCH", "/addon", { enabled: true })).status).toBe(200);
    expect((await ask("a.test", "PATCH", "/addresses", { enabled: true })).status).toBe(200);
  });
});

describe("requests", () => {
  it("lets an app on another address read that nobody has this one", async () => {
    const origin = "https://nobody.driver.test";
    const ask = (host: string, path: string, method = "GET") =>
      app.request(`http://${host}${path}`, { method, headers: { origin } });
    hosts.set("gone.test", "01a00000-0000-7000-8000-000000000000");
    const { id } = await createTenant(t.db, { slug: "deleted", name: "Deleted" });
    await t.pool.query(
      `update tenant set closed_from = now() - interval '2 days', closed_reason = 'canceled',
         delete_after = now() - interval '1 day', delete_reason = 'requested', deleted_at = now() where id = $1`,
      [id],
    );
    hosts.set("deleted.test", id);
    for (const host of ["nowhere.test", "gone.test", "deleted.test"]) {
      const res = await ask(host, "/v1/brand");
      expect(res.status, host).toBe(404);
      expect(await res.text(), host).toBe("");
      expect(res.headers.get("access-control-allow-origin"), host).toBe("*");
      expect((await ask(host, "/v1/brand", "HEAD")).headers.get("access-control-allow-origin")).toBe("*");
      for (const [path, method] of [
        ["/v1/terminals", "GET"],
        ["/v1/brand", "POST"],
      ] as const)
        expect((await ask(host, path, method)).headers.get("access-control-allow-origin"), path).toBeNull();
    }
    hosts.delete("gone.test");
    hosts.delete("deleted.test");
    // A company that is there still answers its own apps only.
    const known = await ask("a.test", "/v1/brand");
    expect(known.status).toBe(200);
    expect(known.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("answers an unknown host 404 with no body, and a suspended tenant 403", async () => {
    const unknown = await app.request("http://nowhere.test/v1/terminals", { headers: await headers() });
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toBe("");
    const off = await app.request("http://c.test/v1/terminals", { headers: await headers() });
    expect(off.status).toBe(403);
    expect(((await off.json()) as { type: string }).type).toContain("tenant-suspended");
  });

  it("lets the company's own apps read that it is suspended, and no other page", async () => {
    const cors = buildApp({
      db: t.db,
      config: loadConfig({
        DATABASE_URL: t.url,
        AUTH_SECRET: "t".repeat(40),
        PUBLIC_BASE_URL: RESOURCE,
        RP_ID: "localhost",
        OIDC_ISSUER: local.issuer,
        CORS_ORIGINS: "https://app.test",
        RATE_LIMIT: "off",
      }),
      version: "test",
      driverProfileIdFor: async () => null,
      eventBus: bus,
      notificationBus: bus.notifications,
      tenancy,
    });
    const ask = (origin: string, method = "GET", path = "/v1/brand") =>
      cors.request(`http://c.test${path}`, {
        method,
        headers: { origin, ...(method === "OPTIONS" && { "access-control-request-method": "GET" }) },
      });
    for (const path of ["/v1/brand", "/v1/me", "/v1/no-such-path"]) {
      const res = await ask("https://app.test", "GET", path);
      expect(res.status, path).toBe(403);
      expect(((await res.json()) as { type: string }).type, path).toContain("tenant-suspended");
      expect(res.headers.get("access-control-allow-origin"), path).toBe("https://app.test");
      // A request with a credential is only sent once this is answered.
      expect((await ask("https://app.test", "OPTIONS", path)).status, path).toBe(204);
    }
    const foreign = await ask("https://elsewhere.test");
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get("access-control-allow-origin")).toBeNull();
    // What is outside the API is refused as well.
    expect((await ask("https://app.test", "GET", "/")).status).toBe(403);
  });

  it("keeps each tenant's rows to itself, names unique per tenant only", async () => {
    const a = await post("a.test", "Yard");
    expect(a.status).toBe(201);
    const b = await post("b.test", "Yard");
    expect(b.status).toBe(201);
    const aId = ((await a.json()) as { id: string }).id;
    const bId = ((await b.json()) as { id: string }).id;
    expect((await list("a.test")).map((x) => x.id)).toEqual([aId]);
    expect((await list("b.test")).map((x) => x.id)).toEqual([bId]);
    // Another tenant's id is not found, read or written.
    const cross = await app.request(`http://b.test/v1/terminals/${aId}`, { headers: await headers() });
    expect(cross.status).toBe(404);
    const patched = await app.request(`http://b.test/v1/terminals/${aId}`, {
      method: "PATCH",
      headers: await headers(),
      body: JSON.stringify({ notes: "mine now" }),
    });
    expect(patched.status).toBe(404);
    // A duplicate within one tenant is still refused.
    expect((await post("a.test", "yard")).status).toBe(409);
  });
});

// The main flows in two tenants side by side (T20): each sees only its own
// records, and an id from the other tenant answers as if it did not exist (T8).
describe("main flows", () => {
  const FLOW_SCOPES = [
    "customers:read",
    "customers:write",
    "facilities:read",
    "facilities:write",
    "loads:read",
    "loads:write",
    "rates:read",
    "rates:write",
    "trips:read",
    "trips:write",
    "webhooks:read",
    "webhooks:write",
    "events:read",
    "stops:write",
  ]
    .map((s) => `olliefms:${s}`)
    .join(" ");
  const send = async (host: string, method: string, path: string, body?: unknown) =>
    app.request(`http://${host}${path}`, {
      method,
      headers: {
        ...json,
        authorization: `Bearer ${await local.sign({ claims: { scope: FLOW_SCOPES } })}`,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const ok = async (res: Promise<Response>, status = 200) => {
    const r = await res;
    expect(r.status, await r.clone().text()).toBe(status);
    return (await r.json()) as Record<string, unknown> & { id: string };
  };
  const ids = async (host: string, path: string) =>
    ((await ok(send(host, "GET", path))) as unknown as { items: Array<{ id: string }> }).items.map(
      (x) => x.id,
    );

  async function loadIn(host: string) {
    const customer = await ok(send(host, "POST", "/v1/customers", { name: "Same Customer" }), 201);
    const place = (name: string) =>
      ok(
        send(host, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city: "Fort Worth", state: "TX" },
          lat: 33,
          lng: -97,
          timezone: "America/Chicago",
        }),
        201,
      );
    const [from, to] = [await place("Shipper"), await place("Receiver")];
    const load = await ok(
      send(host, "POST", "/v1/loads", {
        customerId: customer.id,
        stops: [
          { type: "pickup", facilityId: from.id, appointmentStart: "2026-12-04T15:00" },
          { type: "delivery", facilityId: to.id, appointmentStart: "2026-12-05T09:00" },
        ],
        rateItems: [{ type: "linehaul", amount: 1000 }],
      }),
      201,
    );
    const stops = load.stops as Array<{ id: string }>;
    const trip = await ok(
      send(host, "POST", "/v1/trips", { stops: stops.map((x) => ({ loadStopId: x.id })) }),
      201,
    );
    const hook = await ok(send(host, "POST", "/v1/webhooks", { url: "https://93.184.215.14/hook" }), 201);
    return { customer, from, load, stops, trip, hook };
  }

  it("keeps customers, facilities, loads, trips and webhooks apart, and refuses the other tenant's ids", async () => {
    const a = await loadIn("a.test");
    const b = await loadIn("b.test");
    // The same names in both tenants: unique per tenant only.
    for (const [path, mine, theirs] of [
      ["/v1/customers", a.customer.id, b.customer.id],
      ["/v1/facilities", a.from.id, b.from.id],
      ["/v1/loads", a.load.id, b.load.id],
      ["/v1/trips", a.trip.id, b.trip.id],
      ["/v1/webhooks", a.hook.id, b.hook.id],
    ] as const) {
      const seen = await ids("a.test", path);
      expect(seen, path).toContain(mine);
      expect(seen, path).not.toContain(theirs);
      expect((await send("a.test", "GET", `${path}/${theirs}`)).status, path).toBe(404);
    }
    // Writes that name another tenant's records find nothing.
    expect((await send("a.test", "PATCH", `/v1/loads/${b.load.id}`, { commodity: "x" })).status).toBe(404);
    expect(
      (await send("a.test", "POST", "/v1/loads", { customerId: b.customer.id, stops: [] })).status,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (await send("a.test", "POST", "/v1/trips", { stops: b.stops.map((x) => ({ loadStopId: x.id })) }))
        .status,
    ).toBeGreaterThanOrEqual(400);
    // Trip numbers count per tenant.
    expect(a.trip.tripNumber).toBeDefined();
    expect(a.trip.tripNumber).toBe(b.trip.tripNumber);
    // Nothing was written across: tenant B's records are untouched.
    const bLoad = await ok(send("b.test", "GET", `/v1/loads/${b.load.id}`));
    expect(bLoad.commodity ?? null).toBeNull();
  });
});

describe("the database", () => {
  it("shows code outside any tenant nothing, and refuses its inserts", async () => {
    const seen = await t.db.select({ id: terminal.id }).from(terminal);
    expect(seen).toEqual([]);
    const err = await t.db
      .execute(sql`insert into tenant_setting (key, value) values ('probe', '1'::jsonb)`)
      .catch((e: Error) => e);
    expect(String((err as Error).cause)).toMatch(/row-level security|tenant_id/);
  });

  it("refuses a row written for another tenant", async () => {
    const err = await runInTenant(tenantB, () =>
      t.db.execute(
        sql`insert into tenant_setting (tenant_id, key, value) values (${DEFAULT_TENANT_ID}, 'probe', '1'::jsonb)`,
      ),
    ).catch((e: Error) => e);
    expect(String((err as Error).cause)).toMatch(/row-level security/);
  });

  it("lets system work see every tenant", async () => {
    const all = await asSystem(() => t.db.select({ id: terminal.id }).from(terminal));
    expect(all.length).toBeGreaterThanOrEqual(2);
  });

  it("keys the default tenant's locks as before, and another tenant's apart", async () => {
    const keyAs = async (tenant: string) =>
      runInTenant(tenant, async () => {
        const { rows } = await t.db.execute<{ k: string }>(
          sql`select ${tenantLockKey(TERMINAL_WRITE_LOCK)}::text as k`,
        );
        return rows[0]?.k;
      });
    expect(await keyAs(DEFAULT_TENANT_ID)).toBe(String(TERMINAL_WRITE_LOCK));
    expect(await keyAs(tenantB)).not.toBe(String(TERMINAL_WRITE_LOCK));
  });
});

describe("jobs", () => {
  it("run as the tenant that queued them, and instance jobs as system work", async () => {
    const ran: Array<string | undefined> = [];
    const runner = createJobRunner({
      db: t.db,
      handlers: [
        {
          kind: "test.tenant",
          lane: "default",
          maxAttempts: 1,
          backoff: { baseMs: 1, capMs: 1 },
          run: async () => {
            ran.push(currentTenantId() ?? "system");
          },
        },
      ],
    });
    // One dedupe key in each tenant: two jobs, not one.
    for (const id of [DEFAULT_TENANT_ID, tenantB]) {
      await runInTenant(id, () => enqueue(t.db, { kind: "test.tenant", dedupeKey: "same", maxAttempts: 1 }));
    }
    await asSystem(() => enqueue(t.db, { kind: "test.tenant", dedupeKey: "same", maxAttempts: 1 }));
    while (await runner.runOnce()) {}
    expect(ran.sort()).toEqual([DEFAULT_TENANT_ID, tenantB, "system"].sort());
  });

  it("holds a suspended tenant's jobs", async () => {
    const ran: string[] = [];
    const runner = createJobRunner({
      db: t.db,
      handlers: [
        {
          kind: "test.held",
          lane: "default",
          maxAttempts: 1,
          backoff: { baseMs: 1, capMs: 1 },
          run: async () => {
            ran.push(currentTenantId() ?? "system");
          },
        },
      ],
    });
    await runInTenant(suspended, () => enqueue(t.db, { kind: "test.held", maxAttempts: 1 }));
    expect(await runner.runOnce()).toBe(false);
    expect(ran).toEqual([]);
  });
});

describe("the event bus", () => {
  it("sends a subscriber its own tenant's events only", async () => {
    const got: EventRow[] = [];
    const unsubscribe = runInTenant(tenantB, () => bus.subscribe((e) => got.push(e)));
    const write = (tenant: string, id: string) =>
      runInTenant(tenant, () =>
        writeEvent(t.db, {
          type: "terminal.updated",
          entityKind: "terminal",
          entityId: id,
          actor: { kind: "system" },
          payload: {},
        }),
      );
    await write(DEFAULT_TENANT_ID, "00000000-0000-7000-8000-00000000000a");
    await write(tenantB, "00000000-0000-7000-8000-00000000000b");
    await expect.poll(() => got.length, { timeout: 5000 }).toBe(1);
    await new Promise((r) => setTimeout(r, 200));
    unsubscribe();
    expect(got.map((e) => e.entityId)).toEqual(["00000000-0000-7000-8000-00000000000b"]);
  });
});

describe("truck tablets", () => {
  it("keeps each tenant's choices and pairing codes its own", async () => {
    const SCOPES = [
      SCOPE.devicesRead,
      SCOPE.devicesWrite,
      SCOPE.assetsRead,
      SCOPE.assetsWrite,
      ...TRUCK_DEVICE_SCOPES,
    ];
    const claims = { scope: SCOPES.map((s) => `olliefms:${s}`).join(" ") };
    const send = async (host: string, method: string, path: string, body?: unknown) => {
      const res = await app.request(`http://${host}${path}`, {
        method,
        headers: { ...json, authorization: `Bearer ${await local.sign({ claims })}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    const made = await send("a.test", "POST", "/v1/trucks", { unitNumber: "TAB-1" });
    expect(made.status).toBe(201);
    const truckId = made.body.id as string;
    expect((await send("a.test", "PATCH", "/v1/settings/truck-tablets", { photos: true })).status).toBe(200);
    expect((await send("b.test", "GET", "/v1/settings/truck-tablets")).body.own).toEqual({});
    const own = `/v1/trucks/${truckId}/tablet-settings`;
    expect((await send("a.test", "PATCH", own, { hours: false })).status).toBe(200);
    expect((await send("b.test", "GET", own)).status).toBe(404);
    expect((await send("b.test", "PATCH", own, { hours: true })).status).toBe(404);

    const codes = "/v1/devices/pairing-codes";
    expect((await send("b.test", "POST", codes, { truckId, name: "x" })).status).toBe(409);
    const code = await send("a.test", "POST", codes, { truckId, name: "x" });
    expect(code.status).toBe(201);
    const pairing = code.body.pairing as { id: string };
    expect((await send("b.test", "GET", `${codes}/${pairing.id}`)).status).toBe(404);
    expect((await send("b.test", "DELETE", `${codes}/${pairing.id}`)).status).toBe(404);
    expect((await send("b.test", "POST", "/v1/devices/pair", { code: code.body.code })).status).toBe(401);
    expect((await send("a.test", "POST", "/v1/devices/pair", { code: code.body.code })).status).toBe(200);
  });
});

describe("the document store", () => {
  it("keeps the default tenant's files where they were and another tenant's apart", async () => {
    const root = await mkdtemp(join(tmpdir(), "blobs-"));
    try {
      const store = fsBlobStore(root);
      const sha = "a".repeat(64);
      await runInTenant(DEFAULT_TENANT_ID, () => store.put(sha, new Uint8Array([1])));
      expect(await runInTenant(tenantB, () => store.has(sha))).toBe(false);
      await runInTenant(tenantB, () => store.put(sha, new Uint8Array([2])));
      expect(await runInTenant(tenantB, () => store.get(sha))).toEqual(new Uint8Array([2]));
      expect(await runInTenant(DEFAULT_TENANT_ID, () => store.get(sha))).toEqual(new Uint8Array([1]));
      const listed = async (tenant: string) => {
        const out: string[] = [];
        await runInTenant(tenant, async () => {
          for await (const item of store.list()) out.push(item.sha256);
        });
        return out;
      };
      expect(await listed(DEFAULT_TENANT_ID)).toEqual([sha]);
      expect(await listed(tenantB)).toEqual([sha]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
