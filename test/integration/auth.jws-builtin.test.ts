import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

const PASSWORD = "correct horse battery";
// Three base64url parts: shaped like a JWS, whatever it says.
const JWS = "eyJhbGciOiJSUzI1NiIsImtpZCI6ImsifQ.eyJzdWIiOiJ4In0.c2lnbmF0dXJl";

let t: TestApp;
let session: { token: string; headers: Record<string, string> };

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "olga.owner", password: PASSWORD, roles: ["owner"] });
  session = await signInAs(t, "olga.owner", PASSWORD);
});
afterAll(async () => {
  await t.stop();
});

describe("a JWS bearer in built-in mode that the built-in issuer did not sign", () => {
  it("is 401 invalid_token and never reaches better-auth", async () => {
    const getSession = vi.spyOn(t.auth.api, "getSession");
    const handler = vi.spyOn(t.auth, "handler");
    try {
      const probes: Array<[string, string]> = [
        ["GET", "/v1/me"],
        ["GET", "/v1/events"],
        ["GET", "/v1/auth/get-session"],
        ["GET", "/v1/auth/passkey/list-user-passkeys"],
        ["POST", "/v1/auth/sign-out"],
        ["GET", "/v1/no-such-route"],
      ];
      for (const [method, path] of probes) {
        for (const authorization of [`Bearer ${JWS}`, `bearer ${JWS}`]) {
          // A valid session cookie alongside does not rescue it.
          const res = await t.app.request(path, {
            method,
            headers: { authorization, cookie: `better-auth.session_token=${session.token}` },
          });
          expect(res.status, `${method} ${path}`).toBe(401);
          expect(res.headers.get("www-authenticate")).toBe(
            'Bearer error="invalid_token", error_description="wrong issuer", ' +
              'resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource"',
          );
          expect(await res.json()).toMatchObject({ type: "https://olliefms.org/problems/invalid_token" });
        }
      }
      expect(getSession).not.toHaveBeenCalled();
      expect(handler).not.toHaveBeenCalled();
    } finally {
      getSession.mockRestore();
      handler.mockRestore();
    }
  });

  it("leaves public routes reachable", async () => {
    const res = await t.app.request("/v1/system/version", { headers: { authorization: `Bearer ${JWS}` } });
    expect(res.status).toBe(200);
  });

  it("is not how a better-auth session token looks", async () => {
    expect(session.token.split(".").length).toBeLessThan(3);
    expect((await t.app.request("/v1/me", { headers: session.headers })).status).toBe(200);
  });
});
