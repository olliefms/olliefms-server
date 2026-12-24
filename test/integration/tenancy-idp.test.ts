import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { oauthClient } from "../../src/db/schema/idp.js";
import { setBrandText } from "../../src/email/brand.js";
import { paletteOf } from "../../src/email/palette.js";
import { createEventBus } from "../../src/events/bus.js";
import { perTenantAuthServer } from "../../src/idp/authServer.js";
import { clientOf, getCompanySignIn, putCompanySignIn } from "../../src/idp/companySignIn/store.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { createServiceAccount } from "../../src/idp/serviceAccounts.js";
import { asSystem, DEFAULT_TENANT_ID, runInTenant, setFallbackTenant } from "../../src/tenancy/context.js";
import type { Tenancy } from "../../src/tenancy/provider.js";
import { createTenant } from "../../src/tenancy/store.js";
import { noteTenant, tenantAddressKey, tenantConfig } from "../../src/tenancy/urls.js";
import { companyProvider } from "../helpers/companyProvider.js";
import { startTestDb, type TestDb } from "../helpers/db.js";

// Decision T18: on a multi-tenant server each tenant's built-in identity
// provider is its own issuer (its base URL followed by /idp), publishes and
// signs with its own keys, and its tokens are good at that tenant only.

let t: TestDb;
let bus: Awaited<ReturnType<typeof createEventBus>>;
let app: ReturnType<typeof buildApp>;
let config: ReturnType<typeof loadConfig>;
let authServer: ReturnType<typeof perTenantAuthServer>;
let tenantB: string;

const hosts = new Map<string, string>();
const tenancy: Tenancy = {
  multiTenant: true,
  resolve: async ({ host }) => {
    const id = hosts.get(host);
    return id ? { tenant: id } : { notFound: true };
  },
};

beforeAll(async () => {
  t = await startTestDb();
  setFallbackTenant(undefined);
  tenantB = (
    await asSystem(() => createTenant(t.db, { slug: "b", name: "Fleet B", baseUrl: "https://b.test" }))
  ).id;
  hosts.set("localhost", DEFAULT_TENANT_ID);
  hosts.set("b.test", tenantB);
  const id = { issuer: "https://id.fleet-b.test", clientId: "ollie", clientSecret: "s" };
  const provider = await companyProvider(id);
  config = loadConfig({
    DATABASE_URL: t.url,
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: "http://localhost:3000",
    RP_ID: "localhost",
    RATE_LIMIT: "off",
    IDP_CIMD: "on",
    MODULES_SECRET_KEY: Buffer.alloc(32, 7).toString("base64"),
  });
  bus = await createEventBus(t.db, t.pool);
  authServer = perTenantAuthServer(t.db, tenantConfig(config));
  const builtin = createBuiltinAccounts({
    db: t.db,
    config,
    authServer,
    fetchProvider: provider.fetch,
    fetchDocument: async (url) => ({
      status: 200,
      contentType: "application/json",
      cacheControl: "",
      body: JSON.stringify({
        client_id: url,
        client_name: "Agent",
        redirect_uris: ["https://agent.test/cb"],
      }),
    }),
  });
  // What boot does for the default tenant; tenant B is prepared on its first request.
  await runInTenant(DEFAULT_TENANT_ID, () => builtin.prepare());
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
});

afterAll(async () => {
  setFallbackTenant(DEFAULT_TENANT_ID);
  await bus?.stop();
  await t?.stop();
});

const get = async (url: string) => {
  const res = await app.request(url);
  expect(res.status, url).toBe(200);
  return (await res.json()) as Record<string, unknown>;
};

async function serviceToken(tenant: string, base: string, resource = new URL(base).origin) {
  const made = await runInTenant(tenant, async () => {
    await authServer.$context;
    return t.db.transaction((tx) =>
      createServiceAccount(tx, tenantConfig(config), {
        name: "dispatch sync",
        scopes: [SCOPE.terminalsRead],
        allowPrivileged: false,
        authMethod: "client_secret_basic",
        description: null,
      }),
    );
  });
  const res = await app.request(`${base}/idp/oauth2/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${Buffer.from(`${made.clientId}:${made.clientSecret}`).toString("base64")}`,
    },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      resource,
    }).toString(),
  });
  if (res.status !== 200) return JSON.stringify(await res.json());
  return ((await res.json()) as { access_token: string }).access_token;
}

