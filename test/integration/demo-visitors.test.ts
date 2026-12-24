import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { type Config, loadConfig } from "../../src/config.js";
import { toWire } from "../../src/core/auth/prefix.js";
import { allScopes } from "../../src/core/auth/scopes.js";
import {
  customer,
  driver,
  facility,
  invoice,
  job,
  load,
  position,
  routeLeg,
  tenant,
  trip,
  truck,
} from "../../src/db/schema/index.js";
import { driveFleet } from "../../src/demo/drive.js";
import { fleetOf } from "../../src/demo/fleet.js";
import { driveVisits, pauseAfter } from "../../src/demo/jobs.js";
import {
  keepSpares,
  startVisit,
  sweepVisits,
  VISIT_IDLE_MS,
  whileUploading,
} from "../../src/demo/visitors.js";
import { blobStoreFor } from "../../src/documents/blobStore.js";
import { driverProfileIdFor } from "../../src/drivers/store.js";
import { createEventBus } from "../../src/events/bus.js";
import { perTenantAuthServer } from "../../src/idp/authServer.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { createUserAccount } from "../../src/idp/users.js";
import { enqueue } from "../../src/jobs/queue.js";
import { createJobRunner, type JobHandler } from "../../src/jobs/runner.js";
import { ownMap } from "../../src/routing/highways.js";
import { demoRouteHandlers, ROUTE_JOB, routeHandler } from "../../src/routing/job.js";
import type { TruckRouter } from "../../src/routing/router.js";
import { asSystem, DEFAULT_TENANT_ID, runInTenant, setFallbackTenant } from "../../src/tenancy/context.js";
import { endVisitorDemo } from "../../src/tenancy/deletion.js";
import { forgetGoneTenants } from "../../src/tenancy/gone.js";
import type { Tenancy } from "../../src/tenancy/provider.js";
import { findTenantBySlug, visitorDemos } from "../../src/tenancy/store.js";
import { knownTenantIds, noteTenant, tenantConfig } from "../../src/tenancy/urls.js";
import { cli } from "../helpers/cli.js";
import { startTestDb, type TestDb } from "../helpers/db.js";
import { pkce } from "../helpers/oauth.js";

// Demos made for each visitor (docs/operations/demo-company.md): one press in,
// and only there; trucks that drive by themselves; and a reset that touches
// nothing but the demo it is for.

let t: TestDb;
let bus: Awaited<ReturnType<typeof createEventBus>>;
let app: ReturnType<typeof buildApp>;
let config: Config;

const tenancy: Tenancy = {
  multiTenant: true,
  resolve: async ({ host }) => {
    if (host === "localhost") return { tenant: DEFAULT_TENANT_ID };
    const row = await findTenantBySlug(t.db, host.split(".")[0] ?? "");
    return row ? { tenant: row.id } : { notFound: true };
  },
};

beforeAll(async () => {
  t = await startTestDb();
  bus = await createEventBus(t.db, t.pool);
  const clients = join(mkdtempSync(join(tmpdir(), "clients-")), "clients.json");
  writeFileSync(
    clients,
    JSON.stringify({
      clients: [
        {
          clientId: "office",
          name: "Office",
          authMethod: "none",
          redirectUris: ["{base_url}/callback"],
          firstParty: true,
        },
      ],
    }),
  );
  config = loadConfig({
    DOCUMENT_STORE_PATH: mkdtempSync(join(tmpdir(), "blobs-")),
    IDP_TENANT_CLIENTS_FILE: clients,
    DATABASE_URL: t.url,
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: "http://localhost:3000",
    RP_ID: "localhost",
    RATE_LIMIT: "off",
    VAPID_SUBJECT: "mailto:ops@example.com",
    DEMO_VISITOR_URL: "https://{tenant}.fleet.test",
    OFFICE_APP_URL: "{base_url}/sign-in",
    DRIVER_APP_URL: "https://{tenant}.driver.fleet.test/sign-in",
    DEMO_VISITORS_MAX: "3",
    DEMO_PRIVACY_URL: "https://fleet.test/privacy",
  });
  app = buildApp({
    db: t.db,
    builtin: createBuiltinAccounts({ db: t.db, config }),
    config,
    version: "test",
    driverProfileIdFor: (id) => driverProfileIdFor(t.db, id),
    eventBus: bus,
    notificationBus: bus.notifications,
    tenancy,
  });
  for (const [slug, ...more] of [["demo", "--demo"], ["real"]] as const) {
    const r = await cli(t, [
      "tenant",
      "create",
      slug as string,
      "--name",
      `${slug} Trucking`,
      "--base-url",
      `https://${slug}.fleet.test`,
      ...more,
    ]);
    expect(r.stderr).toBe("");
  }
  setFallbackTenant(DEFAULT_TENANT_ID);
}, 120_000);
afterAll(async () => {
  await bus?.stop();
  await t?.stop();
});

