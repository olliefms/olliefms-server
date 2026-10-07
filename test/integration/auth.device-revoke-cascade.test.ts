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

const PASSWORD = "correct horse battery";
const GUARD_DETAIL = "Credential management requires a full user session";

let t: TestApp;
let userId: string;
let headers: Record<string, string>;

beforeAll(async () => {
  t = await testApp();
  userId = (await createUser(t, { username: "r12.cascade", password: PASSWORD, roles: ["owner", "driver"] }))
    .id;
  headers = (await signInAs(t, "r12.cascade", PASSWORD)).headers;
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

const me = (token: string) => t.app.request("/v1/me", { headers: { authorization: `Bearer ${token}` } });

async function counts() {
  const devices = (
    await t.db.select({ id: deviceSessions.id }).from(deviceSessions).where(eq(deviceSessions.userId, userId))
  ).length;
  const keys = (
    await t.db.select({ id: apikeyTable.id }).from(apikeyTable).where(eq(apikeyTable.referenceId, userId))
  ).length;
  const passkeys = (
    await t.db.select({ id: passkeyTable.id }).from(passkeyTable).where(eq(passkeyTable.userId, userId))
  ).length;
  return { devices, keys, passkeys };
}

describe("device revoke cascades to credentials that device minted", () => {
  it("refuses device minting, and revoke kills a session that request minted", async () => {
    const parent = await enrol("lost phone");
    const kept = await createKey("kept");
    const [keptRow] = await t.db
      .select({ mintedByDeviceSessionId: apikeyTable.mintedByDeviceSessionId })
      .from(apikeyTable)
      .where(eq(apikeyTable.id, kept.id));
    expect(keptRow?.mintedByDeviceSessionId).toBeNull();
    const parentToken = await unlock(parent.deviceSessionId, parent.deviceSecret);
    const deviceHeaders = { authorization: `Bearer ${parentToken}` };
    const before = await counts();

    const attempts: Array<{ method: string; path: string; body?: unknown }> = [
      {
        method: "POST",
        path: "/v1/auth/device-sessions",
        body: { deviceName: "cloned", platform: "ios", pin: "4821" },
      },
      { method: "POST", path: `/v1/users/${userId}/api-keys`, body: { name: "stolen" } },
      { method: "GET", path: "/v1/auth/passkey/generate-register-options" },
      {
        method: "POST",
        path: "/v1/auth/passkey/verify-registration",
        body: { name: "stolen", response: {} },
      },
      { method: "POST", path: "/v1/auth/passkey/update-passkey", body: { name: "renamed" } },
      { method: "POST", path: "/v1/auth/passkey/delete-passkey", body: { id: parent.deviceSessionId } },
      { method: "DELETE", path: `/v1/users/${userId}/credentials/${parent.deviceSessionId}` },
      { method: "DELETE", path: `/v1/users/${userId}/api-keys/${kept.id}` },
    ];
    for (const attempt of attempts) {
      const res = await t.app.request(attempt.path, {
        method: attempt.method,
        headers:
          attempt.body === undefined
            ? deviceHeaders
            : { ...deviceHeaders, "content-type": "application/json" },
        ...(attempt.body === undefined ? {} : { body: JSON.stringify(attempt.body) }),
      });
      expect(res.status, `${attempt.method} ${attempt.path}`).toBe(403);
      expect(await res.json()).toMatchObject({ detail: GUARD_DETAIL });
    }
    expect(await counts()).toEqual(before);

    const minted = await t.app.request(
      "/v1/auth/sign-in/username",
      json({ username: "r12.cascade", password: PASSWORD }, deviceHeaders),
    );
    expect(minted.status).toBe(200);
    const mintedToken = ((await minted.json()) as { token: string }).token;
    expect(mintedToken).not.toBe(parentToken);
    const [stamped] = await t.db
      .select({ deviceSessionId: sessionTable.deviceSessionId })
      .from(sessionTable)
      .where(eq(sessionTable.token, mintedToken));
    expect(stamped?.deviceSessionId).toBe(parent.deviceSessionId);
    expect((await me(mintedToken)).status).toBe(200);
    expect((await me(parentToken)).status).toBe(200);
    expect((await me(kept.key)).status).toBe(200);

    const del = await t.app.request(`/v1/users/${userId}/credentials/${parent.deviceSessionId}`, {
      method: "DELETE",
      headers,
    });
    expect(del.status).toBe(204);
    expect((await me(parentToken)).status).toBe(401);
    expect((await me(mintedToken)).status).toBe(401);
    expect((await me(kept.key)).status).toBe(200);
    expect((await t.app.request("/v1/me", { headers })).status).toBe(200);
    const [parentRow] = await t.db
      .select({ revokedAt: deviceSessions.revokedAt })
      .from(deviceSessions)
      .where(eq(deviceSessions.id, parent.deviceSessionId));
    expect(parentRow?.revokedAt).not.toBeNull();
    const survivors = await t.db
      .select({ id: sessionTable.id })
      .from(sessionTable)
      .where(eq(sessionTable.deviceSessionId, parent.deviceSessionId));
    expect(survivors).toEqual([]);
    const again = await t.app.request(
      "/v1/auth/unlock",
      json({ deviceSessionId: parent.deviceSessionId, deviceSecret: parent.deviceSecret, pin: "4821" }, {}),
    );
    expect(again.status).toBe(401);
  });

  it("a PIN revoke at the threshold removes the device's unlock session and leaves a full-session key", async () => {
    const parent = await enrol("pin phone");
    const kept = await createKey("pin-kept");
    const token = await unlock(parent.deviceSessionId, parent.deviceSecret);
    const deviceHeaders = { authorization: `Bearer ${token}` };
    const before = await counts();
    const child = await t.app.request(
      "/v1/auth/device-sessions",
      json({ deviceName: "pin clone", platform: "ios", pin: "4821" }, deviceHeaders),
    );
    expect(child.status).toBe(403);
    expect(await counts()).toEqual(before);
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
    expect((await me(kept.key)).status).toBe(200);
    const [parentRow] = await t.db
      .select({ revokedAt: deviceSessions.revokedAt })
      .from(deviceSessions)
      .where(eq(deviceSessions.id, parent.deviceSessionId));
    expect(parentRow?.revokedAt).not.toBeNull();
  });

  it("stamps a direct password sign-in from a device, and revoke kills that session", async () => {
    const parent = await enrol("direct phone");
    const parentToken = await unlock(parent.deviceSessionId, parent.deviceSecret);
    const deviceHeaders = { authorization: `Bearer ${parentToken}` };
    const minted = await t.app.request(
      "/v1/auth/sign-in",
      json({ username: "r12.cascade", password: PASSWORD }, deviceHeaders),
    );
    expect(minted.status).toBe(200);
    const mintedToken = ((await minted.json()) as { token: string }).token;
    expect(mintedToken).not.toBe(parentToken);
    const [stamped] = await t.db
      .select({ deviceSessionId: sessionTable.deviceSessionId })
      .from(sessionTable)
      .where(eq(sessionTable.token, mintedToken));
    expect(stamped?.deviceSessionId).toBe(parent.deviceSessionId);
    expect((await me(mintedToken)).status).toBe(200);
    expect((await me(parentToken)).status).toBe(200);

    const del = await t.app.request(`/v1/users/${userId}/credentials/${parent.deviceSessionId}`, {
      method: "DELETE",
      headers,
    });
    expect(del.status).toBe(204);
    expect((await me(parentToken)).status).toBe(401);
    expect((await me(mintedToken)).status).toBe(401);
  });
});
