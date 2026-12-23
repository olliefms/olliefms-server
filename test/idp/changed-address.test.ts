import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createDb } from "../../src/db/client.js";
import { oauthResource } from "../../src/db/schema/idp.js";
import { adminAudit } from "../../src/db/schema/index.js";
import { driverProfileIdFor } from "../../src/drivers/store.js";
import { createAuthServer } from "../../src/idp/authServer.js";
import { linkClients, registerClient } from "../../src/idp/clients.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { asSystem, runInTenant } from "../../src/tenancy/context.js";
import { createTenant } from "../../src/tenancy/store.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { cli } from "../helpers/cli.js";
import { enrol, switchTabletsOn } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { oauthKit, pkce, queryOf, REDIRECT } from "../helpers/oauth.js";
import { accessTokenFor } from "../helpers/tokens.js";

// The same database, served from another address: PUBLIC_BASE_URL changed.

const NEW = "http://localhost:4000";
const SCOPES = "openid offline_access olliefms:me:read";

let t: TestApp;
let moved: TestApp;
let boot: () => Promise<void>;

beforeAll(async () => {
  t = await testApp();
  await t.builtin?.prepare();
  await switchTabletsOn(t.db);
  await createUser(t, { username: "olive", password: "correct horse battery", roles: ["owner"] });
  const config = loadConfig({
    DATABASE_URL: t.url,
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: NEW,
    RP_ID: "localhost",
    RATE_LIMIT: "off",
    HIGHWAY_MAP: "off",
  });
  const authServer = createAuthServer(t.db, config);
  const builtin = createBuiltinAccounts({ db: t.db, config, authServer });
  boot = () => builtin.prepare();
  const app = buildApp({
    db: t.db,
    builtin,
    config,
    version: "test",
    driverProfileIdFor: (id) => driverProfileIdFor(t.db, id),
    eventBus: t.eventBus,
    notificationBus: t.notificationBus,
  });
  moved = { ...t, app, authServer, builtin, config };
});
afterAll(async () => {
  await t.stop();
});

const serviceToken = (a: TestApp, id: string, secret: string, resource: string) =>
  oauthKit(a).tokenRequest(
    { grant_type: "client_credentials", resource },
    { authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}` },
  );
const me = (a: TestApp, token: unknown) =>
  a.app.request("/v1/me", { headers: { authorization: `Bearer ${token}` } });

describe("a server whose address changed", () => {
  it("lets service accounts, people and tablets from before go on at the new one", async () => {
    const made = (
      await cli(t, [
        ...["idp", "service-account", "create", "--name", "Telematics"],
        ...["--scope", "olliefms:positions:write", "--json"],
      ])
    ).json();
    const [id, secret] = [made.clientId, made.clientSecret];
    expect((await serviceToken(t, id, secret, t.config.apiResource)).res.status).toBe(200);
    const app = await oauthKit(t).client({ authMethod: "none", firstParty: true });
    const kit = oauthKit(t);
    const [olive] = (await t.pool.query(`select id from "user" where username = 'olive'`)).rows;
    const cookie = kit.idpCookie(await kit.issueSession(olive.id));
    const before = await kit.codeFlow({ cookie, clientId: app.clientId, scope: SCOPES });
    const device = await enrol(t, (await accessTokenFor(t, "olive")).headers);

    await boot();

    const token = await serviceToken(moved, id, secret, NEW);
    expect(token.body).toMatchObject({ access_token: expect.any(String) });
    expect((await me(moved, token.body.access_token)).status).toBe(200);
    // By its other name too, as an agent's MCP server asks.
    expect((await serviceToken(moved, id, secret, `${NEW}/mcp`)).res.status).toBe(200);

    // A tablet's secret and bearer name no address.
    const unlocked = await moved.app.request(`/v1/devices/${device.device.id}/unlock`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: device.secret }),
    });
    expect(unlocked.status).toBe(200);
    expect((await me(moved, ((await unlocked.json()) as { token: string }).token)).status).toBe(200);

    // What was signed in at the old address signs in again: said as
    // invalid_grant, the one answer that makes a client do so.
    expect((await me(moved, before.access_token)).status).toBe(401);
    for (const resource of [undefined, NEW]) {
      const { res, body } = await oauthKit(moved).tokenRequest({
        grant_type: "refresh_token",
        refresh_token: before.refresh_token ?? "",
        client_id: app.clientId,
        ...(resource ? { resource } : {}),
      });
      expect([res.status, body.error], String(resource)).toEqual([400, "invalid_grant"]);
    }
    // So is one already used, whose reuse the plugin punishes.
    await t.pool.query("update oauth_refresh_token set revoked = now() where client_id = $1", [app.clientId]);
    const reused = await oauthKit(moved).tokenRequest({
      grant_type: "refresh_token",
      refresh_token: before.refresh_token ?? "",
      client_id: app.clientId,
      resource: NEW,
    });
    expect([reused.res.status, reused.body.error]).toEqual([400, "invalid_grant"]);
    const { verifier, challenge } = pkce();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: app.clientId,
      redirect_uri: REDIRECT,
      scope: SCOPES,
      state: "s",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: NEW,
    });
    const asked = await moved.app.request(`/idp/oauth2/authorize?${query}`, { headers: { cookie } });
    const again = await oauthKit(moved).tokenRequest({
      grant_type: "authorization_code",
      code: queryOf(asked.headers.get("location") ?? "").get("code") ?? "",
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      client_id: app.clientId,
      resource: NEW,
    });
    expect((await me(moved, again.body.access_token)).status).toBe(200);
  });

  it("links the clients once, and says so in the audit log", async () => {
    await boot();
    const rows = await t.db.select().from(adminAudit).where(eq(adminAudit.command, "idp client link"));
    expect(rows.map((r) => r.detail)).toEqual([{ clients: expect.any(Number), resource: NEW }]);
  });
  // The compose file's database user is a superuser, whom row security does not
  // hold to one tenant.
  it("links only this tenant's clients on a superuser's connection", async () => {
    const other = await asSystem(() => createTenant(t.db, { slug: "acme", name: "Acme" }));
    const { clientId } = await runInTenant(other.id, async () => {
      await t.db.insert(oauthResource).values({ identifier: "https://acme.example.com", name: "Acme" });
      return t.db.transaction((tx) =>
        registerClient(tx, "https://acme.example.com", {
          name: "Acme's app",
          redirectUris: [REDIRECT],
          postLogoutRedirectUris: [],
          scopes: null,
          authMethod: "none",
          firstParty: false,
        }),
      );
    });
    const admin = createDb(t.adminUrl);
    try {
      expect(await linkClients(admin.db, NEW)).toBe(0);
      const links = await admin.pool.query("select 1 from oauth_client_resource where client_id = $1", [
        clientId,
      ]);
      expect(links.rowCount).toBe(1);
    } finally {
      await admin.pool.end();
    }
  });
});