const get = (url: string, cookie = "") => app.request(url, { headers: { cookie } });
const cookiesOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((l) => l.split(";")[0])
    .join("; ");
const post = (url: string, form: Record<string, string>, cookie: string, origin = new URL(url).origin) =>
  app.request(url, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
const csrfOf = (page: string) => /name="csrf" value="([^"]+)"/.exec(page)?.[1] ?? "";

// Spares are made by a job, never by the visitor's own request.
const accounts = () => createBuiltinAccounts({ db: t.db, config }).visitorAccounts;
const makeSpare = () => asSystem(() => keepSpares(t.db, config, accounts()));
const live = async () => (await asSystem(() => visitorDemos(t.db))).filter((d) => d.deletedAt === null);
async function press(role = "owner") {
  const page = await get("https://demo.fleet.test/idp/demo");
  const jar = cookiesOf(page);
  const res = await post(
    "https://demo.fleet.test/idp/demo/start",
    { csrf: csrfOf(await page.text()), role },
    jar,
  );
  return { res, jar };
}

async function start(role = "owner") {
  if (!(await live()).some((d) => d.demoReadyAt && !d.demoUsedAt)) expect(await makeSpare()).toBe(true);
  const page = await get("https://demo.fleet.test/idp/demo");
  const jar = cookiesOf(page);
  const res = await post(
    "https://demo.fleet.test/idp/demo/start",
    { csrf: csrfOf(await page.text()), role },
    jar,
  );
  expect(res.status).toBe(200);
  const url = new URL(res.headers.get("location") as string);
  const slug = url.hostname.split(".")[0] as string;
  const row = await findTenantBySlug(t.db, slug);
  return { url, slug, id: row?.id as string, jar: `${jar}; ${cookiesOf(res)}` };
}

