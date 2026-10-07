import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  apikey as apikeyTable,
  deviceSessions,
  passkey as passkeyTable,
  session as sessionTable,
} from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";
import { createSoftwarePasskey, passkeyChallengeCookie, registrationResponse } from "../helpers/webauthn.js";

const PASSWORD = "correct horse battery";

let t: TestApp;
let userId: string;
let headers: Record<string, string>;

beforeAll(async () => {
  t = await testApp();
  userId = (await createUser(t, { username: "r11.cascade", password: PASSWORD, roles: ["owner", "driver"] }))
    .id;
  headers = (await signInAs(t, "r11.cascade", PASSWORD)).headers;
});
afterAll(async () => {
  await t.stop();
});

const json = (body: unknown, extra: Record<string, string> = headers) => ({
  method: "POST" as const,
  headers: { "content-type": "application/json", ...extra },
  body: JSON.stringify(body),
});

async function enrol(name: string) {
  const res = await t.app.request(
    "/v1/auth/device-sessions",
    json({ deviceName: name, platform: "ios", pin: "4821" }),
  );
  expect(res.status).toBe(201);
  return (await res.json()) as { deviceSessionId: string; deviceSecret: string };
}

async function unlock(deviceSessionId: string, deviceSecret: string) {
  const res = await t.app.request(
    "/v1/auth/unlock",
    json({ deviceSessionId, deviceSecret, pin: "4821" }, {}),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

async function createKey(name: string) {
  const res = await t.app.request(`/v1/users/${userId}/api-keys`, json({ name }));
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; key: string };
}

async function registerPasskey(name: string) {
  const options = await t.app.request("/v1/auth/passkey/generate-register-options", { headers });
  expect(options.status).toBe(200);
  const challenge = ((await options.json()) as { challenge: string }).challenge;
  const passkey = createSoftwarePasskey();
  const verify = await t.app.request("/v1/auth/passkey/verify-registration", {
    method: "POST",
    headers: {
      ...headers,
      "content-type": "application/json",
      origin: "http://localhost:3000",
      cookie: passkeyChallengeCookie(options),
    },
    body: JSON.stringify({ name, response: registrationResponse(passkey, challenge) }),
  });
  expect(verify.status).toBe(200);
  const [row] = await t.db
    .select({ id: passkeyTable.id })
    .from(passkeyTable)
    .where(eq(passkeyTable.credentialID, passkey.id));
  if (!row) throw new Error("registered passkey was not stored");
  return row.id;
}

const me = (token: string) => t.app.request("/v1/me", { headers: { authorization: `Bearer ${token}` } });

async function stampDevice(id: string, mintedBy: string) {
  await t.db
    .update(deviceSessions)
    .set({ mintedByDeviceSessionId: mintedBy })
    .where(eq(deviceSessions.id, id));
}

describe("device revoke cascades to credentials that device minted", () => {
  it("removes stamped devices, keys, and passkeys through the revoke route, and leaves the rest", async () => {
    const parent = await enrol("lost phone");
    const child = await enrol("cloned phone");
    const grandchild = await enrol("cloned tablet");
    const sibling = await enrol("other phone");
    await stampDevice(child.deviceSessionId, parent.deviceSessionId);
    await stampDevice(grandchild.deviceSessionId, child.deviceSessionId);

    const stolen = await createKey("stolen");
    const kept = await createKey("kept");
    await t.db
      .update(apikeyTable)
      .set({ mintedByDeviceSessionId: parent.deviceSessionId })
      .where(eq(apikeyTable.id, stolen.id));
    const passkeyId = await registerPasskey("stolen laptop");
    await t.db
      .update(passkeyTable)
      .set({ mintedByDeviceSessionId: parent.deviceSessionId })
      .where(eq(passkeyTable.id, passkeyId));

    const parentToken = await unlock(parent.deviceSessionId, parent.deviceSecret);
    const childToken = await unlock(child.deviceSessionId, child.deviceSecret);
    const grandchildToken = await unlock(grandchild.deviceSessionId, grandchild.deviceSecret);
    const siblingToken = await unlock(sibling.deviceSessionId, sibling.deviceSecret);
    expect((await me(parentToken)).status).toBe(200);
    expect((await me(stolen.key)).status).toBe(200);

    const del = await t.app.request(`/v1/users/${userId}/credentials/${parent.deviceSessionId}`, {
      method: "DELETE",
      headers,
    });
    expect(del.status).toBe(204);

    expect((await me(parentToken)).status).toBe(401);
    expect((await me(childToken)).status).toBe(401);
    expect((await me(grandchildToken)).status).toBe(401);
    expect((await me(stolen.key)).status).toBe(401);
    expect((await me(siblingToken)).status).toBe(200);
    expect((await me(kept.key)).status).toBe(200);
    expect((await t.app.request("/v1/me", { headers })).status).toBe(200);

    const revoked = async (id: string) =>
      (
        await t.db
          .select({ revokedAt: deviceSessions.revokedAt })
          .from(deviceSessions)
          .where(eq(deviceSessions.id, id))
      )[0]?.revokedAt;
    expect(await revoked(parent.deviceSessionId)).not.toBeNull();
    expect(await revoked(child.deviceSessionId)).not.toBeNull();
    expect(await revoked(grandchild.deviceSessionId)).not.toBeNull();
    expect(await revoked(sibling.deviceSessionId)).toBeNull();

    const childSessions = await t.db
      .select({ id: sessionTable.id })
      .from(sessionTable)
      .where(eq(sessionTable.deviceSessionId, child.deviceSessionId));
    expect(childSessions).toEqual([]);
    const passkeys = await t.db
      .select({ id: passkeyTable.id })
      .from(passkeyTable)
      .where(eq(passkeyTable.id, passkeyId));
    expect(passkeys).toEqual([]);
    const stolenKeys = await t.db
      .select({ id: apikeyTable.id })
      .from(apikeyTable)
      .where(eq(apikeyTable.id, stolen.id));
    expect(stolenKeys).toEqual([]);

    const again = await t.app.request(
      "/v1/auth/unlock",
      json({ deviceSessionId: child.deviceSessionId, deviceSecret: child.deviceSecret, pin: "4821" }, {}),
    );
    expect(again.status).toBe(401);
  });

  it("a PIN revoke at the threshold cascades to a device and key that device minted", async () => {
    const parent = await enrol("pin phone");
    const child = await enrol("pin clone");
    await stampDevice(child.deviceSessionId, parent.deviceSessionId);
    const stolen = await createKey("pin-key");
    await t.db
      .update(apikeyTable)
      .set({ mintedByDeviceSessionId: parent.deviceSessionId })
      .where(eq(apikeyTable.id, stolen.id));
    const token = await unlock(parent.deviceSessionId, parent.deviceSecret);
    await t.db
      .update(deviceSessions)
      .set({ pinFailures: 20 })
      .where(eq(deviceSessions.id, parent.deviceSessionId));

    const attempt = await t.app.request(
      "/v1/auth/unlock",
      json({ deviceSessionId: parent.deviceSessionId, deviceSecret: parent.deviceSecret, pin: "4821" }, {}),
    );
    expect(attempt.status).toBe(401);
    expect((await me(token)).status).toBe(401);
    expect((await me(stolen.key)).status).toBe(401);
    const [childRow] = await t.db
      .select({ revokedAt: deviceSessions.revokedAt })
      .from(deviceSessions)
      .where(eq(deviceSessions.id, child.deviceSessionId));
    expect(childRow?.revokedAt).not.toBeNull();
    const [parentRow] = await t.db
      .select({ revokedAt: deviceSessions.revokedAt })
      .from(deviceSessions)
      .where(eq(deviceSessions.id, parent.deviceSessionId));
    expect(parentRow?.revokedAt).not.toBeNull();
  });
});
