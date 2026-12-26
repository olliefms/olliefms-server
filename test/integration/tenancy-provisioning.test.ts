import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { accountLink, passkey, user as userTable } from "../../src/db/schema/auth.js";
import { oauthClient } from "../../src/db/schema/idp.js";
import { adminAudit, facility, principal, trip, tripStop, truck } from "../../src/db/schema/index.js";
import { createEventBus } from "../../src/events/bus.js";
import { featuresOff } from "../../src/features/store.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { createServiceAccount } from "../../src/idp/serviceAccounts.js";
import { DEFAULT_TENANT_ID, runInTenant, setFallbackTenant } from "../../src/tenancy/context.js";
import type { Tenancy } from "../../src/tenancy/provider.js";
import { findTenantBySlug } from "../../src/tenancy/store.js";
import { learnTenantAddress, tenantConfig } from "../../src/tenancy/urls.js";
import { startTestDb, type TestDb } from "../helpers/db.js";

// A company set up from outside the server, as a sign-up service does it
// (docs/operations/tenancy.md, "Setting a company up from outside"): the
// operator's API makes the tenant and its first owner, whose link works at the
// company's own address; the apps' clients and CORS follow the company.

const PASSWORD = "correct horse battery";
const HOME = "http://localhost:3000";
const DRIVER = "https://{tenant}.driver.fleet.test";

let t: TestDb;
let bus: Awaited<ReturnType<typeof createEventBus>>;
let operator: Record<string, string>;
let dir: string;
let file: string;
let config: ReturnType<typeof loadConfig>;
let app: ReturnType<typeof buildApp>;

const tenancy: Tenancy = {
  multiTenant: true,
  resolve: async ({ host }) => {
    if (host === "localhost") return { tenant: DEFAULT_TENANT_ID };
    const row = await findTenantBySlug(t.db, host.split(".")[0] ?? "");
    return row ? { tenant: row.id } : { notFound: true };
  },
};

const writeClients = (redirectUris = [`${DRIVER}/callback`, "{base_url}/callback"]) =>
  writeFileSync(
    file,
    JSON.stringify({
      clients: [
        {
          clientId: "driver-app",
          name: "Driver app",
          authMethod: "none",
          redirectUris,
          postLogoutRedirectUris: [`${DRIVER}/`],
          firstParty: true,
        },
      ],
    }),
  );

// A server process: what it knows of the tenants starts empty.
const settings = () => config;
function startServer(config = settings()) {
  const builtin = createBuiltinAccounts({ db: t.db, config });
  const server = buildApp({
    db: t.db,
    builtin,
    config,
    version: "test",
    driverProfileIdFor: async () => null,
    eventBus: bus,
    notificationBus: bus.notifications,
    tenancy,
  });
  return { builtin, server };
}

type Json = Record<string, unknown>;
async function call(method: string, path: string, body?: unknown, headers = operator) {
  const res = await app.request(`${HOME}${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: (text ? JSON.parse(text) : null) as Json };
}
const slugOf = (r: { body: Json }) => String(r.body.type).split("/").pop();
const newTenant = async (slug: string) => {
  const res = await call("POST", "/v1/instance/tenants", {
    slug,
    name: `Fleet ${slug}`,
    baseUrl: `https://${slug}.fleet.test`,
  });
  expect(res.status).toBe(201);
  return String(res.body.id);
};
const invite = (slug: string, body: unknown = { username: "olive" }, headers = operator) =>
  call("POST", `/v1/instance/tenants/${slug}/owner-invitation`, body, headers);

async function redeem(url: string, password = PASSWORD) {
  const { origin, pathname, hash } = new URL(url);
  const page = await app.request(`${origin}${pathname}`);
  const cookie = page.headers.getSetCookie().map((line) => line.split(";")[0]);
  const csrf = /name="csrf" value="([^"]*)"/.exec(await page.text())?.[1] ?? "";
  return app.request(`${origin}${pathname}`, {
    method: "POST",
    headers: { origin, cookie: cookie.join("; "), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf, token: hash.slice(1), password, confirm: password }).toString(),
  });
}

