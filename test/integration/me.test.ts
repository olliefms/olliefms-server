import { eq } from "drizzle-orm";
import { decodeJwt } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_TABLET_SETTINGS } from "../../src/core/auth/deviceScopes.js";
import { ALL_SCOPES, SCOPE, SCOPE_CATALOG, type Scope } from "../../src/core/auth/scopes.js";
import { principal as principalTable, user as userTable } from "../../src/db/schema/index.js";
import { FEATURE_NAMES } from "../../src/features/catalog.js";
import { roleScopes } from "../../src/idp/roles.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { DEFAULT_DEVICE_SCOPES, enrol, seedTruck, unlock } from "../helpers/devices.js";
import { createUser, onWire } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
const ISSUER = "http://localhost:3000/idp";

type Me = { scopes: string[]; expiresAt: string | null; displayName: string };

// Nothing set, and no terminal: the server's zone is UTC.
// The tenant is named, and has no color or logo.
const OPEN = { status: "active", closing: null, accountUrl: null };
const NO_BRAND = { name: "Default", mainColor: null, menuColor: null, palette: null, logoUrl: null };
const NO_PREFERENCES = {
  timeZone: null,
  distanceUnit: null,
  language: null,
  effectiveTimeZone: "UTC",
  effectiveTimeZoneSource: "default",
};

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function me(t: TestApp, headers: Record<string, string>): Promise<Me> {
  const res = await t.app.request("/v1/me", { headers });
  expect(res.status).toBe(200);
  return (await res.json()) as Me;
}

// An access token's exp, as /v1/me reports it.
const expiryOf = (token: string) => new Date((decodeJwt(token).exp ?? 0) * 1000).toISOString();

describe.each([
  ["the default prefix", {}, "olliefms:"],
  ["a custom prefix", { OIDC_SCOPE_PREFIX: "fleet.test:" }, "fleet.test:"],
  ["an empty prefix", { OIDC_SCOPE_PREFIX: "" }, ""],
])("scope names on the wire with %s", (_name, env: Record<string, string>, prefix) => {
  let t: TestApp;
  let userId: string;
  let headers: Record<string, string>;
  let token: string;

  // Catalog order, whatever order the scopes were granted or asked for in.
  const wire = (scopes: readonly Scope[]) =>
    ALL_SCOPES.filter((s) => scopes.includes(s)).map((s) => `${prefix}${s}`);

  beforeAll(async () => {
    t = await testApp(env);
    userId = (await createUser(t, { username: "dana.dispatch", password: PASSWORD, roles: ["dispatcher"] }))
      .id;
    ({ token, headers } = await accessTokenFor(t, "dana.dispatch"));
  });
  afterAll(async () => {
    await t.stop();
  });

  it("reports a token with the whole entitlement on /v1/me", async () => {
    expect(await me(t, headers)).toEqual({
      id: userId,
      username: "dana.dispatch",
      displayName: "dana.dispatch",
      kind: "user",
      scopes: wire(roleScopes("dispatcher")),
      scopePrefix: prefix,
      driverProfileId: null,
      expiresAt: expiryOf(token),
      issuer: ISSUER,
      brand: NO_BRAND,
      features: FEATURE_NAMES,
      company: OPEN,
      preferences: NO_PREFERENCES,
    });
  });

  it("reports only a narrowed token's scopes, in catalog order", async () => {
    const asked = [SCOPE.stopsWriteSelf, SCOPE.tripsRead, SCOPE.meRead];
    const narrowed = await accessTokenFor(t, "dana.dispatch", asked);
    const body = await me(t, narrowed.headers);
    expect(body).toMatchObject({ kind: "user", scopePrefix: prefix });
    expect(body).not.toHaveProperty("scopedDown");
    expect(body.scopes).toEqual([`${prefix}me:read`, `${prefix}trips:read`, `${prefix}stops:write:self`]);
  });

  it("reports everything about a narrowed token, its own expiry included", async () => {
    const narrowed = await accessTokenFor(t, "dana.dispatch", [SCOPE.tripsRead, SCOPE.meRead]);
    expect(await me(t, narrowed.headers)).toEqual({
      id: userId,
      username: "dana.dispatch",
      displayName: "dana.dispatch",
      kind: "user",
      scopes: [`${prefix}me:read`, `${prefix}trips:read`],
      scopePrefix: prefix,
      driverProfileId: null,
      expiresAt: expiryOf(narrowed.token),
      issuer: ISSUER,
      brand: NO_BRAND,
      features: FEATURE_NAMES,
      company: OPEN,
      preferences: NO_PREFERENCES,
    });
  });

  it("still answers 401 to an anonymous caller", async () => {
    expect((await t.app.request("/v1/me")).status).toBe(401);
    expect((await t.app.request("/v1/me", { headers: bearer("nonsense") })).status).toBe(401);
  });

  it("names the missing scope in a 403 by its wire name", async () => {
    const narrowed = await accessTokenFor(t, "dana.dispatch", [SCOPE.meRead]);
    for (const path of ["/v1/events", "/v1/events/stream"]) {
      const res = await t.app.request(path, { headers: narrowed.headers });
      expect(res.status, path).toBe(403);
      expect(res.headers.get("www-authenticate")).toBe(
        `Bearer error="insufficient_scope", scope="${prefix}events:read", ` +
          'resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource"',
      );
      expect(await res.json()).toEqual({
        type: "https://olliefms.org/problems/insufficient_scope",
        title: "Forbidden",
        status: 403,
        detail: `Requires scope ${prefix}events:read`,
        requiredScope: `${prefix}events:read`,
      });
    }
  });

  it("publishes the catalog on the version route", async () => {
    const res = await t.app.request("/v1/system/version");
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as {
      scopePrefix: string;
      scopes: Array<{ name: string; description: string; status: string }>;
    };
    expect(body.scopePrefix).toBe(prefix);
    expect(body.scopes.map((s) => s.name)).toEqual(ALL_SCOPES.map((s) => `${prefix}${s}`));
    const entry = (scope: Scope) => body.scopes.find((s) => s.name === `${prefix}${scope}`);
    expect(entry(SCOPE.eventsRead)).toEqual({
      name: `${prefix}events:read`,
      description: SCOPE_CATALOG[SCOPE.eventsRead].description,
      status: "active",
    });
    expect(entry(SCOPE.checkCallsRead)?.status).toBe("active");
    expect(entry(SCOPE.blobsRead)?.status).toBe("active");
    expect(entry(SCOPE.revenueSettlementsRead)?.status).toBe("active");
    expect(entry(SCOPE.complianceWrite)?.status).toBe("active");
    expect(entry(SCOPE.scaleTicketsRead)?.status).toBe("active");
    expect(entry(SCOPE.hosRead)?.status).toBe("active");
    expect(text).not.toMatch(/reserved:|BACKFILL|post-parity/);
  });

  it("serves the OpenAPI document with the same prefix", async () => {
    const doc = (await (await t.app.request("/openapi.json")).json()) as {
      "x-scope-prefix": string;
      paths: Record<string, Record<string, { "x-required-scopes"?: string[] }>>;
    };
    expect(doc["x-scope-prefix"]).toBe(prefix);
    expect(doc.paths["/v1/events"]?.get?.["x-required-scopes"]).toEqual([`${prefix}events:read`]);
  });
});

