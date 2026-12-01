import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AppDeps, buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { TRUCK_DEVICE_SCOPES } from "../../src/core/auth/deviceScopes.js";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import { principal as principalTable } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, enrolRequest, unlock, unlockRequest } from "../helpers/devices.js";
import { onWire } from "../helpers/fixtures.js";
import { LocalIssuer } from "./localIssuer.js";

// Device credentials with an external issuer: the enroller is an access token's
// principal, and the device's own bearer is resolved before any JWS.

const RESOURCE = "http://localhost:3000";
const METADATA = `${RESOURCE}/.well-known/oauth-protected-resource`;

let t: TestApp;
let local: LocalIssuer;
let ext: ReturnType<typeof buildApp>;

const untouchable = new Proxy(
  {},
  {
    get(_target, name) {
      throw new Error(`better-auth was consulted: ${String(name)}`);
    },
  },
) as AppDeps["auth"];

beforeAll(async () => {
  t = await testApp();
  local = await LocalIssuer.start(RESOURCE);
  ext = buildApp({
    db: t.db,
    auth: untouchable,
    config: loadConfig({
      DATABASE_URL: t.url,
      AUTH_SECRET: "t".repeat(40),
      PUBLIC_BASE_URL: RESOURCE,
      RP_ID: "localhost",
      RP_ORIGIN: RESOURCE,
      OIDC_ISSUER: local.issuer,
    }),
    version: "test",
    driverProfileIdFor: async () => null,
    eventBus: t.eventBus,
  });
});

afterAll(async () => {
  await local?.stop();
  await t?.stop();
});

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
    const { device, secret } = await enrol(ext, headers);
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
    const res = await enrolRequest(ext, headers);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { requiredScope: string }).requiredScope).toBe("olliefms:trips:read:self");
  });

  it("refuses a token without devices:write", async () => {
    const res = await enrolRequest(ext, await tokenFor([SCOPE.devicesRead, ...TRUCK_DEVICE_SCOPES]));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { requiredScope: string }).requiredScope).toBe("olliefms:devices:write");
  });

  it("unlocks with the secret alone, whatever bearer is sent, and refuses an unknown olldv_", async () => {
    const { device, secret } = await enrol(ext, await tokenFor([SCOPE.devicesWrite, ...TRUCK_DEVICE_SCOPES]));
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
