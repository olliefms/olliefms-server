import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// API keys are gone. What is shaped like one is an unusable bearer, and the
// routes that managed them are paths no route declares. External mode is covered
// in auth-matrix/external.test.ts.

const PASSWORD = "correct horse battery";
const OLD_KEY = `olld_${"a".repeat(64)}`;

let t: TestApp;
let userId: string;
let session: { token: string; headers: Record<string, string> };

beforeAll(async () => {
  t = await testApp();
  userId = (await createUser(t, { username: "olga.owner", password: PASSWORD, roles: ["owner"] })).id;
  session = await accessTokenFor(t, "olga.owner");
});
afterAll(async () => {
  await t.stop();
});

const answer = async (res: Response) => ({
  status: res.status,
  challenge: res.headers.get("www-authenticate"),
  type: ((await res.json()) as { type: string }).type,
});

// An olld_ value is an ordinary invalid token (plan §7.2), as in external mode.
const UNUSABLE = {
  status: 401,
  challenge:
    'Bearer error="invalid_token", error_description="malformed token", ' +
    'resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource"',
  type: "https://olliefms.org/problems/invalid_token",
};
// What a route that needs a caller answers when none is presented.
const NO_CREDENTIAL = {
  status: 401,
  challenge: 'Bearer resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource"',
  type: "https://olliefms.org/problems/unauthenticated",
};

describe("an olld_ bearer in built-in mode", () => {
  it("is answered as an invalid token", async () => {
    const probes: Array<[string, string]> = [
      ["GET", "/v1/me"],
      ["GET", "/v1/events"],
      ["GET", "/v1/events/stream"],
      ["GET", `/v1/users/${userId}/credentials`],
      ["DELETE", `/v1/users/${userId}/credentials/${userId}`],
      ["POST", "/v1/devices"],
      ["GET", "/v1/no-such-route"],
    ];
    for (const [method, path] of probes) {
      for (const authorization of [`Bearer ${OLD_KEY}`, `bearer  ${OLD_KEY}`, "Bearer olld_"]) {
        const res = await t.app.request(path, { method, headers: { authorization } });
        expect(await answer(res), `${method} ${path} ${authorization}`).toEqual(UNUSABLE);
      }
    }
    expect((await t.app.request("/v1/me", { headers: session.headers })).status).toBe(200);
  });

  it("gets the same answer as a bearer that is simply wrong", async () => {
    const wrong = await t.app.request("/v1/me", { headers: { authorization: "Bearer nonsense" } });
    const old = await t.app.request("/v1/me", { headers: { authorization: `Bearer ${OLD_KEY}` } });
    expect(old.status).toBe(wrong.status);
    expect(old.headers.get("www-authenticate")).toBe(wrong.headers.get("www-authenticate"));
    expect(await old.json()).toEqual(await wrong.json());
  });

  it("leaves public routes reachable", async () => {
    const res = await t.app.request("/v1/system/version", {
      headers: { authorization: `Bearer ${OLD_KEY}` },
    });
    expect(res.status).toBe(200);
  });
});

describe("the removed API-key routes", () => {
  it.each([
    ["GET", "api-keys"],
    ["POST", "api-keys"],
    ["DELETE", "api-keys/00000000-0000-4000-8000-000000000001"],
  ])("%s /v1/users/{id}/%s is 404 once signed in, and 401 before that", async (method, tail) => {
    const path = `/v1/users/${userId}/${tail}`;
    const res = await t.app.request(path, { method, headers: session.headers });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ type: "https://olliefms.org/problems/not-found" });
    expect(await answer(await t.app.request(path, { method }))).toEqual(NO_CREDENTIAL);
  });
});
