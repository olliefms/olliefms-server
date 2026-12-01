import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { oauthKit } from "../helpers/oauth.js";

const PASSWORD = "correct horse battery";
// Three base64url parts: shaped like a JWS, whatever it says.
const JWS = "eyJhbGciOiJSUzI1NiIsImtpZCI6ImsifQ.eyJzdWIiOiJ4In0.c2lnbmF0dXJl";

let t: TestApp;
let session: string;

beforeAll(async () => {
  t = await testApp();
  const { id } = await createUser(t, { username: "olga.owner", password: PASSWORD, roles: ["owner"] });
  session = await oauthKit(t).issueSession(id);
});
afterAll(async () => {
  await t.stop();
});

describe("a JWS bearer in built-in mode that the built-in issuer did not sign", () => {
  it("is 401 invalid_token, a session cookie alongside or not", async () => {
    const probes: Array<[string, string]> = [
      ["GET", "/v1/me"],
      ["GET", "/v1/events"],
      ["GET", "/v1/no-such-route"],
    ];
    for (const [method, path] of probes) {
      for (const authorization of [`Bearer ${JWS}`, `bearer ${JWS}`]) {
        const res = await t.app.request(path, {
          method,
          headers: { authorization, cookie: `better-auth.session_token=${session}` },
        });
        expect(res.status, `${method} ${path}`).toBe(401);
        expect(res.headers.get("www-authenticate")).toBe(
          'Bearer error="invalid_token", error_description="wrong issuer", ' +
            'resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource"',
        );
        expect(await res.json()).toMatchObject({ type: "https://olliefms.org/problems/invalid_token" });
      }
    }
  });

  it("leaves public routes reachable", async () => {
    const res = await t.app.request("/v1/system/version", { headers: { authorization: `Bearer ${JWS}` } });
    expect(res.status).toBe(200);
  });
});

describe("a session token as a bearer", () => {
  it("is no JWS, and is refused as a malformed token", async () => {
    expect(session.split(".").length).toBeLessThan(3);
    const res = await t.app.request("/v1/me", { headers: { authorization: `Bearer ${session}` } });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain('error_description="malformed token"');
  });
});