// Signs in to the office app from the visitor's session, as the app does.
async function tokenOf(slug: string, cookie: string) {
  const base = `https://${slug}.fleet.test`;
  const { verifier, challenge } = pkce();
  const authorize = await app.request(
    `${base}/idp/oauth2/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: "office",
      redirect_uri: `${base}/callback`,
      scope: ["openid", ...allScopes().map((x) => toWire(x, config.scopePrefix))].join(" "),
      state: "s",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: base,
    })}`,
    { headers: { cookie, accept: "text/html" } },
  );
  const location = authorize.headers.get("location") as string;
  const code = new URL(location, base).searchParams.get("code");
  if (!code && cookie) throw new Error(`${authorize.status} ${location} ${cookie}`);
  if (!code) return { location, token: undefined };
  const res = await app.request(`${base}/idp/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: `${base}/callback`,
      client_id: "office",
      resource: base,
    }).toString(),
  });
  const body = (await res.json()) as { access_token?: string };
  if (!body.access_token) throw new Error(JSON.stringify(body));
  return { location, token: body.access_token };
}
async function enter(d: { slug: string }, role: string) {
  const res = await get(`https://${d.slug}.fleet.test/idp/demo/enter?as=${role}`);
  return { status: res.status, to: res.headers.get("location"), cookie: cookiesOf(res) };
}
const as = async (d: { slug: string }, role: string) => {
  const { token } = await tokenOf(d.slug, (await enter(d, role)).cookie);
  return async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`https://${d.slug}.fleet.test${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
  };
};
const idOf = async (slug: string) => (await findTenantBySlug(t.db, slug))?.id as string;
const usedAgo = (id: string, ms: number) =>
  t.db.execute(
    sql`update tenant set demo_used_at = now() - ${`${ms} milliseconds`}::interval, demo_given_at = demo_given_at - ${`${ms} milliseconds`}::interval, created_at = created_at - ${`${ms} milliseconds`}::interval where id = ${id}`,
  );
const endedAgo = (id: string) =>
  t.db.execute(
    sql`update tenant set deleted_at = deleted_at - interval '5 minutes', closed_from = closed_from - interval '6 minutes', delete_after = delete_after - interval '6 minutes' where id = ${id}`,
  );
const store = () => blobStoreFor(config.documents);

type Visitor = Awaited<ReturnType<typeof start>>;
let first: Visitor;
describe("a demo of the visitor's own", () => {
  it("starts at a press on the front door, with trucks at work and books behind them", async () => {
    const page = await (await get("https://demo.fleet.test/idp/demo")).text();
    for (const role of ["owner", "dispatcher", "driver"]) expect(page).toContain(`value="${role}"`);
    expect(page).toContain('href="https://fleet.test/privacy"');
    first = await start("owner");
    expect(first.slug).toMatch(/^demo-[a-z2-7]{12}$/);
    await runInTenant(first.id, async () => {
      const trips = await t.db.select().from(trip);
      expect(trips.filter((x) => x.status === "completed").length).toBeGreaterThanOrEqual(16);
      // A truck may be between two loads.
      expect(
        trips.filter((x) => ["dispatched", "in_transit"].includes(x.status)).length,
      ).toBeGreaterThanOrEqual(9);
      expect((await t.db.select().from(invoice)).length).toBeGreaterThan(10);
      expect((await t.db.select().from(position)).length).toBeGreaterThan(5);
    });
  });

  it("starts with a company that runs well: a truck or two late, the rest on time", async () => {
    const owner = await as(first, "owner");
    type Item = { kind: string; title?: string; subject: { type: string } };
    const list = async () =>
      ((await owner("GET", "/v1/attention?section=trips&limit=100")).body.items as Item[]).filter((x) =>
        /late|hours|appointment/.test(x.kind),
      );
    // The first answer may leave out plans still being made.
    await list();
    await new Promise((done) => setTimeout(done, 3_000));
    const late = await list();
    expect(late.length).toBeGreaterThanOrEqual(1);
    expect(late.length).toBeLessThanOrEqual(3);
  });

  it("lets each role in without a password, to the app it uses", async () => {
    const home = `https://${first.slug}.fleet.test`;
    expect(await enter(first, "owner")).toMatchObject({ status: 303, to: `${home}/sign-in` });
    expect((await enter(first, "dispatcher")).to).toBe(`${home}/sign-in`);
    expect((await enter(first, "driver")).to).toBe(`https://${first.slug}.driver.fleet.test/sign-in`);
    expect((await enter(first, "admin")).status).toBe(400);
    const me = await (await as(first, "driver"))("GET", "/v1/me");
    expect(me.body).toMatchObject({ username: "demo-driver", driverProfileId: expect.any(String) });
    const trips = await (await as(first, "driver"))("GET", "/v1/trips");
    expect(trips.status).toBe(200);
    expect((await (await as(first, "owner"))("GET", "/v1/me")).body).toMatchObject({
      username: "demo-owner",
    });
  });

  it("has the three buttons, and nothing else, on its sign-in page", async () => {
    const { location } = await tokenOf(first.slug, "");
    const base = `https://${first.slug}.fleet.test`;
    const page = await get(new URL(location, base).href);
    const jar = cookiesOf(page);
    const text = await page.text();
    expect(text).not.toContain("password");
    expect(text).toContain('href="https://fleet.test/privacy"');
    const query = new URL(location, base).search.slice(1);
    const form = { csrf: csrfOf(text), oauth_query: query };
    const wrong = await post(
      `${base}/idp/sign-in`,
      { ...form, method: "password", username: "demo-owner", password: "x" },
      jar,
    );
    expect(wrong.status).toBe(400);
    const res = await post(`${base}/idp/sign-in`, { ...form, method: "demo", role: "dispatcher" }, jar);
    expect(res.status).toBe(200);
    expect(new URL(res.headers.get("location") as string).searchParams.get("code")).toBeTruthy();
    expect(cookiesOf(res)).toContain("session_token");
  });

  it("is gone back to from the front door until it ends", async () => {
    const page = await get("https://demo.fleet.test/idp/demo", first.jar);
    const text = await page.text();
    expect(text).toContain("/idp/demo/return");
    const res = await post(
      "https://demo.fleet.test/idp/demo/return",
      { csrf: csrfOf(text), role: "driver" },
      first.jar,
    );
    expect(new URL(res.headers.get("location") as string).host).toBe(`${first.slug}.fleet.test`);
  });

  it("lets the owner add trucks and pair a tablet, but not touch accounts or send anything", async () => {
    const owner = await as(first, "owner");
    const yards = (await owner("GET", "/v1/terminals")).body as unknown as { items: Array<{ id: string }> };
    const made = await owner("POST", "/v1/trucks", { unitNumber: "900", terminalId: yards.items[0]?.id });
    expect(made).toMatchObject({ status: 201 });
    const code = await owner("POST", "/v1/devices/pairing-codes", { truckId: made.body.id, name: "Tablet" });
    expect(code.status).toBe(201);
    const pair = await app.request(`https://${first.slug}.fleet.test/v1/devices/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: code.body.code }),
    });
    expect(pair.status).toBe(200);
    const { device } = (await pair.json()) as { device: { id: string } };
    expect((await owner("POST", `/v1/devices/${device.id}/revoke`)).status).toBeLessThan(300);
    // Apps ask nobody for alerts that would never come.
    expect(await owner("GET", "/v1/push/key")).toMatchObject({
      status: 404,
      body: { type: expect.stringContaining("push-off"), detail: expect.stringContaining("demo") },
    });
    for (const [method, path] of [
      ["POST", "/v1/idp/users"],
      ["POST", "/v1/idp/clients"],
      ["POST", "/v1/webhooks"],
      ["PATCH", "/v1/system/brand"],
      ["PUT", "/v1/system/email/smtp"],
      ["GET", "/v1/export"],
    ] as const) {
      const r = await owner(method, path, method === "GET" ? undefined : {});
      expect([r.status, r.body.type ?? r.body.code], path).toEqual([
        403,
        expect.stringContaining("demo-blocked"),
      ]);
    }
  });

  it("goes in one press and out in none for anyone else's company", async () => {
    for (const host of ["real", "demo"]) {
      expect((await get(`https://${host}.fleet.test/idp/demo/enter?as=owner`)).status).toBe(404);
    }
    expect((await get("https://real.fleet.test/idp/demo")).status).toBe(404);
    expect((await get("http://localhost:3000/idp/demo")).status).toBe(404);
    const page = await get("https://demo.fleet.test/idp/demo");
    const jar = cookiesOf(page);
    const csrf = csrfOf(await page.text());
    expect((await post("https://real.fleet.test/idp/demo/start", { csrf, role: "owner" }, jar)).status).toBe(
      404,
    );
    const foreign = await post(
      "https://demo.fleet.test/idp/demo/start",
      { csrf, role: "owner" },
      jar,
      "https://evil.test",
    );
    expect(foreign.status).toBe(403);
    expect(
      (await post("https://demo.fleet.test/idp/demo/start", { csrf: "x", role: "owner" }, jar)).status,
    ).toBe(403);

    // Even with accounts of the same names, and with the page's own checks passed.
    const real = await idOf("real");
    const server = perTenantAuthServer(t.db, tenantConfig(config));
    await runInTenant(real, async () => {
      await t.db.transaction((tx) =>
        createUserAccount(tx, tenantConfig(config), { username: "demo-owner", roles: ["owner"] }),
      );
      const res = await server.handler(
        new Request("https://real.fleet.test/idp/sign-in/demo", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "https://real.fleet.test" },
          body: JSON.stringify({ role: "owner" }),
        }),
      );
      expect(res.status).toBe(401);
      expect(res.headers.getSetCookie()).toEqual([]);
    });
  });

  it("cannot be made of a company that exists", async () => {
    for (const slug of ["real", "demo"]) {
      const id = await idOf(slug);
      await expect(
        t.db.update(tenant).set({ demo: true, demoEndsAt: new Date() }).where(eq(tenant.id, id)),
      ).rejects.toThrow();
      expect(await endVisitorDemo(t.db, id)).toBe(false);
      await expect(t.db.delete(tenant).where(eq(tenant.id, id))).rejects.toThrow();
    }
  });
});

