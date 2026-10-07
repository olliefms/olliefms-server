import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { passkey as passkeyTable, session as sessionTable } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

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
  scopedHeaders = (await signInAs(t, "r10.owner", PASSWORD, ["driver"])).headers;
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
    expect(who).toMatchObject({ roles: ["driver"], scopedDown: true });
  });

  it("refuses a device-unlocked session, scoped or not", async () => {
    const scopedDevice = await enrol(scopedHeaders, "scoped phone");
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
    expect(who).toMatchObject({ roles: ["driver"], scopedDown: true });
  });

  it("a full user session may start registration, and createSession is stripped", async () => {
    const before = await sessionTokens();
    const options = await t.app.request("/v1/auth/passkey/generate-register-options", {
      headers: fullHeaders,
    });
    expect(options.status).toBe(200);
    const verify = await t.app.request(
      "/v1/auth/passkey/verify-registration",
      json(
        { name: "laptop", createSession: true, response: { id: "not-a-passkey", response: {} } },
        fullHeaders,
      ),
    );
    expect(verify.status).not.toBe(403);
    expect(await sessionTokens()).toEqual(before);
    expect(await passkeyCount()).toBe(0);
  });

  it("revoking a device deletes every session derived from it, including a full-role one", async () => {
    const { deviceSessionId, deviceSecret } = await enrol(scopedHeaders, "revoked phone");
    const unlocked = await unlockToken(deviceSessionId, deviceSecret);
    const now = new Date();
    const minted = randomBytes(24).toString("base64url");
    await t.db.insert(sessionTable).values({
      userId,
      token: minted,
      expiresAt: new Date(now.getTime() + 86_400_000),
      createdAt: now,
      updatedAt: now,
      roles: null,
      deviceSessionId,
    });
    expect((await me(minted)).status).toBe(200);
    expect(await getSession(minted)).not.toBeNull();

    const del = await t.app.request(`/v1/users/${userId}/credentials/${deviceSessionId}`, {
      method: "DELETE",
      headers: fullHeaders,
    });
    expect(del.status).toBe(204);
    expect((await me(unlocked.token)).status).toBe(401);
    expect((await me(minted)).status).toBe(401);
    expect(await getSession(unlocked.token)).toBeNull();
    expect(await getSession(minted)).toBeNull();
    const left = await t.db
      .select({ id: sessionTable.id })
      .from(sessionTable)
      .where(eq(sessionTable.deviceSessionId, deviceSessionId));
    expect(left).toEqual([]);
    expect((await t.app.request("/v1/me", { headers: fullHeaders })).status).toBe(200);
  });
});
