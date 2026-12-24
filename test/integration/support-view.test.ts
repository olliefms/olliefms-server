import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import {
  adminAudit,
  device,
  emailMessage,
  principal,
  setTenantSetting,
  truck,
} from "../../src/db/schema/index.js";
import { createEventBus } from "../../src/events/bus.js";
import { setFeatures } from "../../src/features/store.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { createServiceAccount } from "../../src/idp/serviceAccounts.js";
import { uuidv7 } from "../../src/ids.js";
import { DEFAULT_TENANT_ID, runInTenant, setFallbackTenant } from "../../src/tenancy/context.js";
import type { Tenancy } from "../../src/tenancy/provider.js";
import { storeTunable } from "../../src/tenancy/settings.js";
import { findTenantBySlug } from "../../src/tenancy/store.js";
import { supportLooks } from "../../src/tenancy/supportView.js";
import { tenantConfig } from "../../src/tenancy/urls.js";
import { startTestDb, type TestDb } from "../helpers/db.js";

// How a company is set up, for the operator's support staff
// (docs/design/support-view.md): what they see, what they never see, and that
// the company sees that they looked.

const HOME = "http://localhost:3000";
let t: TestDb;
let bus: Awaited<ReturnType<typeof createEventBus>>;
let app: ReturnType<typeof buildApp>;
let config: ReturnType<typeof loadConfig>;
let support: Record<string, string>;
let writer: Record<string, string>;
let acme: string;
let other: string;

type Json = Record<string, unknown>;
async function call(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const res = await app.request(`${HOME}${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as Json };
}
async function account(scopes: Scope[]) {
  const made = await runInTenant(DEFAULT_TENANT_ID, () =>
    t.db.transaction((tx) =>
      createServiceAccount(tx, tenantConfig(config), {
        name: scopes.join(" "),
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
  return { authorization: `Bearer ${((await res.json()) as { access_token: string }).access_token}` };
}
const look = (slug: string, headers = support, body: unknown = { by: "Sam", reason: "They wrote to us" }) =>
  call("POST", `/v1/instance/tenants/${slug}/support-look`, headers, body);
const mail = (values: Partial<typeof emailMessage.$inferInsert>) => ({
  purpose: "invoice" as const,
  toAddress: "secret-customer@example.com",
  subject: "Invoice 1001 for Secret Customer",
  messageIdHeader: `<${uuidv7()}@example.com>`,
  ...values,
});

beforeAll(async () => {
  t = await startTestDb();
  setFallbackTenant(undefined);
  config = loadConfig({
    DATABASE_URL: t.url,
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: HOME,
    RP_ID: "localhost",
    RATE_LIMIT: "off",
  });
  const tenancy: Tenancy = {
    multiTenant: true,
    resolve: async ({ host }) => {
      if (host === "localhost") return { tenant: DEFAULT_TENANT_ID };
      const row = await findTenantBySlug(t.db, host.split(".")[0] ?? "");
      return row ? { tenant: row.id } : { notFound: true };
    },
  };
  bus = await createEventBus(t.db, t.pool);
  const builtin = createBuiltinAccounts({ db: t.db, config });
  app = buildApp({
    db: t.db,
    builtin,
    config,
    version: "test",
    driverProfileIdFor: async () => null,
    eventBus: bus,
    notificationBus: bus.notifications,
    tenancy,
  });
  await runInTenant(DEFAULT_TENANT_ID, () => builtin.prepare());
  support = await account([SCOPE.instanceSupport]);
  writer = await account([SCOPE.instanceRead, SCOPE.instanceWrite]);
  const add = async (slug: string) => {
    const body = { slug, name: slug, baseUrl: `https://${slug}.fleet.test` };
    const res = await call("POST", "/v1/instance/tenants", writer, body);
    await call("POST", `/v1/instance/tenants/${slug}/owner-invitation`, writer, { username: "olive" });
    return String(res.body.id);
  };
  acme = await add("acme");
  other = await add("other");
  await runInTenant(acme, async () => {
    const [by] = await t.db.select({ id: principal.id }).from(principal).limit(1);
    const createdBy = by?.id as string;
    const trucks = await t.db
      .insert(truck)
      .values(["101", "102"].map((unitNumber) => ({ unitNumber, createdBy })))
      .returning({ id: truck.id });
    const id = uuidv7();
    await t.db
      .insert(principal)
      .values({ id, kind: "device", issuer: "device", subject: id, displayName: "T" });
    await t.db.insert(device).values({
      id,
      truckId: trucks[0]?.id as string,
      name: "Tablet",
      secretHash: "x",
      enrolledBy: createdBy,
      createdAt: new Date(Date.now() - 3 * 86_400_000),
    });
    await t.db
      .insert(emailMessage)
      .values([
        mail({ status: "sent", sentAt: new Date(Date.now() - 3_600_000) }),
        mail({ lastError: "SMTP 535: 5.7.8 bad password for secret-user@example.com", attempts: 2 }),
      ]);
    await setTenantSetting(t.db, "email.smtp", { host: "secret-host.example.com", passwordSealed: "sealed" });
    await storeTunable(t.db, "GEOFENCE_RADIUS_METERS", "800");
    await t.db.transaction((tx) => setFeatures(tx, { ifta: false }));
  });
});
afterAll(async () => {
  setFallbackTenant(DEFAULT_TENANT_ID);
  await bus?.stop();
  await t?.stop();
});