describe("its trucks", () => {
  it("drive on, deliver and get more work, all but the visitor's own", async () => {
    await runInTenant(first.id, async () => {
      const fleet = await fleetOf(t.db);
      const mine = fleet?.crews[0]?.truckId as string;
      const done = async () =>
        (await t.db.select().from(trip).where(eq(trip.status, "completed"))).map((x) => x.truckId);
      const before = await done();
      const [own] = await t.db
        .select()
        .from(trip)
        .where(and(eq(trip.truckId, mine), isNull(trip.completedAt)));
      expect(own?.status).toBe("dispatched");
      const own1 = async () =>
        (
          await t.db
            .select()
            .from(trip)
            .where(eq(trip.id, own?.id as string))
        )[0]?.status;
      await driveFleet(t.db, new Date(Date.now() + 3 * 3_600_000));
      expect(await own1()).toBe("dispatched");
      await driveFleet(t.db, new Date(Date.now() + 12 * 3_600_000));
      expect((await done()).length).toBeGreaterThan(before.length + 5);
      // Forgotten for hours: put aside, and there is a new one to try things on.
      expect(await own1()).toBe("completed");
      const next = await t.db
        .select()
        .from(trip)
        .where(and(eq(trip.truckId, mine), eq(trip.status, "dispatched")));
      expect(next).toHaveLength(1);
      const speeds = (await t.db.select().from(position)).map((p) => p.speedMph ?? 0);
      expect(Math.max(...speeds)).toBeGreaterThan(50);
      expect(Math.max(...speeds)).toBeLessThan(70);
    });
  });

  it("carry on after a visitor breaks things", async () => {
    await runInTenant(first.id, async () => {
      const fleet = await fleetOf(t.db);
      await t.db
        .update(truck)
        .set({ archivedAt: new Date() })
        .where(eq(truck.id, fleet?.crews[3]?.truckId as string));
      await t.db
        .update(driver)
        .set({ archivedAt: new Date() })
        .where(eq(driver.id, fleet?.crews[4]?.driverId as string));
      const count = (await t.db.select().from(load)).length;
      await driveFleet(t.db, new Date(Date.now() + 30 * 3_600_000));
      expect((await t.db.select().from(load)).length).toBeGreaterThan(count);
    });
  });

  it("move on when no customer is left to haul for, and past a place that is nowhere", async () => {
    await runInTenant(first.id, async () => {
      const at = (hours: number) => new Date(Date.now() + hours * 3_600_000);
      const rolling = () =>
        t.db
          .select({ id: trip.id })
          .from(trip)
          .where(inArray(trip.status, ["dispatched", "in_transit"]));
      // How many are between two trips just now differs from run to run.
      expect((await rolling()).length).toBeGreaterThan(2);
      await t.db.update(customer).set({ archivedAt: new Date() });
      const seen = (await t.db.select().from(position)).length;
      await driveFleet(t.db, at(30.2));
      expect((await t.db.select().from(position)).length).toBeGreaterThan(seen);
      const places = Object.values((await fleetOf(t.db))?.places ?? {});
      await t.db
        .update(facility)
        .set({ lat: null, lng: null, geocodeStatus: "not_found", geocodeSource: null, geocodedAt: null })
        .where(inArray(facility.id, places));
      // Given up on once long late, rather than standing there for ever.
      await driveFleet(t.db, at(70));
      expect(await rolling()).toEqual([]);
      await t.db.update(customer).set({ archivedAt: null });
    });
  });
});