async function serviceHeaders(scopes: (typeof SCOPE)[keyof typeof SCOPE][]) {
  const made = await runInTenant(DEFAULT_TENANT_ID, () =>
    t.db.transaction((tx) =>
      createServiceAccount(tx, tenantConfig(config), {
        name: `Sign-up ${scopes.join(" ")}`,
        scopes,
        allowPrivileged: true,
        operator: true,
        authMethod: "client_secret_basic",
        description: null,
      }),
    ),
  );
  const res = await app.request(`${HOME}/idp/oauth2/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${Buffer.from(`${made.clientId}:${made.clientSecret}`).toString("base64")}`,
    },
    body: new URLSearchParams({ grant_type: "client_credentials", resource: HOME }).toString(),
  });
  expect(res.status).toBe(200);
  return { authorization: `Bearer ${((await res.json()) as { access_token: string }).access_token}` };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "olliefms-provisioning-"));
  file = join(dir, "clients.json");
  writeClients();
  t = await startTestDb();
  setFallbackTenant(undefined);
  config = loadConfig({
    DATABASE_URL: t.url,
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: HOME,
    RP_ID: "localhost",
    RATE_LIMIT: "off",
    CORS_ORIGINS: `${DRIVER},https://shared.test`,
    IDP_TENANT_CLIENTS_FILE: file,
  });
  bus = await createEventBus(t.db, t.pool);
  const { builtin, server } = startServer();
  app = server;
  await runInTenant(DEFAULT_TENANT_ID, () => builtin.prepare());
  operator = await serviceHeaders([SCOPE.instanceRead, SCOPE.instanceWrite]);
});
afterAll(async () => {
  setFallbackTenant(DEFAULT_TENANT_ID);
  await bus?.stop();
  await t?.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe("a company's first owner", () => {
  it("is made with a link that sets the account up at the company's own address", async () => {
    const id = await newTenant("acme");
    const res = await invite("acme", {
      username: "olive",
      displayName: "Olive Owner",
      email: "Olive@Acme.test",
      ttlSeconds: 3600,
    });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.body).toMatchObject({ username: "olive", created: true, purpose: "password-reset" });
    expect(String(res.body.url)).toMatch(/^https:\/\/acme\.fleet\.test\/idp\/account\/reset#/);
    const users = (tenant: string) =>
      runInTenant(tenant, () =>
        t.db.select({ roles: userTable.roles, email: userTable.email, name: userTable.name }).from(userTable),
      );
    expect(await users(id)).toEqual([{ roles: ["owner"], email: "olive@acme.test", name: "Olive Owner" }]);
    expect(await users(DEFAULT_TENANT_ID)).toEqual([]);
    expect((await redeem(String(res.body.url))).status).toBe(303);

    // The account is a person's now: no more links for it, whoever asks.
    for (const body of [{ username: "olive" }, { username: "mallory" }]) {
      const again = await invite("acme", body);
      expect(again.status).toBe(409);
      expect(slugOf(again)).toBe("owner-exists");
    }
    expect(await runInTenant(id, () => t.db.select().from(accountLink))).toEqual([]);
  });

  it("can be invited again until the account is set up, which ends the link before", async () => {
    const id = await newTenant("retry");
    const first = await invite("retry", { username: "olive", email: "typo@retry.test" });
    const second = await invite("retry", { username: "olive", email: "right@retry.test" });
    expect(second.status).toBe(201);
    expect(second.body).toMatchObject({ created: false, userId: first.body.userId });
    const other = await invite("retry", { username: "someone" });
    expect(slugOf(other)).toBe("owner-exists");
    const emails = await runInTenant(id, () => t.db.select({ email: userTable.email }).from(userTable));
    expect(emails).toEqual([{ email: "right@retry.test" }]);
    expect((await redeem(String(first.body.url))).status).toBe(400);
    expect((await redeem(String(second.body.url))).status).toBe(303);
  });

  it("is one owner when two invitations arrive together", async () => {
    const id = await newTenant("twice");
    const both = await Promise.all([invite("twice"), invite("twice")]);
    expect(both.map((r) => r.status)).toEqual([201, 201]);
    expect(both.map((r) => r.body.created).sort()).toEqual([false, true]);
    expect(await runInTenant(id, () => t.db.select().from(userTable))).toHaveLength(1);
  });

  // The company's requests are one at a time already (its row is locked), so
  // these two call what the route calls.
  const inviteDirectly = (id: string, builtin = startServer().builtin) =>
    runInTenant(id, () =>
      t.db.transaction(async (tx) => {
        await learnTenantAddress(t.db, id);
        return builtin.inviteOwner(tx, { username: "olive", ttlSeconds: 3600 });
      }),
    );

  it("is one owner whatever else holds the requests apart", async () => {
    const id = await newTenant("abreast");
    const both = await Promise.all([inviteDirectly(id), inviteDirectly(id)]);
    expect(both.map((r) => r.created).sort()).toEqual([false, true]);
  });

  const addPasskey = (tx: Pick<typeof t.db, "insert">, userId: string) =>
    tx.insert(passkey).values({
      userId,
      publicKey: "key",
      credentialID: `cred-${userId}`,
      counter: 0,
      deviceType: "singleDevice",
      backedUp: false,
    });

  it("waits for a link being used, and then refuses", async () => {
    const id = await newTenant("racing");
    const { userId } = (await invite("racing")).body as { userId: string };
    let late: Promise<unknown> = Promise.resolve();
    await runInTenant(id, () =>
      t.db.transaction(async (tx) => {
        await tx.select().from(userTable).where(eq(userTable.id, userId)).for("update");
        late = inviteDirectly(id).then(
          () => "invited",
          (err: Error) => err.message,
        );
        // Until the invitation waits for the row.
        await vi.waitFor(async () => {
          const { rows } = await t.pool.query(
            "select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
          );
          expect(rows).toHaveLength(1);
        });
        await addPasskey(tx, userId);
      }),
    );
    expect(await late).toMatch(/already has an owner/);
  });

  it("stays refused when the owner's passkey is removed later", async () => {
    app = startServer({ ...settings(), authLocalSignIn: false }).server;
    try {
      const id = await newTenant("keyless");
      const first = await invite("keyless");
      expect(first.body.purpose).toBe("passkey-enrol");
      await runInTenant(id, () => addPasskey(t.db, String(first.body.userId)));
      expect(slugOf(await invite("keyless"))).toBe("owner-exists");
      await runInTenant(id, () => t.db.delete(passkey));
      expect(slugOf(await invite("keyless"))).toBe("owner-exists");
    } finally {
      app = startServer().server;
    }
  });

  it("has one link at a time, also when AUTH_LOCAL_SIGNIN changed in between", async () => {
    const id = await newTenant("switched");
    app = startServer({ ...settings(), authLocalSignIn: false }).server;
    await invite("switched");
    app = startServer().server;
    await invite("switched");
    const links = await runInTenant(id, () =>
      t.db.select({ purpose: accountLink.purpose }).from(accountLink),
    );
    expect(links).toEqual([{ purpose: "password-reset" }]);
  });

  it("needs a tenant with an address, and a name and email that can be used", async () => {
    await call("POST", "/v1/instance/tenants", { slug: "nowhere", name: "Nowhere" });
    expect(slugOf(await invite("nowhere"))).toBe("no-base-url");
    await newTenant("named");
    expect((await invite("named", { username: "olive", displayName: "Olive\u202E" })).status).toBe(400);
    expect(slugOf(await invite("named", { username: "olive", email: "o@x.invalid" }))).toBe("reserved-email");
  });

  it("tells the operator what each company uses, for days that make sense", async () => {
    const usage = (from: string, to: string, headers?: Record<string, string>) =>
      call("GET", `/v1/instance/usage?${new URLSearchParams({ from, to })}`, undefined, headers);
    const reader = await serviceHeaders([SCOPE.instanceRead]);
    const res = await usage("2026-12-01", "2026-12-31", reader);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ from: "2026-12-01", to: "2026-12-31", measuredAt: null });
    expect((res.body.tenants as Json[]).map((x) => x.slug)).toContain("default");
    expect(
      (await usage("2026-12-01", "2026-12-31", await serviceHeaders([SCOPE.instanceWrite]))).status,
    ).toBe(403);
    expect((await usage("2026-12-01", "2026-12-31", {})).status).toBe(401);
    for (const [from, to] of [
      ["2026-12-31", "2026-12-01"],
      ["2025-01-01", "2026-12-31"],
      ["2026-02-30", "2026-03-01"],
      ["0001-01-01", "0001-01-02"],
    ] as const)
      expect((await usage(from, to, reader)).status).toBe(400);
  });

  it("is refused for the default, a suspended or an unknown tenant, and with an Idempotency-Key", async () => {
    expect(slugOf(await invite("default"))).toBe("default-tenant");
    await newTenant("asleep");
    await call("PUT", "/v1/instance/tenants/asleep/suspension");
    expect(slugOf(await invite("asleep"))).toBe("tenant-suspended");
    expect((await invite("nobody")).status).toBe(404);
    expect((await invite("acme", { username: "olive", roles: ["owner"] })).status).toBe(400);
    const keyed = await invite("acme", { username: "olive" }, { ...operator, "idempotency-key": "k1" });
    expect(keyed.status).toBe(400);
    const reader = await serviceHeaders([SCOPE.instanceRead]);
    expect((await invite("acme", { username: "olive" }, reader)).status).toBe(403);
  });

  it("is audited in the operator's tenant, without the link or the address", async () => {
    const rows = await runInTenant(DEFAULT_TENANT_ID, () =>
      t.db.select().from(adminAudit).where(eq(adminAudit.command, "tenant owner invite")),
    );
    const ok = rows.find((r) => r.target === "acme" && r.result === "ok");
    expect(ok?.detail).toMatchObject({ slug: "acme", username: "olive", created: true });
    expect(rows.some((r) => r.target === "acme" && r.result === "refused")).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/acme\.test|account\/reset/);
  });
});

