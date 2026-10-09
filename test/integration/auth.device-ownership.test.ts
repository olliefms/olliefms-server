import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deviceSessions, session as sessionTable } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

const PASSWORD = "correct horse battery";

let t: TestApp;
let aliceId: string;
let aliceHeaders: Record<string, string>;

beforeAll(async () => {
  t = await testApp();
  aliceId = (await createUser(t, { username: "own.alice", password: PASSWORD, roles: ["owner"] })).id;
  await createUser(t, { username: "own.bob", password: PASSWORD, roles: ["driver"] });
  aliceHeaders = (await signInAs(t, "own.alice", PASSWORD)).headers;
});

afterAll(async () => {
  await t.stop();
});

const json = (body: unknown, headers: Record<string, string> = {}) => ({
  method: "POST" as const,
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

async function enrol(name: string) {
  const res = await t.app.request(
    "/v1/auth/device-sessions",
    json({ deviceName: name, platform: "ios", pin: "4821" }, aliceHeaders),
  );
  expect(res.status).toBe(201);
  return (await res.json()) as { deviceSessionId: string; deviceSecret: string };
}

async function unlock(deviceSessionId: string, deviceSecret: string) {
  const res = await t.app.request("/v1/auth/unlock", json({ deviceSessionId, deviceSecret, pin: "4821" }));
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

async function deviceOf(token: string) {
  const [row] = await t.db
    .select({ deviceSessionId: sessionTable.deviceSessionId })
    .from(sessionTable)
    .where(eq(sessionTable.token, token));
  return row?.deviceSessionId ?? null;
}

const me = (token: string) => t.app.request("/v1/me", { headers: { authorization: `Bearer ${token}` } });

async function signInOnDevice(path: string, username: string, deviceToken: string) {
  const res = await t.app.request(
    path,
    json({ username, password: PASSWORD }, { authorization: `Bearer ${deviceToken}` }),
  );
  expect(res.status, path).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

describe("password sign-in stamps only the device owner", () => {
  it("stamps the owner's sign-in, and user B's session survives A's device revoke", async () => {
    const device = await enrol("alice tablet");
    const deviceToken = await unlock(device.deviceSessionId, device.deviceSecret);
    const bobDirect = await signInOnDevice("/v1/auth/sign-in", "own.bob", deviceToken);
    const bobForwarded = await signInOnDevice("/v1/auth/sign-in/username", "own.bob", deviceToken);
    const aliceStamped = await signInOnDevice("/v1/auth/sign-in", "own.alice", deviceToken);
    const aliceForwarded = await signInOnDevice("/v1/auth/sign-in/username", "own.alice", deviceToken);

    expect(await deviceOf(bobDirect)).toBeNull();
    expect(await deviceOf(bobForwarded)).toBeNull();
    expect(await deviceOf(aliceStamped)).toBe(device.deviceSessionId);
    expect(await deviceOf(aliceForwarded)).toBe(device.deviceSessionId);

    const del = await t.app.request(`/v1/users/${aliceId}/credentials/${device.deviceSessionId}`, {
      method: "DELETE",
      headers: aliceHeaders,
    });
    expect(del.status).toBe(204);
    expect((await me(bobDirect)).status).toBe(200);
    expect((await me(bobForwarded)).status).toBe(200);
    expect((await me(deviceToken)).status).toBe(401);
    expect((await me(aliceStamped)).status).toBe(401);
    expect((await me(aliceForwarded)).status).toBe(401);
    const [row] = await t.db
      .select({ revokedAt: deviceSessions.revokedAt })
      .from(deviceSessions)
      .where(eq(deviceSessions.id, device.deviceSessionId));
    expect(row?.revokedAt).not.toBeNull();
  });

  it("user B's session survives the bad-PIN auto-revoke of A's device", async () => {
    const device = await enrol("alice pin tablet");
    const deviceToken = await unlock(device.deviceSessionId, device.deviceSecret);
    const bob = await signInOnDevice("/v1/auth/sign-in", "own.bob", deviceToken);
    const aliceStamped = await signInOnDevice("/v1/auth/sign-in", "own.alice", deviceToken);
    expect(await deviceOf(bob)).toBeNull();
    expect(await deviceOf(aliceStamped)).toBe(device.deviceSessionId);

    await t.db
      .update(deviceSessions)
      .set({ pinFailures: 19 })
      .where(eq(deviceSessions.id, device.deviceSessionId));
    const bad = await t.app.request(
      "/v1/auth/unlock",
      json({ deviceSessionId: device.deviceSessionId, deviceSecret: device.deviceSecret, pin: "0000" }),
    );
    expect(bad.status).toBe(401);
    const [row] = await t.db
      .select({ revokedAt: deviceSessions.revokedAt })
      .from(deviceSessions)
      .where(eq(deviceSessions.id, device.deviceSessionId));
    expect(row?.revokedAt).not.toBeNull();
    expect((await me(bob)).status).toBe(200);
    expect((await me(deviceToken)).status).toBe(401);
    expect((await me(aliceStamped)).status).toBe(401);
  });
});
