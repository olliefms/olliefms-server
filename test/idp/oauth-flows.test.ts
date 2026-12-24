import { createHash, createHmac, randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { session as sessionTable, user as userTable, verification } from "../../src/db/schema/auth.js";
import { oauthConsent, oauthRefreshToken } from "../../src/db/schema/idp.js";
import { adminAudit } from "../../src/db/schema/index.js";
import { type ClientSpec, registerClient } from "../../src/idp/clients.js";
import { AuthorizationCodeValue, narrowAuthorizationCode } from "../../src/idp/grant.js";
import { checkSigningKey } from "../../src/idp/keys.js";
import { hashSecret } from "../../src/idp/secrets.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { cli, SECRETS } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";

// The built-in authorization server end to end: authorize, consent, token,
// refresh, userinfo, revocation and end-session, and the scope rule on every
// path (requested ∩ entitlement ∩ client; nothing for a narrowed or inactive
// session). The IdP session is made as the sign-in page makes it (kind "idp"),
// without the page; a narrowed session is a legacy one. The pages themselves
// are tested in signin-pages.test.ts.

const ORIGIN = "http://localhost:3000";
const ISSUER = `${ORIGIN}/idp`;
const RESOURCE = ORIGIN;
const REDIRECT = "https://app.example.com/callback";
const LOGOUT = "https://app.example.com/bye";
const TYPE = "https://olliefms.org/problems/";

let t: TestApp;
let dispatcherId: string;
let driverId: string;
let firstParty: string; // public, skips consent
let thirdParty: string; // public, asks consent
let confidential: { id: string; secret: string }; // client_secret_basic, first party
let limited: string; // may ask for trips:read only

const issueSession = async (userId: string) => {
  const ctx = await (t.authServer as NonNullable<TestApp["authServer"]>).$context;
  const session = await ctx.internalAdapter.createSession(userId);
  return session.token as string;
};

// The consent page answered as a browser answers it: its form, its CSRF token.
async function consentVia(location: string, cookie: string, decision: "accept" | "deny") {
  const page = await t.app.request(location, { headers: { cookie } });
  expect(page.status).toBe(200);
  const text = await page.text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(text)?.[1] ?? "";
  const scope = /name="scope" value="([^"]*)"/.exec(text)?.[1] ?? "";
  const res = await t.app.request("/idp/consent", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie, origin: ORIGIN },
    body: new URLSearchParams({
      oauth_query: location.slice("/idp/consent?".length),
      csrf,
      scope,
      decision,
    }).toString(),
  });
  expect(res.status).toBe(200);
  return res.headers.get("location") ?? "";
}