describe("a demo that waited for its visitor", () => {
  it("is given with a new trip for the driver, and a truck that sat still starts where it stopped", async () => {
    expect((await press()).res.status).toBe(503);
    await makeSpare();
    const [spare] = (await live()).filter((d) => !d.demoUsedAt);
    const id = spare?.id as string;
    const trips = () => runInTenant(id, () => t.db.select().from(trip));
    const fleet = await runInTenant(id, () => fleetOf(t.db));
    const crew = fleet?.crews[0];
    const own = async () =>
      (await trips()).filter((x) => x.truckId === crew?.truckId && x.status === "dispatched");
    const [old] = await own();
    await runInTenant(id, () =>
      t.db.execute(sql`update trip set updated_at = now() - interval '2 hours' where id = ${old?.id}`),
    );
    // While it waits, nothing is changed for nobody.
    await runInTenant(id, () => driveFleet(t.db));
    expect((await own()).map((x) => x.id)).toEqual([old?.id]);

    const d = await start("driver");
    expect(d.id).toBe(id);
    await enter(d, "driver");
    const [now, ...more] = await own();
    expect(more).toEqual([]);
    expect(now?.id).not.toBe(old?.id);
    // Not again when they come back in.
    await runInTenant(id, () => driveFleet(t.db));
    expect((await own()).map((x) => x.id)).toEqual([now?.id]);

    // Nobody looked for hours: trips end and begin at one place, and no truck
    // goes back to where it was last seen to start the next.
    await runInTenant(id, async () => {
      await driveFleet(t.db, new Date(Date.now() + 9 * 3_600_000));
      const { rows } = await t.db.execute<{ hours: number }>(sql`
        select extract(epoch from s.actual_arrival - x.dispatched_at)::float / 3600 as hours
        from trip x join trip_stop s on s.trip_id = x.id and s.position = 1
        where x.dispatched_at > now() + interval '1 minute' and s.actual_arrival is not null
          and x.truck_id <> ${crew?.truckId}`);
      expect(rows.length).toBeGreaterThan(2);
      expect(Math.max(...rows.map((r) => Number(r.hours)))).toBeLessThan(0.5);
    });
    await endVisitorDemo(t.db, id);
  }, 60_000);
});

