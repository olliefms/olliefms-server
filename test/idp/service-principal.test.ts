import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BUILTIN_ISSUER,
  createServicePrincipal,
  findPrincipalBySubject,
  retireServicePrincipal,
} from "../../src/core/auth/directory.js";
import { UNLINKED_ISSUER } from "../../src/core/auth/provisioning.js";
import { reachOf } from "../../src/core/auth/reach.js";
import { principal as principalTable } from "../../src/db/schema/index.js";
import { registerClient } from "../../src/idp/clients.js";
import { checkSigningKey } from "../../src/idp/keys.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";

// A service account's principal at the built-in issuer: (builtin, client id),
// kind service. Created with its client, retired (disabled and unlinked, never
// deleted) with it. The core resolves its client_credentials token as an
// ordinary token principal labelled service.

const RESOURCE = "http://localhost:3000";

let t: TestApp;

const basic = (clientId: string, secret: string) =>
  `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`;

// A service client and its principal, as service-account create makes them.
async function serviceAccount(scopes: string[]) {
  return t.db.transaction(async (tx) => {
    const made = await registerClient(tx, RESOURCE, {
      kind: "service",
      name: "Telematics",
      authMethod: "client_secret_basic",
      scopes,
      description: null,
    });
    const principal = await createServicePrincipal(tx, { clientId: made.clientId, name: "Telematics" });
    return { clientId: made.clientId, secret: made.clientSecret as string, principalId: principal.id };
  });
}

async function token(clientId: string, secret: string, scope?: string) {
  const res = await t.app.request("/idp/oauth2/token", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: basic(clientId, secret),
    },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      resource: RESOURCE,
      ...(scope ? { scope } : {}),
    }).toString(),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

beforeAll(async () => {
  t = await testApp();
  if (!t.authServer) throw new Error("built-in mode");
  await checkSigningKey(t.authServer, t.config);
});
afterAll(async () => {
  await t.stop();
});

describe("createServicePrincipal", () => {
  it("makes an active service principal keyed by the client id, with no email", async () => {
    const made = await serviceAccount(["olliefms:positions:write"]);
    const row = await findPrincipalBySubject(t.db, BUILTIN_ISSUER, made.clientId);
    expect(row).toMatchObject({
      id: made.principalId,
      kind: "service",
      status: "active",
      displayName: "Telematics",
      name: "Telematics",
      username: null,
      email: null,
      emailVerified: false,
    });
    // Its own id, never the client's.
    expect(row?.id).not.toBe(made.clientId);
  });

  it("refuses a second principal for the same client", async () => {
    const made = await serviceAccount(["olliefms:trips:read"]);
    await expect(
      t.db.transaction((tx) => createServicePrincipal(tx, { clientId: made.clientId, name: "Again" })),
    ).rejects.toThrow();
  });
});

describe("retireServicePrincipal", () => {
  it("disables and unlinks the principal, keeping the row", async () => {
    const made = await serviceAccount(["olliefms:trips:read"]);
    const retired = await t.db.transaction((tx) => retireServicePrincipal(tx, made.clientId));
    expect(retired?.before).toMatchObject({ status: "active", issuer: BUILTIN_ISSUER });
    expect(retired?.after).toMatchObject({
      id: made.principalId,
      status: "disabled",
      issuer: UNLINKED_ISSUER,
      subject: made.principalId,
    });
    expect(await findPrincipalBySubject(t.db, BUILTIN_ISSUER, made.clientId)).toBeUndefined();
    const [kept] = await t.db.select().from(principalTable).where(eq(principalTable.id, made.principalId));
    expect(kept?.kind).toBe("service");
  });

  it("touches nothing that is not a service principal", async () => {
    const user = await createUser(t, { username: "ursula", password: "correct horse battery", roles: [] });
    expect(await t.db.transaction((tx) => retireServicePrincipal(tx, user.id))).toBeUndefined();
    expect(await findPrincipalBySubject(t.db, BUILTIN_ISSUER, user.id)).toMatchObject({ status: "active" });
    expect(await t.db.transaction((tx) => retireServicePrincipal(tx, "no-such-client"))).toBeUndefined();
  });
});

describe("a service account's token in the core", () => {
  it("resolves to a token principal labelled service, with no driver profile", async () => {
    const made = await serviceAccount(["olliefms:trips:read", "olliefms:trips:read:self"]);
    const issued = await token(made.clientId, made.secret);
    expect(issued.status).toBe(200);
    const me = await t.app.request("/v1/me", {
      headers: { authorization: `Bearer ${issued.body.access_token as string}` },
    });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      id: made.principalId,
      kind: "service",
      displayName: "Telematics",
      driverProfileId: null,
      scopes: ["olliefms:trips:read", "olliefms:trips:read:self"],
    });
  });

  it("reaches no records through a :self scope", () => {
    const service = { kind: "token" as const, scopes: ["stops:read:self"] };
    expect(reachOf(service, "stops:read")).toEqual({ kind: "own", driverProfileId: null, truckId: null });
  });
});