// The authorization server's session cookie for a session token, signed as
// better-auth signs it.
function idpCookie(token: string): string {
  const sig = createHmac("sha256", t.config.authSecret).update(token).digest("base64");
  return `olliefms-idp.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function client(spec: Partial<ClientSpec> & { authMethod: ClientSpec["authMethod"] }) {
  return t.db.transaction((tx) =>
    registerClient(tx, RESOURCE, {
      name: "test client",
      redirectUris: [REDIRECT],
      postLogoutRedirectUris: [LOGOUT],
      scopes: null,
      firstParty: false,
      ...spec,
    }),
  );
}

type AuthorizeInput = {
  clientId: string;
  scope: string;
  cookie?: string;
  challenge?: string | null;
  resource?: string | null;
  redirectUri?: string;
  extra?: Record<string, string>;
};

function authorizeUrl(input: AuthorizeInput) {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: input.clientId,
    redirect_uri: input.redirectUri ?? REDIRECT,
    scope: input.scope,
    state: "st-1",
    ...input.extra,
  });
  if (input.challenge !== null) {
    params.set("code_challenge", input.challenge ?? pkce().challenge);
    params.set("code_challenge_method", "S256");
  }
  if (input.resource !== null) params.set("resource", input.resource ?? RESOURCE);
  return `/idp/oauth2/authorize?${params}`;
}

async function authorize(input: AuthorizeInput) {
  const res = await t.app.request(authorizeUrl(input), {
    headers: { ...(input.cookie ? { cookie: input.cookie } : {}), accept: "text/html" },
  });
  return { res, location: res.headers.get("location") ?? "" };
}

const queryOf = (location: string) => new URL(location, ORIGIN).searchParams;

async function tokenRequest(form: Record<string, string>, headers: Record<string, string> = {}) {
  const res = await t.app.request("/idp/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(form).toString(),
  });
  return { res, body: (await res.json()) as Record<string, unknown> };
}

type Tokens = { access_token: string; refresh_token?: string; id_token?: string; scope: string };

// A code for the user's session at a first-party client, and the tokens it buys.
async function codeFlow(input: { userId?: string; cookie?: string; scope: string; clientId?: string }) {
  const cookie = input.cookie ?? idpCookie(await issueSession(input.userId ?? dispatcherId));
  const { verifier, challenge } = pkce();
  const clientId = input.clientId ?? firstParty;
  const { location } = await authorize({ clientId, scope: input.scope, cookie, challenge });
  const code = queryOf(location).get("code");
  if (!code) throw new Error(`no code: ${location}`);
  const { res, body } = await tokenRequest({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT,
    client_id: clientId,
    resource: RESOURCE,
  });
  if (res.status !== 200) throw new Error(`token: ${res.status} ${JSON.stringify(body)}`);
  return body as unknown as Tokens;
}

const refresh = (token: string, extra: Record<string, string> = {}) =>
  tokenRequest({ grant_type: "refresh_token", refresh_token: token, client_id: firstParty, ...extra });

const me = (token: string) => t.app.request("/v1/me", { headers: { authorization: `Bearer ${token}` } });

beforeAll(async () => {
  t = await testApp({ CORS_ORIGINS: "https://app.example.com" });
  await createUser(t, { username: "olive", password: SECRETS.first, roles: ["owner"] });
  dispatcherId = (
    await createUser(t, {
      username: "dana",
      password: SECRETS.first,
      roles: ["dispatcher"],
      email: "dana@example.com",
    })
  ).id;
  driverId = (await createUser(t, { username: "drew", password: SECRETS.first, roles: ["driver"] })).id;
  if (!t.authServer) throw new Error("built-in mode");
  // As boot does: the signing key, and the API resource the clients link to.
  await checkSigningKey(t.authServer, t.config);
  firstParty = (await client({ authMethod: "none", firstParty: true })).clientId;
  thirdParty = (await client({ authMethod: "none" })).clientId;
  const conf = await client({ authMethod: "client_secret_basic", firstParty: true });
  confidential = { id: conf.clientId, secret: conf.clientSecret ?? "" };
  limited = (
    await client({ authMethod: "none", firstParty: true, scopes: ["olliefms:trips:read", "openid"] })
  ).clientId;
});
afterAll(async () => {
  await t.stop();
});

describe("the authorization code flow", () => {
  it("issues a JWT for the API with requested ∩ entitlement ∩ client, prefixed, with scp and nbf", async () => {
    const tokens = await codeFlow({
      scope: "openid profile offline_access olliefms:trips:read olliefms:users:write olliefms:nope:x foo",
    });
    // users:write is not the dispatcher's; the unknown names were dropped.
    expect(tokens.scope).toBe("openid profile offline_access olliefms:trips:read");
    expect(decodeProtectedHeader(tokens.access_token)).toMatchObject({ typ: "at+jwt", alg: "RS256" });
    const claims = decodeJwt(tokens.access_token);
    expect(claims).toMatchObject({
      iss: ISSUER,
      sub: dispatcherId,
      client_id: firstParty,
      scope: "openid profile offline_access olliefms:trips:read",
      scp: ["openid", "profile", "offline_access", "olliefms:trips:read"],
    });
    expect(claims.aud).toEqual(expect.arrayContaining([RESOURCE]));
    expect(typeof claims.nbf).toBe("number");
    expect((claims.nbf ?? 0) - (claims.iat ?? 0)).toBeGreaterThanOrEqual(0);
    expect((claims.nbf ?? 0) - (claims.iat ?? 0)).toBeLessThanOrEqual(1);
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBe(900);
    expect(JSON.stringify(claims)).not.toMatch(/roles|\.invalid/);
    const res = await me(tokens.access_token);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: dispatcherId,
      scopes: ["olliefms:trips:read"],
      issuer: ISSUER,
    });
  });

  it("takes the MCP address as the API's second name, at authorize, token and refresh", async () => {
    const MCP = `${RESOURCE}/mcp`;
    const cookie = idpCookie(await issueSession(dispatcherId));
    const { verifier, challenge } = pkce();
    const { location } = await authorize({
      clientId: firstParty,
      scope: "offline_access olliefms:trips:read",
      cookie,
      challenge,
      resource: MCP,
    });
    const code = queryOf(location).get("code");
    expect(code, location).toBeTruthy();
    const { res, body } = await tokenRequest({
      grant_type: "authorization_code",
      code: code as string,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      client_id: firstParty,
      resource: MCP,
    });
    expect(res.status, JSON.stringify(body)).toBe(200);
    const tokens = body as unknown as Tokens;
    expect(decodeJwt(tokens.access_token).aud).toBe(RESOURCE);
    expect((await me(tokens.access_token)).status).toBe(200);
    // Either name refreshes it.
    const second = await refresh(tokens.refresh_token as string, { resource: MCP });
    expect(second.res.status).toBe(200);
    expect((await me(second.body.access_token as string)).status).toBe(200);
    const third = await refresh(second.body.refresh_token as string, { resource: RESOURCE });
    expect(third.res.status).toBe(200);
    // Both names at once are one resource; beside a foreign one, neither passes.
    const url = authorizeUrl({ clientId: firstParty, scope: "olliefms:trips:read", resource: MCP });
    const at = async (extra: string) =>
      queryOf(
        (
          await t.app.request(`${url}&resource=${encodeURIComponent(extra)}`, { headers: { cookie } })
        ).headers.get("location") ?? "",
      );
    expect((await at(RESOURCE)).get("code")).toBeTruthy();
    expect((await at("https://other.example.com")).get("error")).toBe("invalid_target");
  });

  it("refuses a request without the API resource: no opaque token is ever made", async () => {
    const cookie = idpCookie(await issueSession(dispatcherId));
    for (const resource of [
      null,
      "https://other.example.com",
      `${ISSUER}/oauth2/userinfo`,
      `${RESOURCE}/mcp/`,
      `${RESOURCE}/MCP`,
      "https://other.example.com/mcp",
    ]) {
      const { res, location } = await authorize({
        clientId: firstParty,
        scope: "olliefms:trips:read",
        cookie,
        resource,
      });
      expect(res.status).toBe(302);
      expect(location.startsWith(REDIRECT)).toBe(true);
      expect(queryOf(location).get("error")).toBe("invalid_target");
      expect(queryOf(location).get("code")).toBeNull();
    }
    const cc = await tokenRequest(
      { grant_type: "client_credentials", scope: "olliefms:trips:read" },
      {
        authorization: `Basic ${Buffer.from(`${confidential.id}:${confidential.secret}`).toString("base64")}`,
      },
    );
    expect(cc.res.status).toBe(400);
    expect(cc.body.error).toBe("invalid_target");
  });

  it("requires PKCE with S256", async () => {
    const cookie = idpCookie(await issueSession(dispatcherId));
    const none = await authorize({
      clientId: firstParty,
      scope: "olliefms:trips:read",
      cookie,
      challenge: null,
    });
    expect(queryOf(none.location).get("error")).toBe("invalid_request");
    expect(queryOf(none.location).get("code")).toBeNull();
    const plain = await t.app.request(
      authorizeUrl({ clientId: firstParty, scope: "olliefms:trips:read", challenge: null }).concat(
        "&code_challenge=abcdefghijklmnopqrstuvwxyz0123456789abcdefg&code_challenge_method=plain",
      ),
      { headers: { cookie } },
    );
    expect(queryOf(plain.headers.get("location") ?? "").get("code")).toBeNull();
    // And at the token endpoint: a wrong verifier spends nothing and buys nothing.
    const { challenge } = pkce();
    const { location } = await authorize({
      clientId: firstParty,
      scope: "olliefms:trips:read",
      cookie,
      challenge,
    });
    const code = queryOf(location).get("code") ?? "";
    const wrong = await tokenRequest({
      grant_type: "authorization_code",
      code,
      code_verifier: pkce().verifier,
      redirect_uri: REDIRECT,
      client_id: firstParty,
    });
    expect(wrong.res.status).toBe(400);
    expect(wrong.body.error).toBe("invalid_grant");
  });

  it("matches the redirect URI exactly and never redirects to an unregistered one", async () => {
    const cookie = idpCookie(await issueSession(dispatcherId));
    for (const redirectUri of [`${REDIRECT}/x`, "https://evil.example.com/callback", `${REDIRECT}?a=1`]) {
      const { location } = await authorize({
        clientId: firstParty,
        scope: "olliefms:trips:read",
        cookie,
        redirectUri,
      });
      expect(location.startsWith(`${ISSUER}/error`), redirectUri).toBe(true);
      expect(location).not.toContain("evil.example.com");
    }
    const page = await t.app.request("/idp/error?error=invalid_redirect");
    expect(page.status).toBe(400);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it("spends a code once; a second use is refused", async () => {
    const cookie = idpCookie(await issueSession(dispatcherId));
    const { verifier, challenge } = pkce();
    const { location } = await authorize({
      clientId: firstParty,
      scope: "olliefms:trips:read",
      cookie,
      challenge,
    });
    const form = {
      grant_type: "authorization_code",
      code: queryOf(location).get("code") ?? "",
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      client_id: firstParty,
    };
    expect((await tokenRequest(form)).res.status).toBe(200);
    const again = await tokenRequest(form);
    expect(again.res.status).toBe(400);
    expect(again.body.error).toBe("invalid_grant");
  });

  it("stores every code with the narrowed scope, in the shape the plugin reads", async () => {
    const cookie = idpCookie(await issueSession(dispatcherId));
    const { location } = await authorize({
      clientId: firstParty,
      scope: "olliefms:trips:read olliefms:system:admin openid",
      cookie,
    });
    const code = queryOf(location).get("code") ?? "";
    const [row] = await t.db
      .select()
      .from(verification)
      .where(eq(verification.identifier, hashSecret(code)));
    // If the plugin changes how it stores a code, this fails, and so does every
    // code: the hook refuses a shape it does not know.
    const stored = AuthorizationCodeValue.parse(JSON.parse(row?.value ?? "null"));
    expect(stored).toMatchObject({ type: "authorization_code", userId: dispatcherId });
    expect(stored.query.scope).toBe("olliefms:trips:read openid");
    const odd = await narrowAuthorizationCode(t.db, { prefix: "olliefms:", apiResource: RESOURCE }, "{}");
    expect(odd).toEqual({ ok: false, refusal: "malformed" });
  });

  it("refuses a token beyond the entitlement, however its code was stored", async () => {
    const sessionToken = await issueSession(dispatcherId);
    const [session] = await t.db.select().from(sessionTable).where(eq(sessionTable.token, sessionToken));
    const { verifier, challenge } = pkce();
    const code = randomBytes(24).toString("base64url");
    // A code as the plugin stores one, but past the rule (as if the hook had failed).
    await t.db.insert(verification).values({
      identifier: hashSecret(code),
      expiresAt: new Date(Date.now() + 60_000),
      value: JSON.stringify({
        type: "authorization_code",
        query: {
          response_type: "code",
          client_id: firstParty,
          redirect_uri: REDIRECT,
          scope: "olliefms:system:admin",
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: RESOURCE,
        },
        userId: dispatcherId,
        sessionId: session?.id,
        resource: [RESOURCE],
      }),
    });
    const { res, body } = await tokenRequest({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      client_id: firstParty,
    });
    expect(res.status).toBe(400);
    expect(body).toMatchObject({ error: "invalid_grant" });
    expect(JSON.stringify(body)).not.toContain("access_token");

    // The check every access token passes last, on its own: past the
    // entitlement, for an inactive account, or for another resource, no token.
    const plugin = t.authServer?.options.plugins.find((p) => p.id === "oauth-provider") as unknown as {
      options: {
        customAccessTokenClaims: (info: {
          user?: { id: string } | null;
          scopes: string[];
          resources?: string[];
        }) => Promise<Record<string, unknown>>;
      };
    };
    const claims = plugin.options.customAccessTokenClaims;
    const user = { id: dispatcherId };
    await expect(
      claims({ user, scopes: ["olliefms:trips:read"], resources: [RESOURCE] }),
    ).resolves.toMatchObject({
      scp: ["olliefms:trips:read"],
    });
    await expect(
      claims({ user, scopes: ["olliefms:system:admin"], resources: [RESOURCE] }),
    ).rejects.toThrow();
    await expect(claims({ user, scopes: ["openid"], resources: [RESOURCE] })).rejects.toThrow();
    await expect(claims({ user, scopes: ["olliefms:trips:read"], resources: [] })).rejects.toThrow();
    await expect(claims({ user, scopes: ["olliefms:trips:read"], resources: [ISSUER] })).rejects.toThrow();
    await expect(
      claims({ scopes: ["openid", "olliefms:trips:read"], resources: [RESOURCE] }),
    ).rejects.toThrow();
    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, dispatcherId));
    try {
      await expect(
        claims({ user, scopes: ["olliefms:trips:read"], resources: [RESOURCE] }),
      ).rejects.toThrow();
    } finally {
      await t.db.update(userTable).set({ status: "active" }).where(eq(userTable.id, dispatcherId));
    }
  });
});

describe("what a session may authorize", () => {
  // The plugin sends such a user to the denied page, which answers the client.
  async function denied(input: AuthorizeInput) {
    const first = await authorize(input);
    expect(queryOf(first.location).get("code")).toBeNull();
    if (!first.location.startsWith("/idp/denied")) return first.location;
    const res = await t.app.request(first.location);
    // A page that moves on: a redirect would still count as the sign-in form's.
    expect(res.status).toBe(200);
    return res.headers.get("location") ?? "";
  }

  it("refuses a request the entitlement covers no API scope of", async () => {
    const cookie = idpCookie(await issueSession(driverId));
    const location = await denied({ clientId: firstParty, scope: "openid olliefms:users:read", cookie });
    expect(queryOf(location).get("error")).toBe("access_denied");
    // And one that names no API scope at all, before any session is looked at.
    const none = await authorize({ clientId: firstParty, scope: "openid profile", cookie });
    expect(queryOf(none.location).get("error")).toBe("access_denied");
  });

  it("refuses an inactive account, whichever half is disabled", async () => {
    const cookie = idpCookie(await issueSession(driverId));
    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, driverId));
    try {
      const location = await denied({ clientId: firstParty, scope: "olliefms:trips:read:self", cookie });
      expect(queryOf(location).get("error")).toBe("access_denied");
    } finally {
      await t.db.update(userTable).set({ status: "active" }).where(eq(userTable.id, driverId));
    }
  });

  it("limits a client to its own scopes", async () => {
    const tokens = await codeFlow({
      clientId: limited,
      scope: "openid olliefms:trips:read olliefms:loads:read",
    });
    expect(tokens.scope).toBe("openid olliefms:trips:read");
  });

  it("sends a signed-out browser to the sign-in page, and refuses a forged denied page", async () => {
    const { location } = await authorize({ clientId: firstParty, scope: "olliefms:trips:read" });
    expect(location.startsWith("/idp/sign-in?")).toBe(true);
    const page = await t.app.request(location);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const forged = await t.app.request(`/idp/denied?client_id=${firstParty}&redirect_uri=${REDIRECT}&sig=x`);
    expect(forged.status).toBe(400);
    expect(forged.headers.get("location")).toBeNull();
  });

  it("refuses a code whose account became inactive before the exchange", async () => {
    const cookie = idpCookie(await issueSession(driverId));
    const { verifier, challenge } = pkce();
    const { location } = await authorize({
      clientId: firstParty,
      scope: "olliefms:trips:read:self",
      cookie,
      challenge,
    });
    const code = queryOf(location).get("code") ?? "";
    expect(code).not.toBe("");
    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, driverId));
    try {
      const { res, body } = await tokenRequest({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: REDIRECT,
        client_id: firstParty,
      });
      expect(res.status).toBe(400);
      expect(body.error).toBe("invalid_grant");
    } finally {
      await t.db.update(userTable).set({ status: "active" }).where(eq(userTable.id, driverId));
    }
  });
});

describe("consent", () => {
  it("is asked for by a client that is not first party, then remembered; a refusal is access_denied", async () => {
    const cookie = idpCookie(await issueSession(dispatcherId));
    const { verifier, challenge } = pkce();
    const first = await authorize({
      clientId: thirdParty,
      scope: "openid olliefms:trips:read",
      cookie,
      challenge,
    });
    expect(first.location.startsWith("/idp/consent?")).toBe(true);
    // The plugin's JSON consent endpoint is not reachable from outside.
    const direct = await t.app.request("/idp/oauth2/consent", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: ORIGIN },
      body: JSON.stringify({ accept: true, oauth_query: first.location.slice("/idp/consent?".length) }),
    });
    expect(direct.status).toBe(404);
    const no = await consentVia(first.location, cookie, "deny");
    expect(queryOf(no).get("error")).toBe("access_denied");
    const url = await consentVia(first.location, cookie, "accept");
    const code = queryOf(url).get("code") ?? "";
    const { res, body } = await tokenRequest({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      client_id: thirdParty,
    });
    expect(res.status).toBe(200);
    expect(body.scope).toBe("openid olliefms:trips:read");
    // Remembered: the same request no longer asks.
    const again = await authorize({ clientId: thirdParty, scope: "openid olliefms:trips:read", cookie });
    expect(queryOf(again.location).get("code")).not.toBeNull();
  });

  it("is not asked for again by a client that asks for more than its user holds", async () => {
    const { clientId } = await client({ authMethod: "none" });
    const cookie = idpCookie(await issueSession(dispatcherId));
    // A dispatcher holds no users:read.
    const wide = "openid olliefms:trips:read olliefms:users:read";
    const { verifier, challenge } = pkce();
    const ask = async (scope: string, extra: Record<string, string> = {}, as = cookie) => {
      const { location } = await authorize({ clientId, scope, cookie: as, challenge, extra });
      expect(location.startsWith("/idp/consent?"), location).toBe(true);
      return { location, page: await t.app.request(location, { headers: { cookie: as } }) };
    };
    const first = await ask(wide);
    expect(await first.page.text()).toContain("to act as you?");
    await consentVia(first.location, cookie, "accept");
    // Allowed before for more than this request: that stays as it was given.
    await t.db
      .update(oauthConsent)
      .set({ scopes: ["openid", "offline_access", "olliefms:trips:read"] })
      .where(eq(oauthConsent.clientId, clientId));
    const { page } = await ask(wide);
    // A page that moves on, not a redirect: the sign-in form may have led here.
    expect(page.status).toBe(200);
    const again = page.headers.get("location") ?? "";
    expect(new URL(again).pathname).toBe("/idp/oauth2/authorize");
    const answer = await t.app.request(again, { headers: { cookie } });
    const code = queryOf(answer.headers.get("location") ?? "").get("code") ?? "";
    const [kept] = await t.db.select().from(oauthConsent).where(eq(oauthConsent.clientId, clientId));
    expect(kept?.scopes).toEqual(["openid", "offline_access", "olliefms:trips:read"]);
    const { body } = await tokenRequest({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      client_id: clientId,
    });
    expect(body.scope).toBe("openid olliefms:trips:read");

    // Anything not yet allowed is asked about, and so is everything when the
    // client wants the question, or for another user.
    const other = idpCookie(await issueSession(driverId));
    for (const asked of [
      await ask(`${wide} olliefms:loads:read`),
      await ask(wide, { prompt: "consent" }),
      await ask("openid olliefms:trips:read:self olliefms:users:read", {}, other),
    ]) {
      expect(asked.page.headers.get("location")).toBeNull();
      expect(await asked.page.text()).toContain("to act as you?");
    }
  });
});

describe("refresh tokens", () => {
  it("are issued only with offline_access", async () => {
    expect((await codeFlow({ scope: "olliefms:trips:read" })).refresh_token).toBeUndefined();
    expect((await codeFlow({ scope: "offline_access olliefms:trips:read" })).refresh_token).toBeTypeOf(
      "string",
    );
  });

  it("rotate on every use, and a replay revokes the whole family", async () => {
    const tokens = await codeFlow({ scope: "offline_access olliefms:trips:read" });
    const first = await refresh(tokens.refresh_token ?? "");
    expect(first.res.status).toBe(200);
    const next = first.body.refresh_token as string;
    expect(next).not.toBe(tokens.refresh_token);
    expect(JSON.stringify(first.body)).not.toMatch(/\.invalid/);
    const replay = await refresh(tokens.refresh_token ?? "");
    expect(replay.res.status).toBe(400);
    expect(replay.body.error).toBe("invalid_grant");
    // The replay took the live token down with it.
    expect((await refresh(next)).res.status).toBe(400);
    // Stored hashed only.
    const rows = await t.db.select().from(oauthRefreshToken).where(eq(oauthRefreshToken.token, next));
    expect(rows).toEqual([]);
  });

  it("re-narrow to what the account holds now", async () => {
    await t.db
      .update(userTable)
      .set({ extraScopes: ["pay:read"] })
      .where(eq(userTable.id, dispatcherId));
    const tokens = await codeFlow({ scope: "offline_access olliefms:trips:read olliefms:pay:read" });
    expect(tokens.scope).toBe("offline_access olliefms:trips:read olliefms:pay:read");
    await t.db.update(userTable).set({ extraScopes: [] }).where(eq(userTable.id, dispatcherId));
    const narrowed = await refresh(tokens.refresh_token ?? "");
    expect(narrowed.res.status).toBe(200);
    expect(narrowed.body.scope).toBe("offline_access olliefms:trips:read");
    expect(decodeJwt(narrowed.body.access_token as string).scope).toBe("offline_access olliefms:trips:read");
    // Asked for only what is gone: nothing is left, so nothing is issued.
    const gone = await refresh(narrowed.body.refresh_token as string, { scope: "olliefms:pay:read" });
    expect(gone.res.status).toBe(400);
    expect(gone.body.error).toBe("invalid_grant");
  });

  it("stop for an inactive account", async () => {
    const tokens = await codeFlow({ userId: driverId, scope: "offline_access olliefms:trips:read:self" });
    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, driverId));
    try {
      const res = await refresh(tokens.refresh_token ?? "");
      expect(res.res.status).toBe(400);
      expect(res.body.error).toBe("invalid_grant");
    } finally {
      await t.db.update(userTable).set({ status: "active" }).where(eq(userTable.id, driverId));
    }
  });

  it("are revoked by RFC 7009 revocation", async () => {
    const tokens = await codeFlow({ scope: "offline_access olliefms:trips:read" });
    const res = await t.app.request("/idp/oauth2/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: tokens.refresh_token ?? "",
        token_type_hint: "refresh_token",
        client_id: firstParty,
      }).toString(),
    });
    expect(res.status).toBe(200);
    expect((await refresh(tokens.refresh_token ?? "")).res.status).toBe(400);
  });

  it("refuse a client authenticating by another method, and that spends nothing", async () => {
    const cookie = idpCookie(await issueSession(dispatcherId));
    const { verifier, challenge } = pkce();
    const { location } = await authorize({
      clientId: confidential.id,
      scope: "offline_access olliefms:trips:read",
      cookie,
      challenge,
    });
    const basic = {
      authorization: `Basic ${Buffer.from(`${confidential.id}:${confidential.secret}`).toString("base64")}`,
    };
    const code = queryOf(location).get("code") ?? "";
    const form = { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT };
    const post = await tokenRequest({
      ...form,
      client_id: confidential.id,
      client_secret: confidential.secret,
    });
    expect(post.body.error).toBe("invalid_client");
    const ok = await tokenRequest(form, basic);
    expect(ok.res.status).toBe(200);
    const rt = ok.body.refresh_token as string;
    const wrong = await tokenRequest({
      grant_type: "refresh_token",
      refresh_token: rt,
      client_id: confidential.id,
      client_secret: confidential.secret,
    });
    expect(wrong.body.error).toBe("invalid_client");
    // Not consumed by the refused request.
    expect((await tokenRequest({ grant_type: "refresh_token", refresh_token: rt }, basic)).res.status).toBe(
      200,
    );
  });
});

describe("cutting an account off", () => {
  const refreshTokensOf = (userId: string) =>
    t.db.select().from(oauthRefreshToken).where(eq(oauthRefreshToken.userId, userId));

  it("user disable removes refresh tokens and consents, and the access token stops at once", async () => {
    const victim = (await createUser(t, { username: "vic", password: SECRETS.first, roles: ["dispatcher"] }))
      .id;
    const tokens = await codeFlow({ userId: victim, scope: "offline_access olliefms:trips:read" });
    await t.db.insert(oauthConsent).values({
      clientId: thirdParty,
      userId: victim,
      scopes: ["olliefms:trips:read"],
      createdAt: new Date(),
    });
    expect(await refreshTokensOf(victim)).toHaveLength(1);
    const res = await cli(t, ["user", "disable", "vic", "--json"]);
    expect(res.code).toBe(0);
    expect(res.json()).toMatchObject({ revoked: { refreshTokens: 1, consents: 1 } });
    expect(await refreshTokensOf(victim)).toEqual([]);
    expect(await t.db.select().from(oauthConsent).where(eq(oauthConsent.userId, victim))).toEqual([]);
    expect((await refresh(tokens.refresh_token ?? "")).res.status).toBe(400);
    const now = await me(tokens.access_token);
    expect(now.status).toBe(403);
    expect(await now.json()).toMatchObject({ type: `${TYPE}principal_disabled` });
    const [row] = await t.db
      .select()
      .from(adminAudit)
      .where(and(eq(adminAudit.command, "user disable"), eq(adminAudit.target, victim)));
    expect(row?.detail).toMatchObject({ revoked: { refreshTokens: 1 } });
  });

  it("principal disable, password set and sessions revoke remove refresh tokens too", async () => {
    const victim = (await createUser(t, { username: "val", password: SECRETS.first, roles: ["dispatcher"] }))
      .id;
    for (const cut of [
      () => cli(t, ["user", "sessions", "revoke", "val"]),
      () => cli(t, ["user", "password", "set", "val", "--password-file", "-"], { stdin: SECRETS.second }),
      () => cli(t, ["principal", "disable", victim]),
    ]) {
      const tokens = await codeFlow({ userId: victim, scope: "offline_access olliefms:trips:read" });
      expect(await refreshTokensOf(victim)).toHaveLength(1);
      await cut();
      expect(await refreshTokensOf(victim)).toEqual([]);
      expect((await refresh(tokens.refresh_token ?? "")).res.status).toBe(400);
    }
  });
});

describe("userinfo and the ID token", () => {
  it("never carry the placeholder address, and carry a real one only with email", async () => {
    const tokens = await codeFlow({
      userId: driverId,
      scope: "openid profile email olliefms:trips:read:self",
    });
    const id = decodeJwt(tokens.id_token ?? "");
    expect(id).toMatchObject({ sub: driverId, preferred_username: "drew", aud: firstParty });
    expect(id.email).toBeUndefined();
    const info = await t.app.request("/idp/oauth2/userinfo", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(info.status).toBe(200);
    const claims = (await info.json()) as Record<string, unknown>;
    expect(claims).toMatchObject({ sub: driverId, preferred_username: "drew" });
    expect(claims.email).toBeUndefined();
    expect(claims.email_verified).toBeUndefined();
    expect(JSON.stringify([claims, id, decodeJwt(tokens.access_token)])).not.toMatch(/\.invalid|roles/);

    const real = await codeFlow({ userId: dispatcherId, scope: "openid email olliefms:trips:read" });
    expect(decodeJwt(real.id_token ?? "")).toMatchObject({
      email: "dana@example.com",
      email_verified: false,
    });
    const realInfo = await t.app.request("/idp/oauth2/userinfo", {
      headers: { authorization: `Bearer ${real.access_token}` },
    });
    expect(await realInfo.json()).toMatchObject({ email: "dana@example.com" });
  });

  it("refuses an inactive account", async () => {
    const tokens = await codeFlow({ userId: driverId, scope: "openid olliefms:trips:read:self" });
    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, driverId));
    try {
      const info = await t.app.request("/idp/oauth2/userinfo", {
        headers: { authorization: `Bearer ${tokens.access_token}` },
      });
      expect(info.status).toBe(401);
    } finally {
      await t.db.update(userTable).set({ status: "active" }).where(eq(userTable.id, driverId));
    }
  });

  it("an ID token is refused as a bearer, and an opaque bearer is a clean 401", async () => {
    const tokens = await codeFlow({ scope: "openid olliefms:trips:read" });
    expect((await me(tokens.id_token ?? "")).status).toBe(401);
    expect((await me(randomBytes(24).toString("base64url"))).status).toBe(401);
  });
});

describe("end-session", () => {
  it("ends the session named by the ID token and returns to a registered address", async () => {
    const sessionToken = await issueSession(dispatcherId);
    const tokens = await codeFlow({ cookie: idpCookie(sessionToken), scope: "openid olliefms:trips:read" });
    const params = new URLSearchParams({
      id_token_hint: tokens.id_token ?? "",
      post_logout_redirect_uri: LOGOUT,
      state: "bye",
    });
    const res = await t.app.request(`/idp/oauth2/end-session?${params}`, {
      headers: { cookie: idpCookie(sessionToken) },
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`${LOGOUT}?state=bye`);
    expect(await t.db.select().from(sessionTable).where(eq(sessionTable.token, sessionToken))).toEqual([]);
  });

  it("takes the same as a form post", async () => {
    const sessionToken = await issueSession(dispatcherId);
    const tokens = await codeFlow({ cookie: idpCookie(sessionToken), scope: "openid olliefms:trips:read" });
    const res = await t.app.request("/idp/oauth2/end-session", {
      method: "POST",
      headers: { cookie: idpCookie(sessionToken), "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ id_token_hint: tokens.id_token ?? "" }).toString(),
    });
    expect(res.status).toBeLessThan(400);
    expect(await t.db.select().from(sessionTable).where(eq(sessionTable.token, sessionToken))).toEqual([]);
  });

  it("ends nothing at once without an unexpired ID token for the session the browser's own cookie carries", async () => {
    const sessionToken = await issueSession(dispatcherId);
    const cookie = idpCookie(sessionToken);
    const other = idpCookie(await issueSession(dispatcherId));
    const tokens = await codeFlow({ cookie, scope: "openid olliefms:trips:read" });
    const endSession = async (params: Record<string, string>, headers: Record<string, string> = {}) =>
      t.app.request(`/idp/oauth2/end-session?${new URLSearchParams(params)}`, { headers });
    const hint = tokens.id_token ?? "";
    const refusals: Array<[string, () => Promise<Response>]> = [
      ["no cookie", () => endSession({ id_token_hint: hint })],
      ["another session's cookie", () => endSession({ id_token_hint: hint }, { cookie: other })],
      ["an access token as the hint", () => endSession({ id_token_hint: tokens.access_token }, { cookie })],
      ["a tampered hint", () => endSession({ id_token_hint: `${hint.slice(0, -4)}AAAA` }, { cookie })],
      // Asked, not ended: the confirmation page (signin-pages.test.ts).
      ["no hint", () => endSession({}, { cookie })],
      [
        "an expired hint",
        async () => {
          vi.useFakeTimers({ toFake: ["Date"] });
          try {
            vi.setSystemTime(Date.now() + 16 * 60 * 1000);
            return await endSession({ id_token_hint: hint }, { cookie });
          } finally {
            vi.useRealTimers();
          }
        },
      ],
    ];
    for (const [what, attempt] of refusals) {
      const res = await attempt();
      expect(res.status, what).toBe(what === "no hint" || what === "an expired hint" ? 200 : 400);
      expect(res.headers.get("location"), what).toBeNull();
      expect(res.headers.get("set-cookie") ?? "", what).not.toMatch(/session_token=;/);
      const left = await t.db.select().from(sessionTable).where(eq(sessionTable.token, sessionToken));
      expect(left, what).toHaveLength(1);
    }
    // The same hint with the cookie still works.
    const ok = await endSession({ id_token_hint: hint }, { cookie });
    expect(ok.status).toBeLessThan(400);
    expect(await t.db.select().from(sessionTable).where(eq(sessionTable.token, sessionToken))).toEqual([]);
  });
});

describe("clients", () => {
  it("a disabled client is refused at authorize and at the token endpoint", async () => {
    const made = await client({ authMethod: "none", firstParty: true });
    const tokens = await codeFlow({ clientId: made.clientId, scope: "offline_access olliefms:trips:read" });
    const off = await cli(t, ["idp", "client", "disable", made.clientId, "--json"]);
    expect(off.code).toBe(0);
    expect(off.json()).toMatchObject({ status: "disabled", refreshTokens: 1 });
    const cookie = idpCookie(await issueSession(dispatcherId));
    const { location } = await authorize({ clientId: made.clientId, scope: "olliefms:trips:read", cookie });
    expect(queryOf(location).get("code")).toBeNull();
    const res = await tokenRequest({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token ?? "",
      client_id: made.clientId,
    });
    expect(res.res.status).toBeGreaterThanOrEqual(400);
  });

  // A code minted for a client and not yet spent.
  async function unspentCode(clientId: string) {
    const cookie = idpCookie(await issueSession(dispatcherId));
    const { verifier, challenge } = pkce();
    const { location } = await authorize({ clientId, scope: "olliefms:trips:read", cookie, challenge });
    const code = queryOf(location).get("code");
    if (!code) throw new Error(`no code: ${location}`);
    return {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      client_id: clientId,
      resource: RESOURCE,
    };
  }

  it("disable drops the client's unspent codes, so none is spent after a quick enable", async () => {
    const made = await client({ authMethod: "none", firstParty: true });
    const form = await unspentCode(made.clientId);
    const off = await cli(t, ["idp", "client", "disable", made.clientId, "--json"]);
    expect(off.json()).toMatchObject({ status: "disabled", codes: 1 });
    expect((await tokenRequest(form)).res.status).toBeGreaterThanOrEqual(400);
    const on = await cli(t, ["idp", "client", "enable", made.clientId, "--json"]);
    expect(on.json()).toMatchObject({ status: "enabled", codes: 0 });
    const spent = await tokenRequest(form);
    expect(spent.res.status).toBe(400);
    expect(spent.body.error).toBe("invalid_grant");
    const rows = await t.db
      .select()
      .from(adminAudit)
      .where(and(eq(adminAudit.command, "idp client disable"), eq(adminAudit.target, made.clientId)));
    expect(rows.at(-1)?.detail).toMatchObject({ codes: 1 });
  });

  it("enable drops a code minted while the client was disabled; consents survive both", async () => {
    const made = await client({ authMethod: "none" });
    const now = new Date();
    await t.db.insert(oauthConsent).values({
      clientId: made.clientId,
      userId: dispatcherId,
      scopes: ["olliefms:trips:read"],
      createdAt: now,
    });
    await cli(t, ["idp", "client", "disable", made.clientId]);
    // As the plugin stores a code (src/idp/grant.ts), written in the window of the disable.
    await t.db.insert(verification).values({
      identifier: hashSecret(randomBytes(16).toString("hex")),
      expiresAt: new Date(now.getTime() + 60_000),
      value: JSON.stringify({
        type: "authorization_code",
        query: { client_id: made.clientId, scope: "olliefms:trips:read" },
        userId: dispatcherId,
        sessionId: randomBytes(16).toString("hex"),
      }),
    });
    const on = await cli(t, ["idp", "client", "enable", made.clientId, "--json"]);
    expect(on.json()).toMatchObject({ codes: 1 });
    const rows = await t.db
      .select()
      .from(adminAudit)
      .where(and(eq(adminAudit.command, "idp client enable"), eq(adminAudit.target, made.clientId)));
    expect(rows.at(-1)?.detail).toMatchObject({ codes: 1 });
    expect(
      await t.db.select().from(oauthConsent).where(eq(oauthConsent.clientId, made.clientId)),
    ).toHaveLength(1);
  });

  it("remove drops the client's unspent codes", async () => {
    const made = await client({ authMethod: "none", firstParty: true });
    await unspentCode(made.clientId);
    const gone = await cli(t, ["idp", "client", "remove", made.clientId, "--json"]);
    expect(gone.json()).toMatchObject({ removed: true, codes: 1 });
  });

  it("client credentials are refused for a client with none registered", async () => {
    const res = await tokenRequest(
      { grant_type: "client_credentials", scope: "olliefms:trips:read", resource: RESOURCE },
      {
        authorization: `Basic ${Buffer.from(`${confidential.id}:${confidential.secret}`).toString("base64")}`,
      },
    );
    expect(res.res.status).toBe(400);
    expect(res.body.error).toBe("unauthorized_client");
  });
});

describe("the key set endpoint", () => {
  const kids = async () => {
    const res = await t.app.request("/idp/jwks");
    expect(res.status).toBe(200);
    return ((await res.json()) as { keys: Array<{ kid: string }> }).keys.map((key) => key.kid);
  };
  const rotate = async () => {
    const res = await cli(t, ["idp", "key", "rotate", "--json"]);
    expect(res.code).toBe(0);
    return (JSON.parse(res.stdout) as { kid: string }).kid;
  };

  it("serves from a cache of a few seconds, which signing with a key it lacks refreshes at once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now());
      const before = await kids();
      vi.setSystemTime(Date.now() + 1000);
      const first = await rotate();
      // Within the window, the set is the one read before the rotation.
      expect(await kids()).toEqual(before);
      // A token this server signs with the new key brings it into the set.
      const tokens = await codeFlow({ scope: "openid olliefms:trips:read" });
      expect(decodeProtectedHeader(tokens.access_token).kid).toBe(first);
      expect(await kids()).toContain(first);
      // A rotation nobody has signed with yet shows once the window has passed.
      vi.setSystemTime(Date.now() + 1000);
      const second = await rotate();
      expect(await kids()).not.toContain(second);
      vi.setSystemTime(Date.now() + 5000);
      expect(await kids()).toEqual([second, first, ...before]);
    } finally {
      vi.useRealTimers();
    }
  });
});