describe("/v1/me details", () => {
  let t: TestApp;
  let linkedId: string;

  beforeAll(async () => {
    t = await testApp({}, { driverProfileIdFor: async (id) => (id === linkedId ? "driver-1" : null) });
  });
  afterAll(async () => {
    await t.stop();
  });

  const signedIn = async (username: string) => {
    const { id } = await createUser(t, { username, password: PASSWORD, roles: ["driver"] });
    return { id, ...(await accessTokenFor(t, username)) };
  };

  it("names the linked driver profile", async () => {
    const user = await signedIn("lee.linked");
    linkedId = user.id;
    expect(await me(t, user.headers)).toMatchObject({ driverProfileId: "driver-1" });
  });

  it("displays the principal's name, not one read from the user row", async () => {
    const user = await signedIn("una.named");
    const narrowed = await accessTokenFor(t, "una.named", [SCOPE.meRead]);
    await t.db
      .update(userTable)
      .set({ username: null, name: "Una Renamed" })
      .where(eq(userTable.id, user.id));
    for (const headers of [user.headers, narrowed.headers]) {
      const body = await me(t, headers);
      // Both from the principal directory, which this change of the user row does not touch.
      expect(body).toMatchObject({ displayName: "una.named", username: "una.named" });
    }
    await t.db
      .update(principalTable)
      .set({ displayName: "Una in the directory" })
      .where(eq(principalTable.id, user.id));
    for (const headers of [user.headers, narrowed.headers]) {
      expect(await me(t, headers)).toMatchObject({ displayName: "Una in the directory" });
    }
  });

  it("reports a truck device as itself, with its truck and an empty roster", async () => {
    await createUser(t, { username: "dev.enroller", password: PASSWORD, roles: ["owner"] });
    const user = await accessTokenFor(t, "dev.enroller");
    const truckId = "00000000-0000-7000-8000-0000000000aa";
    await seedTruck(t.db, { id: truckId });
    const { device, secret } = await enrol(t, user.headers, { truckId, name: "tablet" });
    const { token, expiresAt } = await unlock(t.app, device.id, secret);
    expect(await me(t, bearer(token))).toEqual({
      id: device.id,
      displayName: "tablet",
      kind: "device",
      scopes: onWire(DEFAULT_DEVICE_SCOPES),
      scopePrefix: "olliefms:",
      driverProfileId: null,
      expiresAt,
      issuer: null,
      truck: { id: truckId, unitNumber: `T-${truckId}` },
      roster: [],
      tablet: DEFAULT_TABLET_SETTINGS,
      brand: NO_BRAND,
      features: FEATURE_NAMES,
      company: OPEN,
      preferences: NO_PREFERENCES,
    });
    // A person's answer has neither field.
    const person = await me(t, user.headers);
    expect(person).not.toHaveProperty("truck");
    expect(person).not.toHaveProperty("roster");
  });
});
