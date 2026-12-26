import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verification } from "../../src/db/schema/auth.js";
import { oauthClient, oauthConsent, oauthRefreshToken } from "../../src/db/schema/idp.js";
import { checkSigningKey } from "../../src/idp/keys.js";
import { hashSecret } from "../../src/idp/secrets.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { auditDuring, SECRETS } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// /v1/idp/clients: the authorization server's clients over HTTP, system:admin
// on every route.

const TYPE = "https://olliefms.org/problems/";
const REDIRECT = "https://app.example.com/callback";

let t: TestApp;
let owner: Record<string, string>;
let fleet: Record<string, string>;
let danaId: string;
let ownerId: string;

type Json = Record<string, unknown>;

async function call(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
  extra: Record<string, string> = {},
) {
  const res = await t.app.request(path, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...extra },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { res, status: res.status, body: (text ? JSON.parse(text) : null) as Json };
}

const row = async (clientId: string) =>
  (await t.db.select().from(oauthClient).where(eq(oauthClient.clientId, clientId)))[0];

// A refresh token, a consent and an unspent code, as the plugin stores them.
async function grant(clientId: string) {
  const now = new Date();
  await t.db.insert(oauthRefreshToken).values({
    token: hashSecret(randomBytes(16).toString("hex")),
    clientId,
    userId: danaId,
    scopes: ["offline_access", "olliefms:trips:read"],
    createdAt: now,
    expiresAt: new Date(now.getTime() + 60_000),
  });
  await t.db
    .insert(oauthConsent)
    .values({ clientId, userId: danaId, scopes: ["olliefms:trips:read"], createdAt: now });
  await code(clientId);
}

async function code(clientId: string) {
  const now = new Date();
  await t.db.insert(verification).values({
    identifier: hashSecret(randomBytes(16).toString("hex")),
    expiresAt: new Date(now.getTime() + 60_000),
    value: JSON.stringify({
      type: "authorization_code",
      query: { client_id: clientId, scope: "olliefms:trips:read" },
      userId: danaId,
      sessionId: randomBytes(16).toString("hex"),
    }),
  });
}

const counts = async (clientId: string) => ({
  refreshTokens: (await t.db.select().from(oauthRefreshToken).where(eq(oauthRefreshToken.clientId, clientId)))
    .length,
  consents: (await t.db.select().from(oauthConsent).where(eq(oauthConsent.clientId, clientId))).length,
  codes: (await t.db.select().from(verification)).filter((v) => v.value.includes(`"client_id":"${clientId}"`))
    .length,
});

const create = (body: Json, headers = owner, extra: Record<string, string> = {}) =>
  call("POST", "/v1/idp/clients", headers, body, extra);

beforeAll(async () => {
  t = await testApp();
  ownerId = (await createUser(t, { username: "olive", password: SECRETS.first, roles: ["owner"] })).id;
  await createUser(t, { username: "fiona", password: SECRETS.first, roles: ["fleet_manager"] });
  danaId = (await createUser(t, { username: "dana", password: SECRETS.first, roles: ["dispatcher"] })).id;
  owner = (await accessTokenFor(t, "olive")).headers;
  fleet = (await accessTokenFor(t, "fiona")).headers;
  if (!t.authServer) throw new Error("built-in mode");
  await checkSigningKey(t.authServer, t.config);
});
afterAll(async () => {
  await t.stop();
});