describe("the built-in identity provider per tenant", () => {
  it("names each tenant's own issuer and resource in discovery and metadata", async () => {
    const a = await get("http://localhost/idp/.well-known/openid-configuration");
    const b = await get("http://b.test/idp/.well-known/openid-configuration");
    expect(a.issuer).toBe("http://localhost:3000/idp");
    expect(b.issuer).toBe("https://b.test/idp");
    expect(String(b.token_endpoint)).toMatch(/^https:\/\/b\.test\/idp\//);
    const meta = await get("http://b.test/.well-known/oauth-protected-resource");
    expect(meta).toMatchObject({ resource: "https://b.test", authorization_servers: ["https://b.test/idp"] });
    expect(await get("http://b.test/.well-known/oauth-protected-resource/mcp")).toEqual({
      ...meta,
      resource: "https://b.test/mcp",
    });
  });

  it("publishes and signs with each tenant's own keys", async () => {
    const kids = async (host: string) =>
      ((await get(`http://${host}/idp/jwks`)).keys as Array<{ kid: string }>).map((k) => k.kid);
    const a = await kids("localhost");
    const b = await kids("b.test");
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBeGreaterThan(0);
    expect(b.filter((kid) => a.includes(kid))).toEqual([]);
  });

  it("takes a tenant's own MCP address as its API, and no other tenant's", async () => {
    noteTenant({ id: tenantB, slug: "b", baseUrl: "https://b.test" });
    const token = await serviceToken(tenantB, "https://b.test", "https://b.test/mcp");
    const me = await app.request("http://b.test/v1/terminals", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(me.status).toBe(200);
    expect(await serviceToken(tenantB, "https://b.test", "http://localhost:3000/mcp")).toContain(
      "invalid_target",
    );
  });

  it("keeps a program known by its address apart in each tenant", async () => {
    noteTenant({ id: tenantB, slug: "b", baseUrl: "https://b.test" });
    const clientId = "https://agent.test/client.json";
    const authorize = (base: string) =>
      app.request(
        `${base}/idp/oauth2/authorize?${new URLSearchParams({
          response_type: "code",
          client_id: clientId,
          redirect_uri: "https://agent.test/cb",
          scope: "openid olliefms:trips:read",
          code_challenge: "x".repeat(43),
          code_challenge_method: "S256",
          resource: `${new URL(base).origin}/mcp`,
        })}`,
        { headers: { accept: "text/html" } },
      );
    const rows = (tenant: string) =>
      runInTenant(tenant, () =>
        t.db
          .select({ disabled: oauthClient.disabled })
          .from(oauthClient)
          .where(eq(oauthClient.clientId, clientId)),
      );
    expect((await authorize("https://b.test")).headers.get("location")).toMatch(/\/idp\/sign-in\?/);
    expect(await rows(DEFAULT_TENANT_ID)).toHaveLength(0);
    expect((await authorize("http://localhost:3000")).headers.get("location")).toMatch(/\/idp\/sign-in\?/);
    // The same id in both; disabling one leaves the other.
    await runInTenant(tenantB, () =>
      t.db.update(oauthClient).set({ disabled: true }).where(eq(oauthClient.clientId, clientId)),
    );
    expect(await rows(tenantB)).toEqual([{ disabled: true }]);
    expect(await rows(DEFAULT_TENANT_ID)).toEqual([{ disabled: false }]);
    expect((await authorize("https://b.test")).headers.get("location") ?? "").not.toMatch(/sign-in/);
    expect((await authorize("http://localhost:3000")).headers.get("location")).toMatch(/\/idp\/sign-in\?/);
  });

  it("accepts a tenant's token at that tenant only", async () => {
    noteTenant({ id: tenantB, slug: "b", baseUrl: "https://b.test" });
    const tokenB = await serviceToken(tenantB, "https://b.test");
    const tokenA = await serviceToken(DEFAULT_TENANT_ID, "http://localhost:3000");
    const me = (host: string, token: string) =>
      app.request(`http://${host}/v1/terminals`, { headers: { authorization: `Bearer ${token}` } });
    expect((await me("b.test", tokenB)).status).toBe(200);
    expect((await me("localhost", tokenA)).status).toBe(200);
    // Another tenant's issuer: refused before any key is read.
    expect((await me("localhost", tokenB)).status).toBe(401);
    expect((await me("b.test", tokenA)).status).toBe(401);
  });

  it("offers a company's own sign-in server to that company only", async () => {
    noteTenant({ id: tenantB, slug: "b", baseUrl: "https://b.test" });
    const key = config.modules.secretKey;
    await runInTenant(tenantB, () =>
      t.db.transaction((tx) =>
        putCompanySignIn(
          tx,
          { key, tenantId: tenantB, localSignIn: true },
          {
            name: "Fleet B's own",
            issuer: "https://id.fleet-b.test",
            clientId: "ollie",
            clientSecret: "s",
            enabled: true,
            required: false,
            matchEmail: true,
            recheckDays: 7,
            appsScope: null,
          },
          { target: null, detail: {} },
        ),
      ),
    );
    expect(await runInTenant(DEFAULT_TENANT_ID, () => getCompanySignIn(t.db))).toBeNull();
    // Another company's row under this one's name opens nothing.
    const row = await runInTenant(tenantB, () => getCompanySignIn(t.db));
    if (!row) throw new Error("not stored");
    expect(clientOf(key, row).clientSecret).toBe("s");
    expect(() => clientOf(key, { ...row, tenantId: DEFAULT_TENANT_ID })).toThrow();
    expect(() => clientOf(key, { ...row, issuer: "https://elsewhere.test" })).toThrow();

    // The way to it starts at B's address, comes back there, and is good nowhere else.
    const clientId = "https://agent.test/client.json";
    const agent = "https://agent2.test/client.json";
    const open = async (base: string) => {
      const res = await app.request(
        `${base}/idp/oauth2/authorize?${new URLSearchParams({
          response_type: "code",
          client_id: base.includes("b.test") ? agent : clientId,
          redirect_uri: "https://agent.test/cb",
          scope: "openid olliefms:trips:read",
          code_challenge: "x".repeat(43),
          code_challenge_method: "S256",
          resource: `${new URL(base).origin}/mcp`,
        })}`,
        { headers: { accept: "text/html" } },
      );
      const page = await app.request(new URL(res.headers.get("location") ?? "", base).href);
      const cookie = page.headers
        .getSetCookie()
        .map((line) => line.split(";")[0])
        .join("; ");
      return { text: await page.text(), cookie };
    };
    expect((await open("http://localhost:3000")).text).not.toContain("own</button>");
    const { text, cookie } = await open("https://b.test");
    expect(text).toContain("Sign in with Fleet B&#39;s own</button>");
    const value = (name: string) =>
      (new RegExp(`name="${name}" value="([^"]*)"`).exec(text)?.[1] ?? "").replaceAll("&amp;", "&");
    const left = await app.request("https://b.test/idp/sign-in", {
      method: "POST",
      headers: { origin: "https://b.test", cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        oauth_query: value("oauth_query"),
        csrf: value("csrf"),
        method: "company",
      }).toString(),
    });
    const to = new URL(left.headers.get("location") ?? "");
    expect(to.origin).toBe("https://id.fleet-b.test");
    expect(to.searchParams.get("redirect_uri")).toBe("https://b.test/idp/sign-in/company/callback");
    const answer = `/idp/sign-in/company/callback?code=x&state=${to.searchParams.get("state")}`;
    const elsewhere = await app.request(`http://localhost:3000${answer}`, { headers: { cookie } });
    expect(elsewhere.status).toBe(400);
  });

  it("shows each company its own name before sign-in, and never another's", async () => {
    await runInTenant(tenantB, () => setBrandText(t.db, { mainColor: "#0a7b55" }));
    const shown = async (host: string) =>
      (await (await app.request(`http://${host}/v1/brand`)).json()) as { brand: unknown };
    expect(await shown("b.test")).toEqual({
      brand: {
        name: "Fleet B",
        mainColor: "#0a7b55",
        menuColor: null,
        palette: paletteOf("#0a7b55"),
        logoUrl: null,
      },
      theme: null,
      chrome: null,
    });
    expect(await shown("localhost")).toEqual({ brand: null, theme: null, chrome: null });
    const page = async (host: string) => (await app.request(`http://${host}/idp/error`)).text();
    expect(await page("b.test")).toContain('<p class="instance">Fleet B</p>');
    expect(await page("localhost")).not.toContain("Fleet B");
  });

  it("keeps a tenant with no base URL of its own apart from the default", async () => {
    const tenantC = (await asSystem(() => createTenant(t.db, { slug: "c", name: "Fleet C" }))).id;
    hosts.set("c.test", tenantC);
    noteTenant({ id: tenantC, slug: "c", baseUrl: null });
    // Same addresses as the default tenant, but its own verifier and keys.
    expect(runInTenant(tenantC, tenantAddressKey)).not.toBe(runInTenant(DEFAULT_TENANT_ID, tenantAddressKey));
    const tokenA = await serviceToken(DEFAULT_TENANT_ID, "http://localhost:3000");
    const res = await app.request("http://c.test/v1/terminals", {
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(res.status).toBe(401);
  });
});
