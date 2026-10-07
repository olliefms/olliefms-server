import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  passkey as passkeyTable,
  session as sessionTable,
  user as userTable,
} from "../../src/db/schema/index.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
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

beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});

const sessionTokens = async (userId: string) =>
  (await t.db.select({ token: sessionTable.token }).from(sessionTable).where(eq(sessionTable.userId, userId)))
    .map((row) => row.token)
    .sort();

async function register(headers: Record<string, string>, name: string): Promise<SoftwarePasskey> {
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
    body: JSON.stringify({ name, createSession: true, response: registrationResponse(passkey, challenge) }),
  });
  expect(verify.status).toBe(200);
  return passkey;
}

describe("a non-active user cannot sign in with a passkey or manage one", () => {
  it("deletes the session verify-authentication minted and refuses list, update, and delete", async () => {
    const user = await createUser(t, { username: "r11.passkey", password: PASSWORD, roles: ["owner"] });
    const { headers } = await signInAs(t, "r11.passkey", PASSWORD);
    const passkey = await register(headers, "laptop");
    const [row] = await t.db
      .select({ id: passkeyTable.id, name: passkeyTable.name })
      .from(passkeyTable)
      .where(eq(passkeyTable.credentialID, passkey.id));
    if (!row) throw new Error("registered passkey was not stored");

    const enrolled = await t.app.request("/v1/auth/device-sessions", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ deviceName: "phone", platform: "ios", pin: "4821" }),
    });
    expect(enrolled.status).toBe(201);
    const device = (await enrolled.json()) as { deviceSessionId: string; deviceSecret: string };

    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, user.id));
    const before = await sessionTokens(user.id);

    const list = await t.app.request("/v1/auth/passkey/list-user-passkeys", { headers });
    const update = await t.app.request("/v1/auth/passkey/update-passkey", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ id: row.id, name: "renamed" }),
    });
    const del = await t.app.request("/v1/auth/passkey/delete-passkey", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ id: row.id }),
    });
    for (const res of [list, update, del]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        type: "https://olliefms.org/problems/forbidden",
        status: 403,
      });
    }
    const [kept] = await t.db
      .select({ name: passkeyTable.name })
      .from(passkeyTable)
      .where(eq(passkeyTable.id, row.id));
    expect(kept?.name).toBe("laptop");

    const options = await t.app.request("/v1/auth/passkey/generate-authenticate-options");
    expect(options.status).toBe(200);
    const challenge = ((await options.json()) as { challenge: string }).challenge;
    const auth = await t.app.request("/v1/auth/passkey/verify-authentication", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3000",
        cookie: passkeyChallengeCookie(options),
      },
      body: JSON.stringify({ response: authenticationResponse(passkey, challenge) }),
    });
    expect(auth.status).toBe(401);
    expect(await auth.json()).toEqual({ message: "Authentication failed", code: "AUTHENTICATION_FAILED" });
    expect(auth.headers.get("set-auth-token")).toBeNull();
    expect(auth.headers.getSetCookie()).toEqual([]);
    expect(await sessionTokens(user.id)).toEqual(before);

    const signIn = await t.app.request(
      "/v1/auth/sign-in",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "r11.passkey", password: PASSWORD }),
      },
      from("198.51.100.40"),
    );
    expect(signIn.status).toBe(401);
    expect(await sessionTokens(user.id)).toEqual(before);

    const unlock = await t.app.request("/v1/auth/unlock", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deviceSessionId: device.deviceSessionId,
        deviceSecret: device.deviceSecret,
        pin: "4821",
      }),
    });
    expect(unlock.status).toBe(401);
    expect(await sessionTokens(user.id)).toEqual(before);
  });
});
