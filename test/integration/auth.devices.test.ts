import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

let t: TestApp;
let userId: string;
let headers: Record<string, string>;
beforeAll(async () => {
  t = await testApp();
  const u = await createUser(t, {
    username: "sam.driver",
    password: "correct horse battery",
    roles: ["driver"],
  });
  userId = u.id;
  headers = (await signInAs(t, "sam.driver", "correct horse battery", ["driver"])).headers;
});
afterAll(async () => {
  await t.stop();
});

const json = (body: unknown, h: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...h },
  body: JSON.stringify(body),
});

describe("device sessions", () => {
  let deviceSessionId: string;
  let deviceSecret: string;

  it("enrols a device session with a PIN", async () => {
    const res = await t.app.request(
      "/v1/auth/device-sessions",
      json({ deviceName: "Sam's phone", platform: "android", pin: "4821" }, headers),
    );
    expect(res.status).toBe(201);
    ({ deviceSessionId, deviceSecret } = await res.json());
    expect(deviceSecret).toHaveLength(64);
  });

  it("unlocks with the PIN and keeps the narrowed roles", async () => {
    const res = await t.app.request("/v1/auth/unlock", json({ deviceSessionId, deviceSecret, pin: "4821" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    const me = await (
      await t.app.request("/v1/me", { headers: { authorization: `Bearer ${body.token}` } })
    ).json();
    expect(me).toMatchObject({ roles: ["driver"], scopedDown: true });
  });

  it("locks after five wrong PINs", async () => {
    for (let i = 0; i < 5; i++) {
      expect(
        (await t.app.request("/v1/auth/unlock", json({ deviceSessionId, deviceSecret, pin: "0000" }))).status,
      ).toBe(401);
    }
    const res = await t.app.request("/v1/auth/unlock", json({ deviceSessionId, deviceSecret, pin: "4821" }));
    expect(res.status).toBe(423);
  });

  it("lists and revokes credentials", async () => {
    const list = await (await t.app.request(`/v1/users/${userId}/credentials`, { headers })).json();
    expect(list.items).toEqual([
      expect.objectContaining({ id: deviceSessionId, kind: "device_session", name: "Sam's phone" }),
    ]);
    expect(
      (
        await t.app.request(`/v1/users/${userId}/credentials/${deviceSessionId}`, {
          method: "DELETE",
          headers,
        })
      ).status,
    ).toBe(204);
    const res = await t.app.request("/v1/auth/unlock", json({ deviceSessionId, deviceSecret, pin: "4821" }));
    expect(res.status).toBe(401);
  });

  it("refuses enrolment without a PIN or passkey", async () => {
    const res = await t.app.request(
      "/v1/auth/device-sessions",
      json({ deviceName: "x", platform: "ios" }, headers),
    );
    expect(res.status).toBe(400);
  });
});