describe("counting the trucks that ran", () => {
  const count = async (slug: string, from: string, to: string, headers = operator) =>
    call(
      "GET",
      `/v1/instance/tenants/${slug}/truck-activity?${new URLSearchParams({ from, to })}`,
      undefined,
      headers,
    );
  const DECEMBER = ["2026-12-01T00:00:00Z", "2027-01-01T00:00:00Z"] as const;

  // A trip of one truck with one stop, arrived and departed when said.
  async function ran(
    tenantId: string,
    truckId: string | null,
    arrival?: string,
    departure?: string,
    cancelled = false,
  ) {
    await runInTenant(tenantId, async () => {
      const [by] = await t.db.select({ id: principal.id }).from(principal).limit(1);
      const [place] = await t.db.select({ id: facility.id }).from(facility).limit(1);
      const createdBy = by?.id as string;
      const [made] = await t.db
        .insert(trip)
        .values({
          tripNumber: `T-${++trips}`,
          truckId,
          createdBy,
          ...(cancelled
            ? {
                cancelledAt: new Date(),
                cancelledBy: createdBy,
                cancelReason: "other" as const,
                cancelNote: "Test",
              }
            : {}),
        })
        .returning({ id: trip.id });
      await t.db.insert(tripStop).values({
        tripId: made?.id as string,
        position: 1,
        kind: "waypoint",
        facilityId: place?.id as string,
        timezone: "America/New_York",
        ...(arrival ? { actualArrival: new Date(arrival), arrivalSource: "manual" as const } : {}),
        ...(departure ? { actualDeparture: new Date(departure), departureSource: "manual" as const } : {}),
      });
    });
  }
  let trips = 0;
  const fleetOf = async (slug: string, units: number) => {
    const id = await newTenant(slug);
    await invite(slug);
    return runInTenant(id, async () => {
      const [by] = await t.db.select({ id: principal.id }).from(principal).limit(1);
      await t.db.insert(facility).values({
        name: "Yard",
        addressLine1: "1 Main St",
        city: "Tulsa",
        state: "OK",
        createdBy: by?.id as string,
      });
      const made = await t.db
        .insert(truck)
        .values(
          Array.from({ length: units }, (_, i) => ({ unitNumber: `${i + 1}`, createdBy: by?.id as string })),
        )
        .returning({ id: truck.id });
      return { id, trucks: made.map((row) => row.id) };
    });
  };

  it("counts each truck once, by its stops' times, in that company only", async () => {
    const { id, trucks } = await fleetOf("hauler", 7);
    const [twice, leaving, before, after, planned, called] = trucks as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    await ran(id, twice, "2026-12-03T10:00:00Z", "2026-12-03T11:00:00Z");
    await ran(id, twice, "2026-12-09T10:00:00Z");
    // At a stop over the period's start: its departure is in it.
    await ran(id, leaving, "2026-11-30T22:00:00Z", "2026-12-01T00:00:00Z");
    await ran(id, before, "2026-11-30T10:00:00Z", "2026-11-30T23:59:59Z");
    await ran(id, after, "2027-01-01T00:00:00Z");
    await ran(id, planned);
    await ran(id, called, "2026-12-05T10:00:00Z", undefined, true);
    await ran(id, null, "2026-12-05T10:00:00Z");
    const other = await fleetOf("neighbor", 1);
    await ran(other.id, other.trucks[0] as string, "2026-12-05T10:00:00Z");

    const res = await count("hauler", ...DECEMBER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ from: "2026-12-01T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z", trucks: 2 });
    expect((await count("neighbor", ...DECEMBER)).body.trucks).toBe(1);
    expect((await count("default", ...DECEMBER)).body.trucks).toBe(0);
    await call("PUT", "/v1/instance/tenants/hauler/suspension");
    expect((await count("hauler", ...DECEMBER)).body.trucks).toBe(2);
    // The trip's stops go with it to another truck: documented, since which
    // truck made a stop isn't kept.
    await runInTenant(id, () => t.db.update(trip).set({ truckId: twice }).where(eq(trip.truckId, leaving)));
    expect((await count("hauler", ...DECEMBER)).body.trucks).toBe(1);
  });

  it("refuses a period it can't count, an unknown company and a caller who only writes", async () => {
    expect((await count("acme", DECEMBER[1], DECEMBER[0])).status).toBe(400);
    expect((await count("acme", DECEMBER[0], DECEMBER[0])).status).toBe(400);
    expect((await count("acme", "2025-01-01T00:00:00Z", DECEMBER[1])).status).toBe(400);
    expect((await count("acme", "2026-12-01", "2027-01-01")).status).toBe(400);
    for (const period of [
      ["0000-06-01T00:00:00Z", "0000-07-01T00:00:00Z"],
      ["9999-12-01T00:00:00Z", "9999-12-31T23:59:59-05:00"],
    ] as [string, string][])
      expect((await count("acme", ...period)).status).toBe(400);
    expect((await count("nobody", ...DECEMBER)).status).toBe(404);
    const writer = await serviceHeaders([SCOPE.instanceWrite]);
    expect((await count("acme", ...DECEMBER, writer)).status).toBe(403);
  });
});

