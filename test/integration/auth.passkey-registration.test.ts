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
let fullHeaders: Record<string, string>;
let scopedHeaders: Record<string, string>;

beforeAll(async () => {
  t = await testApp();
  const user = await createUser(t, {
    username: "r10.owner",
    password: PASSWORD,
    roles: ["owner", "driver"],
  });
  userId = user.id;
  fullHeaders = (await signInAs(t, "r10.owner", PASSWORD)).headers;
  scopedHeaders = (await signInAs(t, "r10.owner", PASSWORD, ["trips:read:self"])).headers;
});
afterAll(async () => {
  await t.stop();
});

const json = (body: unknown, headers: Record<string, string>) => ({
  method: "POST" as const,
  headers: { "content-type": "application/json", origin: "http://localhost:3000", ...headers },
  body: JSON.stringify(body),
});

const sessionTokens = async () =>
  (await t.db.select({ token: sessionTable.token }).from(sessionTable).where(eq(sessionTable.userId, userId)))
    .map((row) => row.token)
    .sort();

const passkeyCount = async () =>
  (await t.db.select({ id: passkeyTable.id }).from(passkeyTable).where(eq(passkeyTable.userId, userId)))
    .length;

async function enrol(headers: Record<string, string>, name: string) {
  const res = await t.app.request(
    "/v1/auth/device-sessions",
    json({ deviceName: name, platform: "ios", pin: "4821" }, headers),
  );
  expect(res.status).toBe(201);
  return (await res.json()) as { deviceSessionId: string; deviceSecret: string };
}

async function unlockToken(deviceSessionId: string, deviceSecret: string) {
  const res = await t.app.request(
    "/v1/auth/unlock",
    json({ deviceSessionId, deviceSecret, pin: "4821" }, {}),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { token: string; scopedDown: boolean };
}

const me = (token: string) => t.app.request("/v1/me", { headers: { authorization: `Bearer ${token}` } });

const getSession = async (token: string) =>
  (await t.app.request("/v1/auth/get-session", { headers: { authorization: `Bearer ${token}` } })).json();

async function registerPasskey(headers: Record<string, string>, name: string) {
  const options = await t.app.request("/v1/auth/passkey/generate-register-options", { headers });
  const challenge = ((await options.json()) as { challenge?: string }).challenge ?? "";
  const passkey = createSoftwarePasskey();
  const verify = await t.app.request("/v1/auth/passkey/verify-registration", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://localhost:3000",
      cookie: passkeyChallengeCookie(options),
      ...headers,
    },
    body: JSON.stringify({ name, createSession: true, response: registrationResponse(passkey, challenge) }),
  });
  return { options, verify, passkey };
}

async function registrationAttempts(headers: Record<string, string>) {
  const options = await t.app.request("/v1/auth/passkey/generate-register-options", { headers });
  const verify = await t.app.request(
    "/v1/auth/passkey/verify-registration",
    json(
      { name: "escalation", createSession: true, response: { id: "not-a-passkey", response: {} } },
      headers,
    ),
  );
  return { options, verify };
}

