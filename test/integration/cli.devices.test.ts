import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  adminAudit,
  deviceCredential,
  device as deviceTable,
  principal as principalTable,
} from "../../src/db/schema/index.js";
import { uuidv7 } from "../../src/ids.js";
import { LocalIssuer } from "../auth-matrix/localIssuer.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { auditDuring, cli, SECRETS } from "../helpers/cli.js";
import { enrol, seedTruck, sha256Hex, unlock, unlockRequest } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

const RESOURCE = "http://localhost:3000";

let t: TestApp;
let local: LocalIssuer;
let ownerH: Record<string, string>;

beforeAll(async () => {
  t = await testApp();
  local = await LocalIssuer.start(RESOURCE);
  await createUser(t, { username: "ops", password: SECRETS.first, roles: ["owner"] });
  ownerH = (await accessTokenFor(t, "ops")).headers;
});
afterAll(async () => {
  await local?.stop();
  await t?.stop();
});

describe("olliefms device list", () => {
  it("lists devices with their truck and status, filtered by truck, never a secret or hash", async () => {
    const truck = await seedTruck(t.db);
    const a = await enrol(t, ownerH, { truckId: truck, name: "alpha" });
    const b = await enrol(t, ownerH, { truckId: truck, name: "bravo" });
    const other = await enrol(t, ownerH, { truckId: await seedTruck(t.db), name: "other" });
    await t.app.request(`/v1/devices/${b.device.id}/revoke`, { method: "POST", headers: ownerH });
    const run = await cli(t, ["device", "list", "--truck", truck, "--json"]);
    expect(run.code).toBe(0);
    const listed = run.json().devices as Array<Record<string, unknown>>;
    expect(listed.map((d) => [d.id, d.truckId, d.name, d.status])).toEqual([
      [a.device.id, truck, "alpha", "active"],
      [b.device.id, truck, "bravo", "revoked"],
    ]);
    const text = (await cli(t, ["device", "list"])).stdout;
    expect(text).toContain(other.device.id);
    for (const output of [run.stdout, text]) {
      for (const secret of [a.secret, b.secret, sha256Hex(a.secret)]) expect(output).not.toContain(secret);
    }
  });

  it("refuses a --truck that is not an id", async () => {
    expect((await cli(t, ["device", "list", "--truck", "truck-7"])).code).toBe(2);
  });

  it("works with an external issuer, and writes no audit row", async () => {
    const { rows, result } = await auditDuring(t, () =>
      cli(t, ["device", "list", "--json"], { env: { OIDC_ISSUER: local.issuer } }),
    );
    expect(result.code).toBe(0);
    expect(rows).toEqual([]);
  });
});

describe("olliefms device revoke", () => {
  it("revokes, deletes credentials and disables the principal, audited, with no event", async () => {
    const { device, secret } = await enrol(t, ownerH);
    const { headers } = await unlock(t.app, device.id, secret);
    const { result, rows } = await auditDuring(t, () => cli(t, ["device", "revoke", device.id, "--json"]));
    expect(result.code).toBe(0);
    expect(result.json().device).toMatchObject({ id: device.id, status: "revoked" });
    expect(rows.map((r) => [r.command, r.target, r.result, r.osUser !== "(api)"])).toEqual([
      ["device revoke", device.id, "ok", true],
    ]);
    expect(rows[0]?.detail).toMatchObject({
      deviceId: device.id,
      truckId: device.truckId,
      credentialsDeleted: 1,
    });
    expect((await t.app.request("/v1/me", { headers })).status).toBe(401);
    expect((await unlockRequest(t.app, device.id, { secret })).status).toBe(401);
    expect(
      await t.db.select().from(deviceCredential).where(eq(deviceCredential.deviceId, device.id)),
    ).toEqual([]);
    const [principal] = await t.db.select().from(principalTable).where(eq(principalTable.id, device.id));
    expect(principal?.status).toBe("disabled");
  });

  it("is idempotent and keeps the first revocation time", async () => {
    const { device } = await enrol(t, ownerH);
    expect((await cli(t, ["device", "revoke", device.id])).code).toBe(0);
    const [first] = await t.db.select().from(deviceTable).where(eq(deviceTable.id, device.id));
    expect((await cli(t, ["device", "revoke", device.id])).code).toBe(0);
    const [second] = await t.db.select().from(deviceTable).where(eq(deviceTable.id, device.id));
    expect(second?.revokedAt).toEqual(first?.revokedAt);
  });

  it("works with an external issuer", async () => {
    const { device } = await enrol(t, ownerH);
    const run = await cli(t, ["device", "revoke", device.id], { env: { OIDC_ISSUER: local.issuer } });
    expect(run.code).toBe(0);
  });

  it("answers exit 3 for an unknown device, recording the refusal", async () => {
    const missing = uuidv7();
    const { result, rows } = await auditDuring(t, () => cli(t, ["device", "revoke", missing]));
    expect(result.code).toBe(3);
    expect(rows.map((r) => [r.command, r.target, r.result])).toEqual([["device revoke", missing, "refused"]]);
    expect((await cli(t, ["device", "revoke", "not-an-id"])).code).toBe(2);
  });

  it("has no enrol, rotate or PIN command", async () => {
    for (const argv of [
      ["device", "enrol"],
      ["device", "rotate-secret"],
      ["device", "pin"],
    ]) {
      expect((await cli(t, argv)).code).toBe(2);
    }
    expect((await t.db.select().from(adminAudit).where(eq(adminAudit.command, "device enrol"))).length).toBe(
      (await t.db.select().from(deviceTable)).length,
    );
  });
});
