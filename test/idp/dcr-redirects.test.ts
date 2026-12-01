import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RateLimiter } from "../../src/core/http/limiter.js";
import { oauthConsent } from "../../src/db/schema/idp.js";
import { registerClient } from "../../src/idp/clients.js";
import { checkSigningKey } from "../../src/idp/keys.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { SECRETS } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { oauthKit } from "../helpers/oauth.js";

// Where a dynamic client's codes and errors may go (review fixes D1, D2): one
// host per client, and no redirect to an anonymously registered address
// before the signed-in user has consented to that client.

const ORIGIN = "http://localhost:3000";
const RESOURCE = ORIGIN;
const HOST_ONE = "https://one.example.com/cb";
const HOST_TWO = "https://two.example.com/cb";
const BYE = "https://one.example.com/bye";

let t: TestApp;
let net = 0;
const fresh = () => from(`198.51.${(net++ % 250) + 1}.7`);

async function register(body: unknown) {
  const res = await t.app.request(
    "/idp/oauth2/register",
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    fresh(),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const challenge = () =>
  createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url");

function authorizeUrl(clientId: string, redirectUri: string, extra: Record<string, string> = {}) {
  return `/idp/oauth2/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "openid olliefms:trips:read",
    state: "s",
    code_challenge: challenge(),
    code_challenge_method: "S256",
    resource: RESOURCE,
    ...extra,
  })}`;
}

const get = (path: string, cookie?: string) =>
  t.app.request(`${ORIGIN}${path}`, { headers: { accept: "text/html", ...(cookie ? { cookie } : {}) } });

// Whether the answer sends the browser off this server, to the host given.
const sendsTo = (res: Response, host: string) => {
  const location = res.headers.get("location");
  return location !== null && new URL(location, ORIGIN).host === host;
};

let userId: string;
let cookie: string;

beforeAll(async () => {
  t = await testApp({ IDP_DCR: "on", IDP_DCR_SCOPES: "trips:read" }, { limiter: new RateLimiter() });
  if (!t.authServer) throw new Error("built-in mode");
  await checkSigningKey(t.authServer, t.config);
  userId = (await createUser(t, { username: "rhea", password: SECRETS.first, roles: ["dispatcher"] })).id;
  const kit = oauthKit(t);
  cookie = kit.idpCookie(await kit.issueSession(userId));
});
afterAll(async () => {
  await t.stop();
});

const consent = (clientId: string) =>
  t.db.insert(oauthConsent).values({
    clientId,
    userId,
    scopes: ["openid", "olliefms:trips:read"],
    resources: [RESOURCE],
    createdAt: new Date(),
    updatedAt: new Date(),
  });

describe("D1: a dynamic client's addresses share one host", () => {
  it("refuses redirect URIs on two hosts, and a post-logout URI on another host", async () => {
    const two = await register({ redirect_uris: [HOST_ONE, HOST_TWO] });
    expect(two.status).toBe(400);
    expect(two.body.error).toBe("invalid_redirect_uri");
    const logout = await register({
      redirect_uris: [HOST_ONE],
      post_logout_redirect_uris: ["https://two.example.com/bye"],
    });
    expect(logout.status).toBe(400);
    expect(logout.body.error).toBe("invalid_redirect_uri");
    // Ports and paths may differ, and the loopback names are one host.
    expect((await register({ redirect_uris: [HOST_ONE, "https://one.example.com:8443/other"] })).status).toBe(
      201,
    );
    expect(
      (
        await register({
          redirect_uris: ["http://127.0.0.1:1/cb", "http://localhost/cb", "http://[::1]:9/x"],
        })
      ).status,
    ).toBe(201);
  });

  it("never sends a code to a host its consent was not given for, even from a row with two hosts", async () => {
    const made = await t.db.transaction((tx) =>
      registerClient(tx, RESOURCE, {
        kind: "dynamic",
        name: "Two hosts",
        redirectUris: [HOST_ONE, HOST_TWO],
        postLogoutRedirectUris: [],
        authMethod: "none",
        scopes: ["olliefms:trips:read"],
        firstParty: false,
      }),
    );
    await consent(made.clientId);
    const res = await get(authorizeUrl(made.clientId, HOST_TWO), cookie);
    expect(sendsTo(res, "two.example.com")).toBe(false);
    expect(res.status).toBe(400);
  });
});

describe("D2: no redirect to a dynamic client before consent", () => {
  let clientId: string;
  beforeAll(async () => {
    const made = await register({ redirect_uris: [HOST_ONE], post_logout_redirect_uris: [BYE] });
    clientId = made.body.client_id as string;
  });

  it("answers a bad resource with a page, signed in or not, until consent", async () => {
    for (const who of [undefined, cookie]) {
      const res = await get(authorizeUrl(clientId, HOST_ONE, { resource: "https://x.example.com" }), who);
      expect(sendsTo(res, "one.example.com")).toBe(false);
      expect(res.status).toBe(400);
    }
  });

  it("answers prompt=none with a page, signed in or not, until consent", async () => {
    for (const who of [undefined, cookie]) {
      const res = await get(authorizeUrl(clientId, HOST_ONE, { prompt: "none" }), who);
      expect(sendsTo(res, "one.example.com"), String(who)).toBe(false);
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
  });

  it("ends a session for a dynamic client without its id_token_hint on our page, never at its address", async () => {
    const query = new URLSearchParams({ client_id: clientId, post_logout_redirect_uri: BYE, state: "s" });
    for (const who of [undefined, cookie]) {
      const res = await get(`/idp/oauth2/end-session?${query}`, who);
      expect(sendsTo(res, "one.example.com")).toBe(false);
    }
    // Confirmed on our page, with a session of its own: still not sent there.
    const kit = oauthKit(t);
    const own = kit.idpCookie(await kit.issueSession(userId));
    const page = await get(`/idp/oauth2/end-session?${query}`, own);
    const text = await page.text();
    const csrf = /name="csrf" value="([^"]*)"/.exec(text)?.[1] ?? "";
    const confirmCookies = [own, ...page.headers.getSetCookie().map((line) => line.split(";")[0])].join("; ");
    const confirmed = await t.app.request(`${ORIGIN}/idp/oauth2/end-session/confirm`, {
      method: "POST",
      headers: {
        cookie: confirmCookies,
        origin: ORIGIN,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ csrf }).toString(),
    });
    expect(sendsTo(confirmed, "one.example.com")).toBe(false);
  });

  it("redirects as usual once the user has consented, and ends a session at its address with its hint", async () => {
    const kit = oauthKit(t);
    await consent(clientId);
    const bad = await get(authorizeUrl(clientId, HOST_ONE, { resource: "https://x.example.com" }), cookie);
    expect(sendsTo(bad, "one.example.com")).toBe(true);
    // A code, with no consent page: then an ID token to end the session with.
    const verifier = randomBytes(32).toString("base64url");
    const params = new URLSearchParams(
      authorizeUrl(clientId, HOST_ONE, {
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      }).split("?")[1],
    );
    const coded = await get(`/idp/oauth2/authorize?${params}`, cookie);
    expect(sendsTo(coded, "one.example.com")).toBe(true);
    const code = new URL(coded.headers.get("location") ?? "").searchParams.get("code") ?? "";
    const tokens = await kit.tokenRequest({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: HOST_ONE,
      client_id: clientId,
      resource: RESOURCE,
    });
    expect(tokens.res.status).toBe(200);
    const hint = tokens.body.id_token as string;
    const query = new URLSearchParams({ id_token_hint: hint, post_logout_redirect_uri: BYE, state: "s" });
    const out = await get(`/idp/oauth2/end-session?${query}`, cookie);
    expect(sendsTo(out, "one.example.com")).toBe(true);
  });
});