describe("passkey registration cannot mint a full session", () => {
  it("refuses an api key and leaves no passkey", async () => {
    const created = await t.app.request(
      `/v1/users/${userId}/api-keys`,
      json({ name: "passkey-gate" }, fullHeaders),
    );
    expect(created.status).toBe(201);
    const { key } = (await created.json()) as { key: string };
    const before = await sessionTokens();
    const passkeys = await passkeyCount();
    const { options, verify } = await registrationAttempts({ authorization: `Bearer ${key}` });
    expect(options.status).toBe(403);
    expect(verify.status).toBe(403);
    expect(await verify.json()).toMatchObject({
      type: "https://olliefms.org/problems/forbidden",
      status: 403,
    });
    expect(await sessionTokens()).toEqual(before);
    expect(await passkeyCount()).toBe(passkeys);
  });

  it("refuses a scoped-down session and leaves no passkey or session", async () => {
    const before = await sessionTokens();
    const passkeys = await passkeyCount();
    const { options, verify } = await registrationAttempts(scopedHeaders);
    expect(options.status).toBe(403);
    expect(verify.status).toBe(403);
    expect(await verify.json()).toMatchObject({
      type: "https://olliefms.org/problems/forbidden",
      status: 403,
    });
    expect(await sessionTokens()).toEqual(before);
    expect(await passkeyCount()).toBe(passkeys);
    const who = await (await t.app.request("/v1/me", { headers: scopedHeaders })).json();
    expect(who).toMatchObject({ scopes: ["olliefms:trips:read:self"], scopedDown: true });
  });

  it("refuses a device-unlocked session, scoped or not", async () => {
    const scopedDevice = await enrol(fullHeaders, "scoped phone");
    await t.db
      .update(deviceSessions)
      .set({ scopes: ["trips:read:self"] })
      .where(eq(deviceSessions.id, scopedDevice.deviceSessionId));
    const scopedUnlock = await unlockToken(scopedDevice.deviceSessionId, scopedDevice.deviceSecret);
    expect(scopedUnlock.scopedDown).toBe(true);
    const fullDevice = await enrol(fullHeaders, "full phone");
    const fullUnlock = await unlockToken(fullDevice.deviceSessionId, fullDevice.deviceSecret);
    expect(fullUnlock.scopedDown).toBe(false);

    const before = await sessionTokens();
    const passkeys = await passkeyCount();
    for (const token of [scopedUnlock.token, fullUnlock.token]) {
      const headers = { authorization: `Bearer ${token}` };
      const { options, verify } = await registrationAttempts(headers);
      expect(options.status).toBe(403);
      expect(verify.status).toBe(403);
    }
    expect(await sessionTokens()).toEqual(before);
    expect(await passkeyCount()).toBe(passkeys);
    const who = await (await me(scopedUnlock.token)).json();
    expect(who).toMatchObject({ scopes: ["olliefms:trips:read:self"], scopedDown: true });
  });

  it("a full user session registers a passkey, and createSession is stripped", async () => {
    const before = await sessionTokens();
    const passkeys = await passkeyCount();
    const { options, verify } = await registerPasskey(fullHeaders, "laptop");
    expect(options.status).toBe(200);
    expect(verify.status).toBe(200);
    const body = (await verify.json()) as { session?: unknown; credentialID?: string };
    expect(body.credentialID).toEqual(expect.any(String));
    expect(body.session).toBeUndefined();
    expect(verify.headers.get("set-auth-token")).toBeNull();
    expect(await sessionTokens()).toEqual(before);
    expect(await passkeyCount()).toBe(passkeys + 1);
  });

  it("an unlock cannot mint credentials that outlive revoking the device", async () => {
    const parent = await enrol(fullHeaders, "lost phone");
    const unlocked = await unlockToken(parent.deviceSessionId, parent.deviceSecret);
    const deviceHeaders = { authorization: `Bearer ${unlocked.token}` };
    const deviceIds = async () =>
      (
        await t.db
          .select({ id: deviceSessions.id })
          .from(deviceSessions)
          .where(eq(deviceSessions.userId, userId))
      )
        .map((row) => row.id)
        .sort();
    const keyIds = async () =>
      (await t.db.select({ id: apikeyTable.id }).from(apikeyTable).where(eq(apikeyTable.referenceId, userId)))
        .map((row) => row.id)
        .sort();
    const devicesBefore = await deviceIds();
    const keysBefore = await keyIds();
    const passkeys = await passkeyCount();
    const sessions = await sessionTokens();

    const child = await t.app.request(
      "/v1/auth/device-sessions",
      json({ deviceName: "cloned", platform: "ios", pin: "4821" }, deviceHeaders),
    );
    expect(child.status).toBe(403);
    const key = await t.app.request(`/v1/users/${userId}/api-keys`, json({ name: "cloned" }, deviceHeaders));
    expect(key.status).toBe(403);
    const { options, verify } = await registrationAttempts(deviceHeaders);
    expect(options.status).toBe(403);
    expect(verify.status).toBe(403);
    expect(await deviceIds()).toEqual(devicesBefore);
    expect(await keyIds()).toEqual(keysBefore);
    expect(await passkeyCount()).toBe(passkeys);
    expect(await sessionTokens()).toEqual(sessions);

    const del = await t.app.request(`/v1/users/${userId}/credentials/${parent.deviceSessionId}`, {
      method: "DELETE",
      headers: fullHeaders,
    });
    expect(del.status).toBe(204);
    expect((await me(unlocked.token)).status).toBe(401);
    expect(await getSession(unlocked.token)).toBeNull();
    expect((await t.app.request("/v1/me", { headers: fullHeaders })).status).toBe(200);
  });
});
