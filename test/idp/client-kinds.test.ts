import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServicePrincipal } from "../../src/core/auth/directory.js";
import { oauthClient } from "../../src/db/schema/idp.js";
import { type ClientSpec, registerClient, type ServiceSpec } from "../../src/idp/clients.js";
import { applyClientsFile, ClientsFileProblem, readClientsFile } from "../../src/idp/clientsFile.js";
import { checkSigningKey } from "../../src/idp/keys.js";
import { noteUsed } from "../../src/idp/oauthRoutes.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { auditDuring, cli } from "../helpers/cli.js";

// oauth_client.kind: interactive, service and dynamic clients, what the
// database holds each to, what `idp client …` and the seed file may do to
// each, and last_used_at.

const RESOURCE = "http://localhost:3000";
const REDIRECT = "https://app.example.com/callback";

let t: TestApp;

const row = async (clientId: string) =>
  (await t.db.select().from(oauthClient).where(eq(oauthClient.clientId, clientId)))[0];

const register = (spec: ClientSpec | ServiceSpec) =>
  t.db.transaction((tx) => registerClient(tx, RESOURCE, spec));

const service = (name = "Telematics"): ServiceSpec => ({
  kind: "service",
  name,
  authMethod: "client_secret_basic",
  scopes: ["olliefms:positions:write"],
  description: null,
});

const dynamic = (name = "Self registered"): ClientSpec => ({
  kind: "dynamic",
  name,
  redirectUris: [REDIRECT],
  postLogoutRedirectUris: [],
  authMethod: "none",
  scopes: ["openid", "olliefms:trips:read"],
  firstParty: false,
});

const basic = (clientId: string, secret: string) =>
  `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`;

beforeAll(async () => {
  t = await testApp();
  if (!t.authServer) throw new Error("built-in mode");
  await checkSigningKey(t.authServer, t.config);
});
afterAll(async () => {
  await t.stop();
});

describe("oauth_client.kind", () => {
  it("is interactive for a client an admin adds, and is shown with the last use", async () => {
    const added = (
      await cli(t, ["idp", "client", "add", "--name", "Web", "--redirect-uri", REDIRECT, "--json"])
    ).json();
    expect((await row(added.clientId))?.kind).toBe("interactive");
    const listed = await cli(t, ["idp", "client", "list", "--json"]);
    expect(
      listed.json().clients.find((c: { clientId: string }) => c.clientId === added.clientId),
    ).toMatchObject({ kind: "interactive", lastUsedAt: null });
    const text = await cli(t, ["idp", "client", "list"]);
    expect(text.stdout).toMatch(/CLIENT\s+KIND\s+NAME.*LAST USED/);
  });

  it("holds a service account to client_credentials and a confidential method", async () => {
    const made = await register(service());
    expect(await row(made.clientId)).toMatchObject({
      kind: "service",
      grantTypes: ["client_credentials"],
      clientCredentialsScopes: ["olliefms:positions:write"],
      redirectUris: [],
      skipConsent: false,
    });
    expect(made.clientSecret).toBeTruthy();
    const set = (values: Record<string, unknown>) =>
      t.db.update(oauthClient).set(values).where(eq(oauthClient.clientId, made.clientId));
    await expect(set({ tokenEndpointAuthMethod: "none" })).rejects.toThrow();
    await expect(set({ grantTypes: ["authorization_code"] })).rejects.toThrow();
    // Nor may any other kind use the grant.
    const web = await register({ ...dynamic(), kind: "interactive", authMethod: "client_secret_basic" });
    await expect(
      t.db
        .update(oauthClient)
        .set({ grantTypes: ["client_credentials"] })
        .where(eq(oauthClient.clientId, web.clientId)),
    ).rejects.toThrow();
  });

  it("holds a dynamic client to public and never first-party", async () => {
    const made = await register(dynamic());
    expect(await row(made.clientId)).toMatchObject({ kind: "dynamic", tokenEndpointAuthMethod: "none" });
    const set = (values: Record<string, unknown>) =>
      t.db.update(oauthClient).set(values).where(eq(oauthClient.clientId, made.clientId));
    await expect(set({ skipConsent: true })).rejects.toThrow();
    await expect(set({ tokenEndpointAuthMethod: "client_secret_basic" })).rejects.toThrow();
    await expect(set({ kind: "other" })).rejects.toThrow();
    // The writer refuses one too, before the database does.
    await expect(register({ ...dynamic(), firstParty: true })).rejects.toThrow(/consent/);
  });
});