describe("the reset", () => {
  it("leaves a demo in use alone, and takes away an unused one whole, and nothing of anyone else's", async () => {
    const real = await idOf("real");
    const standing = await idOf("demo");
    const counts = async () => {
      const out: Record<string, number> = {};
      const { rows } = await t.pool.query<{ table_name: string }>(
        "select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenant_id'",
      );
      for (const { table_name } of rows) {
        const all = await asSystem(() =>
          t.db.execute<{ id: string; n: number }>(
            sql`select tenant_id::text as id, count(*)::int as n from ${sql.identifier(table_name)} group by 1`,
          ),
        );
        for (const r of all.rows) out[`${r.id} ${table_name}`] = r.n;
      }
      return out;
    };
    const run = () => asSystem(() => sweepVisits(t.db, store()));
    await run();
    expect(await findTenantBySlug(t.db, first.slug)).toMatchObject({ deletedAt: null });
    const before = await counts();
    expect(Object.keys(before).filter((k) => k.startsWith(first.id)).length).toBeGreaterThan(20);

    await usedAgo(first.id, VISIT_IDLE_MS + 60_000);
    await run();
    expect((await findTenantBySlug(t.db, first.slug))?.deletedAt).toBeInstanceOf(Date);
    await endedAgo(first.id);
    expect(await run()).toBe(1);
    expect(await findTenantBySlug(t.db, first.slug)).toBeUndefined();
    const after = await counts();
    expect(Object.keys(after).filter((k) => k.startsWith(first.id))).toEqual([]);
    const others = (all: Record<string, number>) =>
      Object.fromEntries(
        Object.entries(all).filter(([k]) =>
          [real, standing, DEFAULT_TENANT_ID].some((id) => k.startsWith(id)),
        ),
      );
    expect(others(after)).toEqual(others(before));

    // Its cookie leads nowhere now: the page offers a new one.
    const page = await (await get("https://demo.fleet.test/idp/demo", first.jar)).text();
    expect(page).not.toContain("/idp/demo/return");
    expect(page).toContain("The demo you started before has ended");
  });
});

