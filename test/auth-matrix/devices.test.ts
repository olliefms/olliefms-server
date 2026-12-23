import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { TRUCK_DEVICE_SCOPES } from "../../src/core/auth/deviceScopes.js";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import { principal as principalTable } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, enrolRequest, seedTruck, unlock, unlockRequest } from "../helpers/devices.js";
import { onWire } from "../helpers/fixtures.js";
import { LocalIssuer } from "./localIssuer.js";

// Device credentials with an external issuer: the enroller is an access token's
// principal, and the device's own bearer is resolved before any JWS.

const RESOURCE = "http://localhost:3000";
const METADATA = `${RESOURCE}/.well-known/oauth-protected-resource`;

let t: TestApp;
let local: LocalIssuer;
let ext: ReturnType<typeof buildApp>;

beforeAll(async () => {
  t = await testApp();
  local = await LocalIssuer.start(RESOURCE);
  ext = buildApp({
    db: t.db,
    config: loadConfig({
      DATABASE_URL: t.url,
      AUTH_SECRET: "t".repeat(40),
      PUBLIC_BASE_URL: RESOURCE,
      RP_ID: "localhost",
      OIDC_ISSUER: local.issuer,
      RATE_LIMIT: "off",
    }),
    version: "test",
    driverProfileIdFor: async () => null,
    eventBus: t.eventBus,
    notificationBus: t.notificationBus,
  });
});

afterAll(async () => {
  await local?.stop();
  await t?.stop();
});

// The external-mode app with the database that holds its trucks.
const onExt = () => ({ app: ext, db: t.db });

let subjects = 0;
async function tokenFor(scopes: readonly Scope[]) {
  const subject = `person-${++subjects}`;
  await t.db
    .insert(principalTable)
    .values({ kind: "user", issuer: local.issuer, subject, status: "active", displayName: subject });
  const token = await local.mintAccessToken({ subject, clientId: "app", scopes: onWire(scopes) });
  return { authorization: `Bearer ${token}` };
}

describe("device credentials with an external issuer", () => {
  it("lets a token principal with devices:write and the bundle enrol, and the device then works", async () => {
    const headers = await tokenFor([SCOPE.devicesWrite, SCOPE.devicesRead, ...TRUCK_DEVICE_SCOPES]);
    const { device, secret } = await enrol(onExt(), headers);
    const { headers: deviceH } = await unlock(ext, device.id, secret);
    const who = await ext.request("/v1/me", { headers: deviceH });
    expect(who.status).toBe(200);
    expect(await who.json()).toMatchObject({ kind: "device", issuer: null, truck: { id: device.truckId } });
    expect((await ext.request(`/v1/devices/${device.id}`, { headers })).status).toBe(200);
    expect((await ext.request(`/v1/devices/${device.id}/revoke`, { method: "POST", headers })).status).toBe(
      200,
    );
    const after = await ext.request("/v1/me", { headers: deviceH });
    expect(after.status).toBe(401);
    expect(after.headers.get("www-authenticate")).toBe(
      `Bearer error="invalid_token", error_description="invalid token", resource_metadata="${METADATA}"`,
    );
  });

  it("refuses a token without part of the bundle, naming the first missing scope", async () => {
    const headers = await tokenFor([SCOPE.devicesWrite, SCOPE.meRead]);
    const res = await enrolRequest(onExt(), headers);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { requiredScope: string }).requiredScope).toBe("olliefms:loads:read:self");
  });

  it("refuses a token without devices:write", async () => {
    const res = await enrolRequest(onExt(), await tokenFor([SCOPE.devicesRead, ...TRUCK_DEVICE_SCOPES]));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { requiredScope: string }).requiredScope).toBe("olliefms:devices:write");
  });

  it("pairs by a code from a token principal, while that principal is active", async () => {
    const headers = {
      ...(await tokenFor([SCOPE.devicesWrite, ...TRUCK_DEVICE_SCOPES])),
      "content-type": "application/json",
    };
    const code = async () => {
      const res = await ext.request("/v1/devices/pairing-codes", {
        method: "POST",
        headers,
        body: JSON.stringify({ truckId: await seedTruck(t.db), name: "Cab tablet" }),
      });
      expect(res.status).toBe(201);
      return (await res.json()) as { code: string; pairing: { createdBy: string } };
    };
    const pair = (made: { code: string }) =>
      ext.request("/v1/devices/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: made.code }),
      });
    const good = await pair(await code());
    expect(good.status).toBe(200);
    const paired = (await good.json()) as { device: { id: string }; secret: string };
    expect((await unlockRequest(ext, paired.device.id, { secret: paired.secret })).status).toBe(200);
    const late = await code();
    await t.db
      .update(principalTable)
      .set({ status: "disabled" })
      .where(eq(principalTable.id, late.pairing.createdBy));
    expect((await pair(late)).status).toBe(401);
  });

  it("unlocks with the secret alone, whatever bearer is sent, and refuses an unknown olldv_", async () => {
    const { device, secret } = await enrol(
      onExt(),
      await tokenFor([SCOPE.devicesWrite, ...TRUCK_DEVICE_SCOPES]),
    );
    for (const authorization of ["Bearer a.b.c", "Bearer olldv_x", "Basic abc"]) {
      expect((await unlockRequest(ext, device.id, { secret }, { authorization })).status).toBe(200);
    }
    expect((await unlockRequest(ext, device.id, { secret: "wrong" })).status).toBe(401);
    const res = await ext.request("/v1/me", { headers: { authorization: "Bearer olldv_unknown" } });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { type: string }).type).toBe("https://olliefms.org/problems/invalid_token");
  });

  it("lists auth.device-credentials in external mode too", async () => {
    const { capabilities } = (await (await ext.request("/v1/system/version")).json()) as {
      capabilities: string[];
    };
    expect(capabilities).toContain("auth.device-credentials");
  });
});
