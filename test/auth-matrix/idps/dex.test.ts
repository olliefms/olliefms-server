// Dex as the negative case (AUTH_MATRIX_IDPS=dex): it cannot issue the API's
// scopes, so it is unsupported, and its tokens are refused cleanly with 401
// invalid_token under every audience setting. Plan §4.3: front it with a
// scope-issuing IdP, or use the built-in IdP. Pointing OIDC_SCOPE_CLAIM at
// groups is not a way round it: that would read roles, which the server never does.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestApp, testApp } from "../../helpers/app.js";
import { EXTERNAL_RESOURCE, externalApp, provision } from "../../helpers/external.js";
import { claimsOf } from "../suite.js";
import { API, WEB } from "./dex/config.js";
import { type Dex, startDex } from "./dex/fixture.js";
import { matrixEnabled } from "./harness.js";

const OPENID = ["openid", "email", "profile"];

describe.skipIf(!matrixEnabled("dex"))("dex issuer (refused)", () => {
  let t: TestApp;
  let dex: Dex;

  beforeAll(async () => {
    t = await testApp();
    dex = await startDex();
  }, 180_000);

  afterAll(async () => {
    await dex?.stop();
    await t?.stop();
  });

  async function accessToken(scopes: string[]) {
    const { status, body } = await dex.token(scopes);
    expect(status, JSON.stringify(body)).toBe(200);
    return body.access_token as string;
  }

  async function expectRefused(token: string, env: Record<string, string>, description?: string) {
    // Registered, so a refusal is the token's and not provisioning's.
    const sub = claimsOf(token).sub as string;
    await provision(t, dex.issuer, sub).catch(() => undefined);
    const res = await externalApp(t, dex.issuer, env).request("/v1/me", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(401);
    const header = res.headers.get("www-authenticate") ?? "";
    expect(header).toMatch(/^Bearer error="invalid_token"/);
    if (description) expect(header).toContain(`error_description="${description}"`);
    const body = await res.json();
    expect(body).toMatchObject({ type: "https://olliefms.org/problems/invalid_token" });
    expect(body).not.toHaveProperty("scopes");
  }

  it("refuses to issue an API scope at all", async () => {
    const { status, body } = await dex.token([...OPENID, "olliefms:trips:read"]);
    expect(status).toBeGreaterThanOrEqual(400);
    expect(body).not.toHaveProperty("access_token");
  });

  it("issues a token with no scope claim, whose aud is the client", async () => {
    const claims = claimsOf(await accessToken(OPENID));
    expect(claims).not.toHaveProperty("scope");
    expect(claims).not.toHaveProperty("scp");
    expect(claims.aud).toBe(WEB.id);
  });

  it("is refused under the default audience (the API's resource)", async () => {
    const token = await accessToken(OPENID);
    expect(claimsOf(token).aud).not.toContain(EXTERNAL_RESOURCE);
    await expectRefused(token, {});
  });

  it("is refused with OIDC_AUDIENCE set to the client id", async () => {
    await expectRefused(await accessToken(OPENID), { OIDC_AUDIENCE: WEB.id, OIDC_CLIENT_IDS: WEB.id });
  });

  it("is refused for want of a scope claim when issued to the API as a peer", async () => {
    const token = await accessToken([...OPENID, `audience:server:client_id:${API.id}`]);
    expect([claimsOf(token).aud].flat()).toContain(API.id);
    await expectRefused(token, { OIDC_AUDIENCE: API.id, OIDC_CLIENT_IDS: WEB.id }, "no scope claim");
  });
});
