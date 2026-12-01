import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { verification } from "../../src/db/schema/auth.js";
import {
  oauthClient,
  oauthClientResource,
  oauthConsent,
  oauthRefreshToken,
} from "../../src/db/schema/idp.js";
import { adminAudit } from "../../src/db/schema/index.js";
import { applyClientsFile, ClientsFileProblem, readClientsFile } from "../../src/idp/clientsFile.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { hashSecret } from "../../src/idp/secrets.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { auditDuring, cli, cliEnv } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";

// The authorization server's clients: `olliefms idp client …` and
// IDP_CLIENTS_FILE. Secrets are shown once and stored only hashed.

const RESOURCE = "http://localhost:3000";
const REDIRECT = "https://app.example.com/callback";

let t: TestApp;

const clientRow = async (clientId: string) =>
  (await t.db.select().from(oauthClient).where(eq(oauthClient.clientId, clientId)))[0];

// A client_credentials request: no client here may use the grant, so an
// authenticated client gets unauthorized_client and a bad secret invalid_client.
async function authenticate(clientId: string, secret: string) {
  const res = await t.app.request("/idp/oauth2/token", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`,
    },
    body: new URLSearchParams({ grant_type: "client_credentials", resource: RESOURCE }).toString(),
  });
  return ((await res.json()) as { error?: string }).error;
}

beforeAll(async () => {
  t = await testApp();
  // As boot does: the plugin seeds the API resource the clients link to.
  await t.authServer?.$context;
});
afterAll(async () => {
  await t.stop();
});

describe("olliefms idp client", () => {
  it("add registers a confidential client, shows its secret once and stores only the hash", async () => {
    const { result, rows } = await auditDuring(t, () =>
      cli(t, [
        "idp",
        "client",
        "add",
        "--name",
        "Reports",
        "--redirect-uri",
        REDIRECT,
        "--scope",
        "trips:read",
        "--first-party",
        "--json",
      ]),
    );
    expect(result.code).toBe(0);
    const { clientId, clientSecret } = result.json() as { clientId: string; clientSecret: string };
    expect(clientSecret.length).toBeGreaterThanOrEqual(43);
    const row = await clientRow(clientId);
    expect(row).toMatchObject({
      clientSecret: hashSecret(clientSecret),
      tokenEndpointAuthMethod: "client_secret_basic",
      requirePKCE: true,
      skipConsent: true,
      redirectUris: [REDIRECT],
      grantTypes: ["authorization_code", "refresh_token"],
      clientCredentialsScopes: [],
      applicationType: "web",
    });
    expect(row?.scopes).toEqual(["openid", "profile", "email", "offline_access", "olliefms:trips:read"]);
    expect(
      await t.db.select().from(oauthClientResource).where(eq(oauthClientResource.clientId, clientId)),
    ).toMatchObject([{ resourceId: RESOURCE }]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ command: "idp client add", target: clientId, result: "ok" });
    expect(JSON.stringify(rows[0])).not.toContain(clientSecret);
    expect(JSON.stringify(rows[0])).not.toContain(hashSecret(clientSecret));

    const listed = await cli(t, ["idp", "client", "list", "--json"]);
    expect(listed.code).toBe(0);
    expect(listed.stdout).not.toContain(clientSecret);
    expect(listed.stdout).not.toContain(hashSecret(clientSecret));
    expect(listed.json().clients).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ clientId, type: "confidential", status: "enabled" }),
      ]),
    );
    expect(await authenticate(clientId, clientSecret)).toBe("unauthorized_client");
    expect(await authenticate(clientId, "x".repeat(43))).toBe("invalid_client");
  });

  it("add --public registers a client with no secret", async () => {
    const res = await cli(t, [
      "idp",
      "client",
      "add",
      "--name",
      "SPA",
      "--redirect-uri",
      "http://127.0.0.1:8080/cb",
      "--public",
      "--json",
    ]);
    expect(res.code).toBe(0);
    const { clientId, clientSecret } = res.json() as { clientId: string; clientSecret?: string };
    expect(clientSecret).toBeUndefined();
    expect(await clientRow(clientId)).toMatchObject({
      clientSecret: null,
      tokenEndpointAuthMethod: "none",
      applicationType: "native",
    });
  });

  it.each([
    [["--redirect-uri", REDIRECT]],
    [["--name", "x", "--redirect-uri", "http://app.example.com/cb"]],
    [["--name", "x", "--redirect-uri", "https://app.example.com/cb#frag"]],
    [["--name", "x", "--redirect-uri", REDIRECT, "--scope", "trips:*"]],
    [["--name", "x", "--redirect-uri", REDIRECT, "--public", "--auth-method", "client_secret_post"]],
    [["--name", "x"]],
  ])("add refuses bad arguments %#, changing and auditing nothing", async (args) => {
    const { result, rows } = await auditDuring(t, () => cli(t, ["idp", "client", "add", ...args]));
    expect(result.code).toBe(2);
    expect(rows).toEqual([]);
  });

  it("rotate-secret replaces the secret at once; a public client has none to rotate", async () => {
    const added = (
      await cli(t, ["idp", "client", "add", "--name", "R", "--redirect-uri", REDIRECT, "--json"])
    ).json();
    const rotated = await cli(t, ["idp", "client", "rotate-secret", added.clientId, "--json"]);
    expect(rotated.code).toBe(0);
    const { clientSecret } = rotated.json() as { clientSecret: string };
    expect(clientSecret).not.toBe(added.clientSecret);
    expect(await authenticate(added.clientId, added.clientSecret)).toBe("invalid_client");
    expect(await authenticate(added.clientId, clientSecret)).toBe("unauthorized_client");

    const spa = (
      await cli(t, ["idp", "client", "add", "--name", "P", "--redirect-uri", REDIRECT, "--public", "--json"])
    ).json();
    const { result, rows } = await auditDuring(t, () =>
      cli(t, ["idp", "client", "rotate-secret", spa.clientId]),
    );
    expect(result.code).toBe(4);
    expect(rows).toMatchObject([
      { command: "idp client rotate-secret", result: "refused", target: spa.clientId },
    ]);
  });

  it("disable, enable and remove change the client and are audited; an unknown client is not found", async () => {
    const added = (
      await cli(t, ["idp", "client", "add", "--name", "D", "--redirect-uri", REDIRECT, "--json"])
    ).json();
    const off = await cli(t, ["idp", "client", "disable", added.clientId, "--json"]);
    expect(off.json()).toMatchObject({ status: "disabled", changed: true });
    expect((await clientRow(added.clientId))?.disabled).toBe(true);
    expect(await authenticate(added.clientId, added.clientSecret)).toBe("invalid_client");
    const on = await cli(t, ["idp", "client", "enable", added.clientId, "--json"]);
    expect(on.json()).toMatchObject({ status: "enabled", changed: true });
    const { result, rows } = await auditDuring(t, () =>
      cli(t, ["idp", "client", "remove", added.clientId, "--json"]),
    );
    expect(result.json()).toMatchObject({ removed: true });
    expect(rows).toMatchObject([{ command: "idp client remove", target: added.clientId, result: "ok" }]);
    expect(await clientRow(added.clientId)).toBeUndefined();
    const missing = await auditDuring(t, () => cli(t, ["idp", "client", "remove", added.clientId]));
    expect(missing.result.code).toBe(3);
    expect(missing.rows).toMatchObject([{ result: "refused", target: null }]);
    // A value that is not a client id is never echoed or stored.
    const odd = await auditDuring(t, () => cli(t, ["idp", "client", "remove", "not a client id!"]));
    expect(odd.result.code).toBe(2);
    expect(odd.rows).toEqual([]);
  });
});

describe("IDP_CLIENTS_FILE", () => {
  const dir = mkdtempSync(join(tmpdir(), "olliefms-clients-"));
  const file = join(dir, "clients.json");
  const secretA = "a".repeat(40);
  const secretB = "b".repeat(40);
  const write = (clients: unknown[]) => writeFileSync(file, JSON.stringify({ clients }));
  const seed = async () => applyClientsFile(t.db, t.config, readClientsFile(file, "olliefms:"));
  const seedRows = () => t.db.select().from(adminAudit).where(eq(adminAudit.command, "idp client seed"));
  const spa = {
    clientId: "fleet-web",
    name: "Fleet web",
    authMethod: "none",
    redirectUris: [REDIRECT],
    scopes: ["olliefms:trips:read", "openid"],
    firstParty: true,
  };
  const reports = {
    clientId: "reports",
    name: "Reports",
    authMethod: "client_secret_basic",
    clientSecretFile: "reports.secret",
    redirectUris: ["https://reports.example.com/cb"],
  };

  it("creates the clients it names at boot, and audits each", async () => {
    writeFileSync(join(dir, "reports.secret"), `${secretA}\n`);
    write([spa, reports]);
    const config = loadConfig(cliEnv(t.url, { IDP_CLIENTS_FILE: file }));
    if (!t.authServer) throw new Error("built-in mode");
    await createBuiltinAccounts({ db: t.db, config, auth: t.auth, authServer: t.authServer }).prepare();
    expect(await clientRow("fleet-web")).toMatchObject({
      skipConsent: true,
      tokenEndpointAuthMethod: "none",
    });
    expect(await clientRow("reports")).toMatchObject({ clientSecret: hashSecret(secretA) });
    expect(await authenticate("reports", secretA)).toBe("unauthorized_client");
    const rows = await seedRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ osUser: "(server)", result: "ok" });
    expect(JSON.stringify(rows)).not.toContain(secretA);
    expect(JSON.stringify(rows)).not.toContain(hashSecret(secretA));
  });

  it("changes nothing when applied again, and brings a client to what the file says", async () => {
    expect(await seed()).toEqual({ created: [], changed: [] });
    await cli(t, ["idp", "client", "disable", "fleet-web"]);
    writeFileSync(join(dir, "reports.secret"), secretB);
    write([{ ...spa, redirectUris: [REDIRECT, "https://app.example.com/other"] }, reports]);
    expect(await seed()).toEqual({ created: [], changed: ["fleet-web", "reports"] });
    expect(await clientRow("fleet-web")).toMatchObject({
      redirectUris: [REDIRECT, "https://app.example.com/other"],
      // The admin's disable stays.
      disabled: true,
    });
    expect(await authenticate("reports", secretA)).toBe("invalid_client");
    expect(await authenticate("reports", secretB)).toBe("unauthorized_client");
    const last = (await seedRows()).at(-1);
    expect(last?.detail).toMatchObject({ clientId: "reports", changed: ["secret"] });
  });

  it("ends a client's grants when its authentication or redirect URIs change, and only then", async () => {
    const userId = (
      await createUser(t, { username: "gus", password: "correct horse battery", roles: ["dispatcher"] })
    ).id;
    const app = {
      clientId: "grants-app",
      name: "Grants",
      authMethod: "client_secret_post",
      clientSecretFile: "reports.secret",
      redirectUris: ["https://grants.example.com/cb"],
    };
    const grantsOf = async () => ({
      refreshTokens: (
        await t.db.select().from(oauthRefreshToken).where(eq(oauthRefreshToken.clientId, app.clientId))
      ).length,
      consents: (await t.db.select().from(oauthConsent).where(eq(oauthConsent.clientId, app.clientId)))
        .length,
      codes: (
        await t.db
          .select()
          .from(verification)
          .where(like(verification.value, `%${app.clientId}%`))
      ).length,
    });
    // A refresh token, a consent and a code not yet spent, as the plugin stores them.
    const grant = async () => {
      const now = new Date();
      await t.db.insert(oauthRefreshToken).values({
        token: hashSecret(randomUUID()),
        clientId: app.clientId,
        userId,
        scopes: ["offline_access", "olliefms:trips:read"],
        createdAt: now,
        expiresAt: new Date(now.getTime() + 60_000),
      });
      await t.db.insert(oauthConsent).values({
        clientId: app.clientId,
        userId,
        scopes: ["olliefms:trips:read"],
        createdAt: now,
      });
      await t.db.insert(verification).values({
        identifier: hashSecret(randomUUID()),
        expiresAt: new Date(now.getTime() + 60_000),
        value: JSON.stringify({
          type: "authorization_code",
          query: { client_id: app.clientId, scope: "olliefms:trips:read" },
          userId,
          sessionId: randomUUID(),
        }),
      });
    };
    write([app]);
    expect(await seed()).toEqual({ created: ["grants-app"], changed: [] });
    await grant();
    const held = { refreshTokens: 1, consents: 1, codes: 1 };
    // A new name or secret keeps them.
    writeFileSync(join(dir, "reports.secret"), secretA);
    write([{ ...app, name: "Grants 2" }]);
    expect(await seed()).toEqual({ created: [], changed: ["grants-app"] });
    expect(await grantsOf()).toEqual(held);
    // A new authentication method ends them.
    write([{ ...app, name: "Grants 2", authMethod: "client_secret_basic" }]);
    expect(await seed()).toEqual({ created: [], changed: ["grants-app"] });
    expect(await grantsOf()).toEqual({ refreshTokens: 0, consents: 0, codes: 0 });
    expect((await seedRows()).at(-1)?.detail).toMatchObject({
      changed: ["authMethod"],
      dropped: held,
    });
    // So do new redirect URIs.
    await grant();
    write([
      {
        ...app,
        name: "Grants 2",
        authMethod: "client_secret_basic",
        redirectUris: ["https://grants.example.com/cb2"],
      },
    ]);
    expect(await seed()).toEqual({ created: [], changed: ["grants-app"] });
    expect(await grantsOf()).toEqual({ refreshTokens: 0, consents: 0, codes: 0 });
  });

  it.each([
    ["an unknown field", [{ ...spa, extra: 1 }]],
    ["an unknown scope", [{ ...spa, scopes: ["olliefms:nope:x"] }]],
    ["a confidential client without a secret", [{ ...reports, clientSecretFile: undefined }]],
    ["a public client with a secret", [{ ...spa, clientSecretFile: "reports.secret" }]],
    ["a short secret", [{ ...reports, clientSecretFile: "short.secret" }]],
    ["an http redirect", [{ ...spa, clientId: "x-1", redirectUris: ["http://app.example.com/cb"] }]],
    ["a client listed twice", [spa, spa]],
  ])("refuses %s and writes nothing", async (_, clients) => {
    writeFileSync(join(dir, "short.secret"), "short");
    write(clients);
    const before = await t.db.select().from(oauthClient);
    expect(() => readClientsFile(file, "olliefms:")).toThrow(ClientsFileProblem);
    expect(await t.db.select().from(oauthClient)).toEqual(before);
  });
});