describe("/v1/idp/clients", () => {
  it("needs system:admin on every route, reads included", async () => {
    for (const [method, path] of [
      ["GET", "/v1/idp/clients"],
      ["GET", "/v1/idp/clients/abc"],
      ["POST", "/v1/idp/clients"],
      ["POST", "/v1/idp/clients/abc/disable"],
      ["POST", "/v1/idp/clients/abc/rotate-secret"],
      ["DELETE", "/v1/idp/clients/abc"],
    ] as const) {
      const res = await call(method, path, fleet, method === "POST" ? {} : undefined);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.body.requiredScope).toBe("olliefms:system:admin");
    }
  });

  it("registers a confidential client, returns its secret once and stores only the hash", async () => {
    const { result, rows } = await auditDuring(t, () =>
      create({
        name: "Reports",
        redirectUris: [REDIRECT],
        scopes: ["openid", "olliefms:trips:read"],
        firstParty: true,
      }),
    );
    expect(result.status).toBe(201);
    expect(result.res.headers.get("cache-control")).toBe("no-store");
    const client = result.body.client as Json;
    const secret = result.body.clientSecret as string;
    expect(client).toMatchObject({
      name: "Reports",
      type: "confidential",
      authMethod: "client_secret_basic",
      firstParty: true,
      status: "enabled",
    });
    expect((await row(client.clientId as string))?.clientSecret).toBe(hashSecret(secret));
    expect(rows).toMatchObject([
      {
        command: "idp client add",
        result: "ok",
        osUser: "(api)",
        actorPrincipalId: ownerId,
        target: client.clientId,
        detail: { name: "Reports", credentialKind: "token" },
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain(secret);
    const listed = await call("GET", "/v1/idp/clients", owner);
    expect(JSON.stringify(listed.body)).not.toContain(secret);
    const one = await call("GET", `/v1/idp/clients/${client.clientId}`, owner);
    expect(one.body).toEqual(client);
  });

  it("registers a public client with no secret", async () => {
    const res = await create({ name: "SPA", redirectUris: [REDIRECT], authMethod: "none" });
    expect(res.status).toBe(201);
    expect(res.body.clientSecret).toBeNull();
    expect((res.body.client as Json).type).toBe("public");
  });

  it("refuses Idempotency-Key, a bad redirect URI and an unknown scope", async () => {
    const before = (await t.db.select().from(oauthClient)).length;
    const keyed = await create({ name: "K", redirectUris: [REDIRECT] }, owner, { "idempotency-key": "k-1" });
    expect(keyed.status).toBe(400);
    const http = await create({ name: "H", redirectUris: ["http://app.example.com/cb"] });
    expect(http.status).toBe(422);
    expect(http.body.type).toBe(`${TYPE}invalid-client`);
    for (const scopes of [["olliefms:nope:x"], ["trips:read"]]) {
      const res = await create({ name: "S", redirectUris: [REDIRECT], scopes });
      expect(res.status).toBe(422);
      expect(res.body.type).toBe(`${TYPE}unknown-scope`);
    }
    expect((await create({ name: "E", redirectUris: [] })).status).toBe(400);
    expect((await create({ name: "E", redirectUris: [REDIRECT], extra: 1 })).status).toBe(400);
    expect((await t.db.select().from(oauthClient)).length).toBe(before);
  });

  it("disable drops refresh tokens and codes, enable drops codes, and consents survive both", async () => {
    const made = await create({ name: "D", redirectUris: [REDIRECT], authMethod: "none" });
    const clientId = (made.body.client as Json).clientId as string;
    await grant(clientId);
    const { result: off, rows } = await auditDuring(t, () =>
      call("POST", `/v1/idp/clients/${clientId}/disable`, owner),
    );
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({
      client: { status: "disabled" },
      changed: true,
      dropped: { refreshTokens: 1, codes: 1 },
    });
    expect(await counts(clientId)).toEqual({ refreshTokens: 0, consents: 1, codes: 0 });
    expect(rows).toMatchObject([
      {
        command: "idp client disable",
        detail: { changed: true, refreshTokens: 1, codes: 1, credentialKind: "token" },
      },
    ]);
    await code(clientId);
    const on = await call("POST", `/v1/idp/clients/${clientId}/enable`, owner);
    expect(on.body).toMatchObject({ client: { status: "enabled" }, dropped: { codes: 1 } });
    expect(await counts(clientId)).toEqual({ refreshTokens: 0, consents: 1, codes: 0 });
  });

  it("rotates a confidential client's secret, and refuses a public one", async () => {
    const made = await create({ name: "R", redirectUris: [REDIRECT] });
    const clientId = (made.body.client as Json).clientId as string;
    const keyed = await call("POST", `/v1/idp/clients/${clientId}/rotate-secret`, owner, undefined, {
      "idempotency-key": "k-2",
    });
    expect(keyed.status).toBe(400);
    const rotated = await call("POST", `/v1/idp/clients/${clientId}/rotate-secret`, owner);
    expect(rotated.status).toBe(200);
    expect(rotated.res.headers.get("cache-control")).toBe("no-store");
    expect((await row(clientId))?.clientSecret).toBe(hashSecret(rotated.body.clientSecret as string));
    const spa = await create({ name: "P", redirectUris: [REDIRECT], authMethod: "none" });
    const { result, rows } = await auditDuring(t, () =>
      call("POST", `/v1/idp/clients/${(spa.body.client as Json).clientId}/rotate-secret`, owner),
    );
    expect(result.status).toBe(409);
    expect(result.body.type).toBe(`${TYPE}public-client`);
    expect(rows).toMatchObject([{ command: "idp client rotate-secret", result: "refused" }]);
  });

  it("removes a client with its grants; an unknown one is not found", async () => {
    const made = await create({ name: "X", redirectUris: [REDIRECT], authMethod: "none" });
    const clientId = (made.body.client as Json).clientId as string;
    await grant(clientId);
    const { result, rows } = await auditDuring(t, () => call("DELETE", `/v1/idp/clients/${clientId}`, owner));
    expect(result.status).toBe(204);
    expect(await row(clientId)).toBeUndefined();
    expect(await counts(clientId)).toEqual({ refreshTokens: 0, consents: 0, codes: 0 });
    expect(rows).toMatchObject([
      { command: "idp client remove", target: clientId, detail: { refreshTokens: 1, codes: 1 } },
    ]);
    const missing = await auditDuring(t, () => call("DELETE", `/v1/idp/clients/${clientId}`, owner));
    expect(missing.result.status).toBe(404);
    expect(missing.rows).toMatchObject([{ result: "refused", target: null }]);
    const odd = await auditDuring(t, () => call("POST", "/v1/idp/clients/not%20an%20id!/disable", owner));
    expect(odd.result.status).toBe(404);
    expect(odd.rows).toMatchObject([{ result: "refused", target: null, detail: { clientId: null } }]);
  });
});

describe("client names", () => {
  it("refuse bidirectional controls and a zero-width space", async () => {
    for (const name of ["Fleet‮app", "Fleet​app"]) {
      const res = await call("POST", "/v1/idp/clients", owner, { name, redirectUris: [REDIRECT] });
      expect(res.status, JSON.stringify(name)).toBe(400);
    }
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/idp/clients");
});
