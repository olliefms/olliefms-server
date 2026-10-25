import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withMintedBy } from "../../src/auth/provenance.js";
import { deviceSessions, session as sessionTable } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";
import {
  authenticationResponse,
  createSoftwarePasskey,
  passkeyChallengeCookie,
  registrationResponse,
  type SoftwarePasskey,
} from "../helpers/webauthn.js";

const PASSWORD = "correct horse battery";

let t: TestApp;
let aliceId: string;
let bobId: string;
let aliceHeaders: Record<string, string>;

beforeAll(async () => {
  t = await testApp();
  aliceId = (await createUser(t, { username: "own.alice", password: PASSWORD, roles: ["owner"] })).id;
  bobId = (await createUser(t, { username: "own.bob", password: PASSWORD, roles: ["driver"] })).id;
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

async function registerPasskey(headers: Record<string, string>, name: string): Promise<SoftwarePasskey> {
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
  return passkey;
}

async function passkeySignIn(passkey: SoftwarePasskey, deviceToken: string) {
  const options = await t.app.request("/v1/auth/passkey/generate-authenticate-options");
  expect(options.status).toBe(200);
  const challenge = ((await options.json()) as { challenge: string }).challenge;
  const res = await t.app.request("/v1/auth/passkey/verify-authentication", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://localhost:3000",
      cookie: passkeyChallengeCookie(options),
      authorization: `Bearer ${deviceToken}`,
    },
    body: JSON.stringify({ response: authenticationResponse(passkey, challenge) }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    user?: { id?: string };
    session?: { token?: string; userId?: string };
  };
  const token = body.session?.token;
  if (!token) throw new Error("passkey sign-in did not return a session token");
  const userId = body.user?.id ?? body.session?.userId;
  if (!userId) throw new Error("passkey sign-in did not return a user id");
  return { token, userId };
}

describe("passkey sign-in stamps only the device owner", () => {
  it("does not stamp user B's passkey sign-in on user A's unlocked device", async () => {
    const bob = await signInAs(t, "own.bob", PASSWORD);
    const aliceKey = await registerPasskey(aliceHeaders, "alice laptop");
    const bobKey = await registerPasskey(bob.headers, "bob laptop");
    const device = await enrol("alice passkey tablet");
    const deviceToken = await unlock(device.deviceSessionId, device.deviceSecret);

    const bobSigned = await passkeySignIn(bobKey, deviceToken);
    const aliceSigned = await passkeySignIn(aliceKey, deviceToken);
    expect(bobSigned.userId).not.toBe(aliceId);
    expect(await deviceOf(bobSigned.token)).toBeNull();
    expect(await deviceOf(aliceSigned.token)).toBe(device.deviceSessionId);

    const del = await t.app.request(`/v1/users/${aliceId}/credentials/${device.deviceSessionId}`, {
      method: "DELETE",
      headers: aliceHeaders,
    });
    expect(del.status).toBe(204);
    expect((await me(bobSigned.token)).status).toBe(200);
    expect((await me(aliceSigned.token)).status).toBe(401);
    expect((await me(deviceToken)).status).toBe(401);
  });
});

describe("email sign-in stamps only the device owner", () => {
  it("does not stamp user B's email sign-in on user A's unlocked device, and stamps A's", async () => {
    const device = await enrol("alice email tablet");
    const deviceToken = await unlock(device.deviceSessionId, device.deviceSecret);
    const bob = await t.app.request(
      "/v1/auth/sign-in/email",
      json(
        { email: "own.bob@local.invalid", password: PASSWORD },
        { authorization: `Bearer ${deviceToken}` },
      ),
    );
    const alice = await t.app.request(
      "/v1/auth/sign-in/email",
      json(
        { email: "own.alice@local.invalid", password: PASSWORD },
        { authorization: `Bearer ${deviceToken}` },
      ),
    );
    expect(bob.status).toBe(200);
    expect(alice.status).toBe(200);
    const bobToken = ((await bob.json()) as { token?: string }).token;
    const aliceToken = ((await alice.json()) as { token?: string }).token;
    if (!bobToken || !aliceToken) throw new Error("email sign-in did not return a token");
    expect(await deviceOf(bobToken)).toBeNull();
    expect(await deviceOf(aliceToken)).toBe(device.deviceSessionId);
  });
});

describe("unlisted session insert does not take the blanket device stamp", () => {
  it("leaves deviceSessionId null when a session is created under the blanket device context", async () => {
    const device = await enrol("alice blanket tablet");
    const ctx = await t.auth.$context;
    // The insert an unlisted sign-in runs: the caller's device is the blanket
    // stamp context, and better-auth creates the session. That must not bind
    // the new session to the device.
    const created = await withMintedBy(device.deviceSessionId, () =>
      ctx.internalAdapter.createSession(bobId),
    );
    if (!created?.token) throw new Error("createSession did not return a token");
    expect(await deviceOf(created.token)).toBeNull();
  });
});
