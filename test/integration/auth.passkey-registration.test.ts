import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  device as deviceTable,
  passkey as passkeyTable,
  session as sessionTable,
} from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, enrolRequest, unlock } from "../helpers/devices.js";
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

const me = (token: string) => t.app.request("/v1/me", { headers: { authorization: `Bearer ${token}` } });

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
  it("refuses a session narrowed to users:write and leaves no passkey", async () => {
    const writer = (await signInAs(t, "r10.owner", PASSWORD, ["users:write"])).headers;
    const before = await sessionTokens();
    const passkeys = await passkeyCount();
    const { options, verify } = await registrationAttempts(writer);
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

  it("refuses a truck device's bearer, which mints nothing", async () => {
    const { device, secret } = await enrol(t.app, fullHeaders);
    const { token, headers } = await unlock(t.app, device.id, secret);
    const devices = async () => (await t.db.select({ id: deviceTable.id }).from(deviceTable)).length;
    const devicesBefore = await devices();
    const passkeys = await passkeyCount();
    const sessions = await sessionTokens();
    const { options, verify } = await registrationAttempts(headers);
    expect(options.status).toBe(403);
    expect(verify.status).toBe(403);
    expect((await enrolRequest(t.app, headers)).status).toBe(403);
    expect(await devices()).toBe(devicesBefore);
    expect(await passkeyCount()).toBe(passkeys);
    expect(await sessionTokens()).toEqual(sessions);
    const revoked = await t.app.request(`/v1/devices/${device.id}/revoke`, {
      method: "POST",
      headers: fullHeaders,
    });
    expect(revoked.status).toBe(200);
    expect((await me(token)).status).toBe(401);
    expect((await t.app.request("/v1/me", { headers: fullHeaders })).status).toBe(200);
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
});