describe("idp client commands on other kinds", () => {
  it("refuse a service account (exit 4 service-account), audited, and change nothing", async () => {
    const made = await register(service("Refused"));
    for (const verb of ["remove", "disable", "enable", "rotate-secret"]) {
      const { result, rows } = await auditDuring(t, () =>
        cli(t, ["idp", "client", verb, made.clientId, "--json"]),
      );
      expect(result.code, verb).toBe(4);
      expect(result.stdout + result.stderr).toContain('"reason":"service-account"');
      expect(rows).toMatchObject([{ command: `idp client ${verb}`, result: "refused" }]);
    }
    expect(await row(made.clientId)).toMatchObject({ disabled: false, clientSecret: expect.any(String) });
  });

  it("disable, enable and remove a dynamic client, whose secret there is none to rotate", async () => {
    const made = await register(dynamic("Cleanup"));
    expect((await cli(t, ["idp", "client", "disable", made.clientId])).code).toBe(0);
    expect((await row(made.clientId))?.disabled).toBe(true);
    expect((await cli(t, ["idp", "client", "enable", made.clientId])).code).toBe(0);
    const rotate = await cli(t, ["idp", "client", "rotate-secret", made.clientId, "--json"]);
    expect(rotate.code).toBe(4);
    expect(rotate.stdout + rotate.stderr).toContain('"reason":"public-client"');
    expect((await cli(t, ["idp", "client", "remove", made.clientId])).code).toBe(0);
    expect(await row(made.clientId)).toBeUndefined();
  });
});

describe("IDP_CLIENTS_FILE and other kinds", () => {
  it("fails, changing nothing, when it names a service account or a dynamic client", async () => {
    const dir = mkdtempSync(join(tmpdir(), "olliefms-kinds-"));
    const file = join(dir, "clients.json");
    for (const made of [await register(service("Seeded")), await register(dynamic("Seeded dynamic"))]) {
      const before = await row(made.clientId);
      writeFileSync(
        file,
        JSON.stringify({
          clients: [
            { clientId: "seed-new-one", name: "New", authMethod: "none", redirectUris: [REDIRECT] },
            { clientId: made.clientId, name: "Taken", authMethod: "none", redirectUris: [REDIRECT] },
          ],
        }),
      );
      await expect(applyClientsFile(t.db, t.config, readClientsFile(file, "olliefms:"))).rejects.toThrow(
        ClientsFileProblem,
      );
      expect(await row(made.clientId)).toEqual(before);
      expect(await row("seed-new-one")).toBeUndefined();
    }
  });
});

describe("last_used_at", () => {
  it("is set when a token is issued, and written at most once a minute", async () => {
    const made = await t.db.transaction(async (tx) => {
      const client = await registerClient(tx, RESOURCE, service("Used"));
      await createServicePrincipal(tx, { clientId: client.clientId, name: "Used" });
      return client;
    });
    expect((await row(made.clientId))?.lastUsedAt).toBeNull();
    const res = await t.app.request("/idp/oauth2/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: basic(made.clientId, made.clientSecret as string),
      },
      body: new URLSearchParams({ grant_type: "client_credentials", resource: RESOURCE }).toString(),
    });
    expect(res.status).toBe(200);
    const first = (await row(made.clientId))?.lastUsedAt;
    expect(first).toBeInstanceOf(Date);
    // Within the minute: unchanged.
    await noteUsed(t.db, made.clientId);
    expect((await row(made.clientId))?.lastUsedAt).toEqual(first);
    // Older than a minute: moved.
    await t.db
      .update(oauthClient)
      .set({ lastUsedAt: sql`now() - interval '2 minutes'` })
      .where(eq(oauthClient.clientId, made.clientId));
    const stale = (await row(made.clientId))?.lastUsedAt as Date;
    await noteUsed(t.db, made.clientId);
    const moved = (await row(made.clientId))?.lastUsedAt;
    expect(moved?.getTime()).toBeGreaterThan(stale.getTime());
  });

  it("never fails issuance when it cannot be written", async () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (message: string) => errors.push(message);
    try {
      // A client id no row holds updates nothing; a broken store only logs.
      await noteUsed(
        {
          execute: () => {
            throw Object.assign(new Error("x"), { code: "57P01" });
          },
        } as never,
        "c",
      );
    } finally {
      console.error = original;
    }
    expect(errors.join("\n")).toContain("57P01");
  });
});