describe("IDP_TENANT_CLIENTS_FILE", () => {
  const clients = async (slug: string) => {
    const id = slug === "default" ? DEFAULT_TENANT_ID : (await findTenantBySlug(t.db, slug))?.id;
    return runInTenant(id as string, () =>
      t.db
        .select({ redirectUris: oauthClient.redirectUris, out: oauthClient.postLogoutRedirectUris })
        .from(oauthClient)
        .where(eq(oauthClient.clientId, "driver-app")),
    );
  };

  it("gives each tenant its own copy at its own addresses, and the default one none", async () => {
    await newTenant("bravo");
    await app.request("https://bravo.fleet.test/idp/jwks");
    expect(await clients("bravo")).toEqual([
      {
        redirectUris: ["https://bravo.driver.fleet.test/callback", "https://bravo.fleet.test/callback"],
        out: ["https://bravo.driver.fleet.test/"],
      },
    ]);
    expect(await clients("default")).toEqual([]);
  });

  it("follows the file at the next start, and a clash leaves the tenant working", async () => {
    writeClients([`${DRIVER}/signed-in`]);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await newTenant("clash");
      const id = (await findTenantBySlug(t.db, "clash"))?.id as string;
      await app.request("https://clash.fleet.test/idp/jwks");
      await runInTenant(id, () =>
        t.db
          .update(oauthClient)
          .set({ kind: "dynamic", skipConsent: false })
          .where(eq(oauthClient.clientId, "driver-app")),
      );
      const { server } = startServer();
      expect((await server.request("https://bravo.fleet.test/idp/jwks")).status).toBe(200);
      expect((await clients("bravo"))[0]?.redirectUris).toEqual([
        "https://bravo.driver.fleet.test/signed-in",
      ]);
      expect(errors).not.toHaveBeenCalled();
      expect((await server.request("https://clash.fleet.test/idp/jwks")).status).toBe(200);
      expect(errors.mock.calls.flat().join()).toMatch(/IDP_TENANT_CLIENTS_FILE: nothing applied to clash/);
    } finally {
      errors.mockRestore();
    }
  });

  it("fails boot on a file that could not work", () => {
    writeClients(["http://app.fleet.test/callback"]);
    expect(() => startServer()).toThrow(/IDP_TENANT_CLIENTS_FILE: clients\.0/);
    writeClients(["https://{company}.fleet.test/callback"]);
    expect(() => startServer()).toThrow(/only placeholders/);
    // Where a slug could complete a stranger's address.
    for (const uri of [
      "{tenant}/callback",
      "https://{tenant}.test/callback",
      "https://drivers.{tenant}/callback",
      "https://app.fleet.test{tenant}/callback",
      "https://{tenant}@fleet.test/callback",
      "{base_url}callback",
      "https://app.fleet.test/{base_url}",
    ]) {
      writeClients([uri]);
      expect(() => startServer(), uri).toThrow(/IDP_TENANT_CLIENTS_FILE/);
    }
    writeClients(["https://app.fleet.test/{tenant}/callback", "{base_url}/{tenant}"]);
    expect(() => startServer()).not.toThrow();
    writeClients();
  });
});