describe("room for visitors", () => {
  const room = (max: number): Config => ({
    ...config,
    demoVisitors: { url: "https://{tenant}.fleet.test", max, privacyUrl: null },
  });
  const from = (network: string | null, max = 3) => asSystem(() => startVisit(t.db, room(max), network));

  it("keeps some ready, each for one visitor, and makes none while somebody waits", async () => {
    const early = await press();
    expect(early.res.status).toBe(503);
    expect(await early.res.text()).toContain("being got ready");
    expect(await live()).toEqual([]);
    // Several servers at once make one at a time.
    const made = await Promise.all([makeSpare(), makeSpare(), makeSpare()]);
    expect(made.filter(Boolean)).toHaveLength(1);
    await makeSpare();
    await makeSpare();
    expect(await makeSpare()).toBe(false);
    const ready = await live();
    expect(ready.map((d) => d.demoUsedAt)).toEqual([null, null, null]);
    // Nobody gets into one that is nobody's yet.
    expect((await get(`https://${ready[0]?.slug}.fleet.test/idp/demo/enter?as=owner`)).status).toBe(404);

    const given = await Promise.all([start(), start(), start()]);
    expect(given.map((d) => d.id).sort()).toEqual(ready.map((d) => d.id).sort());
    const full = await press();
    expect(full.res.status).toBe(503);
    expect(await full.res.text()).toContain("Every demo is in use");

    // One left alone for half an hour makes room, but only when somebody asks.
    const [a, b, c] = given as [Visitor, Visitor, Visitor];
    await usedAgo(b.id, 31 * 60_000);
    expect(await makeSpare()).toBe(false);
    expect((await live()).map((x) => x.id).sort()).toEqual([a.id, b.id, c.id].sort());
    expect((await press()).res.status).toBe(503);
    expect((await live()).map((x) => x.id).sort()).toEqual([a.id, c.id].sort());
    const d = await start();
    expect((await live()).map((x) => x.id).sort()).toEqual([a.id, c.id, d.id].sort());
    await asSystem(() => driveVisits(t.db));
  }, 120_000);

  // Rows only: a demo with nothing in it, given to somebody on this network.
  const given = async (
    network: string | null,
    usedMinutesAgo: number,
    madeMinutesAgo = usedMinutesAgo,
    takenMinutesAgo = usedMinutesAgo,
  ) => {
    const slug = `demo-${Array.from({ length: 12 }, () => "abcdefgh"[Math.floor(Math.random() * 8)]).join("")}`;
    const id = randomUUID();
    await t.db.insert(tenant).values({
      id,
      slug,
      name: "x",
      baseUrl: `https://${slug}.fleet.test`,
      demo: true,
      createdAt: new Date(Date.now() - madeMinutesAgo * 60_000),
      demoEndsAt: new Date(Date.now() + 86_400_000),
    });
    const at = new Date(Date.now() - usedMinutesAgo * 60_000);
    const [row] = await t.db
      .update(tenant)
      .set({
        demoReadyAt: at,
        demoUsedAt: at,
        demoGivenAt: new Date(Date.now() - takenMinutesAgo * 60_000),
        demoNetwork: network && hashed(network),
      })
      .where(eq(tenant.id, id))
      .returning();
    return row?.id as string;
  };
  const hashed = (network: string) =>
    createHmac("sha256", config.authSecret).update(`demo network ${network}`).digest("base64url");
  const alive = async (id: string) => (await live()).some((d) => d.id === id);

  it("gives no network more than its share, and takes from the one with most when all are used", async () => {
    for (const d of await live()) await endVisitorDemo(t.db, d.id);
    const crowd: string[] = [];
    for (let i = 0; i < 4; i += 1) crowd.push(await given("198.51.100.7", 4 - i));
    const alone = await given("203.0.113.9", 25, 90, 90);
    // Four at most from one network on a small server.
    expect(await from("198.51.100.7", 5)).toEqual({ none: "theirs" });
    // Full: the visitor alone keeps theirs, though unused for longer.
    expect(await from("192.0.2.1", 5)).toEqual({ none: "making" });
    expect(await alive(alone)).toBe(true);
    expect(await alive(crowd[0] as string)).toBe(false);
    // With one place free now, asking again takes nobody else's.
    expect(await from("192.0.2.1", 5)).toEqual({ none: "making" });
    expect((await live()).length).toBe(4);
    // Three each is a fair share: nobody's is taken.
    expect(await from("192.0.2.1", 4)).toEqual({ none: "full" });
    const [row] = await t.db.select().from(tenant).where(eq(tenant.id, alone));
    expect(row?.demoNetwork).not.toContain("203.0.113.9");
  });

  it("waits only 10 minutes for one that was opened and left, however long it had stood ready", async () => {
    for (const d of await live()) await endVisitorDemo(t.db, d.id);
    const looked = await given(null, 12, 600);
    expect(await from("192.0.2.1", 1)).toEqual({ none: "making" });
    expect(await alive(looked)).toBe(false);
  });

  it("rests longer after a long run, so many demos in use don't take the database from real companies", () => {
    expect(pauseAfter(200)).toBe(30_000);
    expect(pauseAfter(20_000)).toBe(60_000);
  });

  it("holds only so many files, of a size that is said, two at a time", async () => {
    const d = await start();
    const { token } = await tokenOf(d.slug, (await enter(d, "owner")).cookie);
    const send = (length?: number) =>
      app.request(`https://${d.slug}.fleet.test/v1/documents`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...(length === undefined ? {} : { "content-length": String(length) }),
        },
        body: "{}",
      });
    expect((await send()).status).toBe(411);
    expect((await send(7 * 1024 * 1024)).status).toBe(413);
    await runInTenant(d.id, async () => {
      let finish = () => {};
      const slow = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const two = [whileUploading(() => slow), whileUploading(() => slow)];
      expect((await send(2)).status).toBe(429);
      finish();
      await Promise.all(two);
    });
    expect((await send(2)).status).not.toBe(429);
    await runInTenant(d.id, () =>
      t.db.execute(
        sql`insert into blob (sha256, size, media_type) select lpad(to_hex(i), 64, '0'), 10, 'image/png' from generate_series(1, 60) i`,
      ),
    );
    const res = await send(2);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("demo-full");
  }, 60_000);

  it("forgets, in this process, the companies that are gone", async () => {
    noteTenant({
      id: "0190aaaa-0000-7000-8000-000000000001",
      slug: "gone",
      baseUrl: "https://gone.fleet.test",
    });
    expect(await asSystem(() => forgetGoneTenants(t.db))).toBeGreaterThan(0);
    expect(knownTenantIds()).not.toContain("0190aaaa-0000-7000-8000-000000000001");
    expect(await asSystem(() => forgetGoneTenants(t.db))).toBe(0);
  });
});