describe("a look at how a company is set up", () => {
  it("shows settings, counts and what isn't working, of that company only", async () => {
    const { status, body, text } = await look("acme");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      people: { office: 1, drivers: 0 },
      equipment: { trucks: 2, trailers: 0 },
      email: { sender: "company", waiting: 1, failedLast7Days: 0, problem: "sign-in" },
      tablets: { paired: 1, quiet: 1, quietest: [{ unitNumber: "101", lastSeenAt: null }] },
      settings: [{ name: "GEOFENCE_RADIUS_METERS", own: "800", server: "400" }],
      brand: { colors: false, logo: false },
      v2Import: null,
    });
    expect((body.features as { off: string[] }).off).toEqual(["ifta"]);
    // Neither whom they write to, nor a server's own words, nor a password.
    expect(text).not.toMatch(/secret|sealed|olive|@/i);
    expect((await look("other")).body).toMatchObject({
      equipment: { trucks: 0 },
      email: { sender: "server", problem: null },
      tablets: { paired: 0 },
      settings: [],
    });
  });

  it("is recorded in the company and with the operator, and not in another company", async () => {
    const before = await runInTenant(other, () => supportLooks(t.db));
    const reason = "Invoices to pat@example.com fail";
    expect((await look("acme", support, { by: "Sam", reason })).status).toBe(200);
    const [latest] = await runInTenant(acme, () => supportLooks(t.db));
    expect(latest).toMatchObject({ by: "Sam", reason: "Invoices to [address] fail" });
    expect(await runInTenant(other, () => supportLooks(t.db))).toEqual(before);
    // The operator's record of the look isn't a look at the operator's own company.
    expect(await runInTenant(DEFAULT_TENANT_ID, () => supportLooks(t.db))).toEqual([]);
    const own = await runInTenant(DEFAULT_TENANT_ID, () => t.db.select().from(adminAudit));
    expect(own.filter((r) => r.command === "tenant support look").at(-1)).toMatchObject({
      target: "acme",
      detail: { slug: "acme", tenantId: acme, by: "Sam" },
    });
  });

  it("needs its own scope, a reason and a name, and records nothing without", async () => {
    const before = await runInTenant(acme, () => supportLooks(t.db));
    const denied = await look("acme", writer);
    expect(denied.status).toBe(403);
    expect(denied.body.requiredScope).toBe("olliefms:instance:support");
    for (const body of [{ by: "Sam" }, { reason: "x" }, { by: " ", reason: "x" }, { by: "Sam", reason: "" }])
      expect((await look("acme", support, body)).status, JSON.stringify(body)).toBe(400);
    expect((await look("nobody")).status).toBe(404);
    expect(await runInTenant(acme, () => supportLooks(t.db))).toEqual(before);
    // And the scope opens nothing else.
    expect((await call("GET", "/v1/instance/tenants", support)).status).toBe(403);
    expect((await call("PUT", "/v1/instance/tenants/acme/suspension", support)).status).toBe(403);
  });

  it("works for a suspended company", async () => {
    await call("PUT", "/v1/instance/tenants/other/suspension", writer);
    expect((await look("other")).status).toBe(200);
  });
});