describe("a company set up with features off", () => {
  it("has them off from its first request, or is not made at all", async () => {
    const make = (slug: string, features: unknown) =>
      call("POST", "/v1/instance/tenants", {
        slug,
        name: `Fleet ${slug}`,
        baseUrl: `https://${slug}.fleet.test`,
        features,
      });
    const bad = await make("lease", { expenses: false });
    expect([bad.status, slugOf(bad)]).toEqual([409, "feature-needed"]);
    expect((await make("lease", { teleport: false })).status).toBe(400);
    expect(await findTenantBySlug(t.db, "lease")).toBeFalsy();
    const made = await make("lease", { ifta: false, tracking: false });
    expect(made.status).toBe(201);
    const off = await runInTenant(String(made.body.id), () => featuresOff(t.db));
    expect([...off.keys()]).toEqual(["ifta", "tracking"]);
    expect((await runInTenant(DEFAULT_TENANT_ID, () => featuresOff(t.db))).size).toBe(0);
    const rows = await runInTenant(DEFAULT_TENANT_ID, () =>
      t.db.select().from(adminAudit).where(eq(adminAudit.command, "tenant create")),
    );
    expect(rows.map((r) => (r.detail as Json).featuresOff)).toContainEqual(["ifta", "tracking"]);
  });
});

describe("CORS_ORIGINS with {tenant}", () => {
  it("lets a company's own app address call that company only", async () => {
    const allowed = async (host: string, origin: string) =>
      (await app.request(`https://${host}/v1/me`, { headers: { origin } })).headers.get(
        "access-control-allow-origin",
      );
    const acme = "https://acme.driver.fleet.test";
    const bravo = "https://bravo.driver.fleet.test";
    expect(await allowed("acme.fleet.test", acme)).toBe(acme);
    expect(await allowed("bravo.fleet.test", bravo)).toBe(bravo);
    expect(await allowed("bravo.fleet.test", acme)).toBeNull();
    expect(await allowed("acme.fleet.test", "https://shared.test")).toBe("https://shared.test");
    expect(await allowed("acme.fleet.test", DRIVER)).toBeNull();
  });
});