describe("a job that reaches outside", () => {
  it("runs in a real company and does something else in either kind of demo", async () => {
    const [visit] = (await asSystem(() => visitorDemos(t.db))).filter((x) => x.deletedAt === null);
    const ran: string[] = [];
    const handler = (kind: string, inDemo: "skip" | (() => Promise<void>)): JobHandler => ({
      kind,
      lane: "delivery",
      maxAttempts: 1,
      backoff: { baseMs: 1, capMs: 1 },
      outside: { inDemo },
      run: async () => void ran.push(`${kind} sent`),
    });
    const runner = createJobRunner({
      db: t.db,
      handlers: [handler("test.a", "skip"), handler("test.b", async () => void ran.push("test.b pretended"))],
    });
    for (const [id, expected] of [
      [await idOf("real"), ["test.a sent", "test.b sent"]],
      [await idOf("demo"), ["test.b pretended"]],
      [visit?.id as string, ["test.b pretended"]],
    ] as const) {
      ran.length = 0;
      await runInTenant(id, async () => {
        for (const kind of ["test.a", "test.b"]) await enqueue(t.db, { kind, maxAttempts: 1 });
      });
      while (await runner.runOnce()) {}
      expect(ran.sort()).toEqual(expected);
    }
  });

  it("works a demo's routes out from the built-in map, in a lane that no real company waits in", async () => {
    const [visit] = (await live()).filter((x) => x.demoUsedAt);
    const asked = vi.fn();
    const paid: TruckRouter = { provider: "openrouteservice", route: asked };
    const within = (runMs: number) =>
      createJobRunner({
        db: t.db,
        handlers: [routeHandler(t.db, paid), ...demoRouteHandlers(t.db, ownMap, { runMs })],
      });
    const runner = within(1_000);
    await runInTenant(visit?.id as string, async () => {
      await t.db.delete(routeLeg);
      await t.db.delete(job).where(sql`${job.kind} like 'miles.%'`);
      await enqueue(t.db, { kind: ROUTE_JOB, dedupeKey: ROUTE_JOB, maxAttempts: 5 });
    });
    expect(await runner.runOnce("routing")).toBe(true);
    expect(await runner.runOnce("demo")).toBe(true);
    expect(asked).not.toHaveBeenCalled();
    await runInTenant(visit?.id as string, async () => {
      const legs = await t.db.select().from(routeLeg);
      expect(legs.length).toBeGreaterThan(0);
      expect(new Set(legs.map((l) => l.provider))).toEqual(new Set(["highways"]));
      await t.db.delete(routeLeg);
      await t.db.delete(job).where(sql`${job.kind} like 'miles.%'`);
      await enqueue(t.db, { kind: ROUTE_JOB, dedupeKey: ROUTE_JOB, maxAttempts: 5 });
    });
    // Out of time: the rest after a minute, however often it is asked for.
    const hurried = within(0);
    expect(await hurried.runOnce("routing")).toBe(true);
    expect(await hurried.runOnce("demo")).toBe(true);
    await runInTenant(visit?.id as string, () =>
      enqueue(t.db, { kind: ROUTE_JOB, dedupeKey: ROUTE_JOB, maxAttempts: 5 }),
    );
    expect(await runner.runOnce("routing")).toBe(true);
    expect(await runner.runOnce("demo")).toBe(false);
  });
});
