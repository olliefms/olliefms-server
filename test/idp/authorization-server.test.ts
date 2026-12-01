import { signJWT } from "better-auth/plugins";
import { eq, ne } from "drizzle-orm";
import { decodeJwt, decodeProtectedHeader, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { setStatus } from "../../src/core/auth/directory.js";
import { oauthClient, oauthClientResource } from "../../src/db/schema/idp.js";
import { adminAudit, jwks } from "../../src/db/schema/index.js";
import { createAuthServer, jwtPluginOptions } from "../../src/idp/authServer.js";
import { registerClient } from "../../src/idp/clients.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { checkSigningKey } from "../../src/idp/keys.js";
import { AUTHORIZATION_SERVER_ROUTES } from "../../src/idp/oauthRoutes.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { cli, cliEnv } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";

// The built-in authorization server's surface: discovery and keys served, only
// the allow-listed endpoints reachable, and the core trusting the tokens it
// signs through the same verifier rules as an external issuer's. The flows
// themselves are in oauth-flows.test.ts.

const ORIGIN = "https://app.example.com";
const ISSUER = "http://localhost:3000/idp";
const RESOURCE = "http://localhost:3000";
const PASSWORD = "correct horse battery";
const TYPE = "https://olliefms.org/problems/";
const METADATA = `${RESOURCE}/.well-known/oauth-protected-resource`;

let t: TestApp;
let userId: string;
let otherId: string;

const authServer = () => {
  if (!t.authServer) throw new Error("built-in mode has an authorization server");
  return t.authServer;
};

// A token as the authorization server signs one: at+jwt, by its current key.
async function sign(
  payload: Record<string, unknown>,
  options: { typ?: string | null; config?: TestApp["config"] } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const ctx = { context: await authServer().$context } as unknown as Parameters<typeof signJWT>[0];
  const typ = options.typ === undefined ? "at+jwt" : options.typ;
  return signJWT(ctx, {
    options: jwtPluginOptions(options.config ?? t.config),
    payload: {
      iat: now,
      exp: now + 900,
      aud: [RESOURCE],
      client_id: "fleet-web",
      scope: "olliefms:trips:read olliefms:me:read openid offline_access",
      ...payload,
    },
    ...(typ === null ? {} : { header: { typ } }),
  });
}

// An app with a verifier that has read no keys yet.
const freshApp = () =>
  buildApp({
    db: t.db,
    builtin: createBuiltinAccounts({ db: t.db, config: t.config, auth: t.auth, authServer: authServer() }),
    config: t.config,
    version: "test",
    driverProfileIdFor: async () => null,
    eventBus: t.eventBus,
  });

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const me = (token: string) => t.app.request("/v1/me", { headers: bearer(token) });

beforeAll(async () => {
  t = await testApp({ CORS_ORIGINS: ORIGIN });
  userId = (await createUser(t, { username: "olive.owner", password: PASSWORD, roles: ["owner"] })).id;
  otherId = (await createUser(t, { username: "dan.driver", password: PASSWORD, roles: ["driver"] })).id;
  // The key the server signs with, made as boot makes it.
  await checkSigningKey(authServer(), t.config);
});
afterAll(async () => {
  await t.stop();
});

describe("discovery", () => {
  it("serves one filtered document at both well-known paths", async () => {
    const oidc = await t.app.request("/idp/.well-known/openid-configuration");
    const rfc8414 = await t.app.request("/.well-known/oauth-authorization-server/idp");
    expect(oidc.status).toBe(200);
    expect(rfc8414.status).toBe(200);
    expect(oidc.headers.get("cache-control")).toBe("public, max-age=300");
    const doc = (await oidc.json()) as Record<string, unknown>;
    expect(await rfc8414.json()).toEqual(doc);
    expect(Object.keys(doc).sort()).toEqual(
      [
        "issuer",
        "authorization_endpoint",
        "token_endpoint",
        "userinfo_endpoint",
        "jwks_uri",
        "revocation_endpoint",
        "end_session_endpoint",
        "scopes_supported",
        "claims_supported",
        "response_types_supported",
        "response_modes_supported",
        "grant_types_supported",
        "subject_types_supported",
        "code_challenge_methods_supported",
        "authorization_response_iss_parameter_supported",
        "token_endpoint_auth_methods_supported",
        "revocation_endpoint_auth_methods_supported",
        "id_token_signing_alg_values_supported",
        "prompt_values_supported",
        "claims_parameter_supported",
        "request_parameter_supported",
        "request_uri_parameter_supported",
      ].sort(),
    );
    expect(doc).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/oauth2/authorize`,
      token_endpoint: `${ISSUER}/oauth2/token`,
      jwks_uri: `${ISSUER}/jwks`,
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
      // No client may use client_credentials, so it is not offered.
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
      id_token_signing_alg_values_supported: ["RS256"],
      claims_parameter_supported: false,
      request_parameter_supported: false,
      request_uri_parameter_supported: false,
    });
    const scopes = doc.scopes_supported as string[];
    expect(scopes).toEqual(expect.arrayContaining(["openid", "offline_access", "olliefms:trips:read"]));
    expect(scopes.filter((s) => s.includes("*") || (s.includes(":") && !s.startsWith("olliefms:")))).toEqual(
      [],
    );
    // Nothing the server refuses or does not offer, and no placeholder address.
    expect(JSON.stringify(doc)).not.toMatch(
      /introspect|register|private_key_jwt|dpop|backchannel|\.invalid/i,
    );
  });

  it("offers client_credentials only while an enabled client may use it", async () => {
    const grants = async () =>
      (
        (await (await t.app.request("/idp/.well-known/openid-configuration")).json()) as Record<
          string,
          unknown
        >
      ).grant_types_supported;
    const made = await t.db.transaction((tx) =>
      registerClient(tx, RESOURCE, {
        name: "service",
        redirectUris: ["https://svc.example.com/cb"],
        postLogoutRedirectUris: [],
        authMethod: "client_secret_basic",
        scopes: null,
        firstParty: true,
      }),
    );
    expect(await grants()).toEqual(["authorization_code", "refresh_token"]);
    // As a later item will register a service account: the grant and its scopes.
    await t.db
      .update(oauthClient)
      .set({
        kind: "service",
        grantTypes: ["client_credentials"],
        clientCredentialsScopes: ["olliefms:trips:read"],
      })
      .where(eq(oauthClient.clientId, made.clientId));
    expect(await grants()).toEqual(["authorization_code", "refresh_token", "client_credentials"]);
    await t.db.update(oauthClient).set({ disabled: true }).where(eq(oauthClient.clientId, made.clientId));
    expect(await grants()).toEqual(["authorization_code", "refresh_token"]);
    await t.db.delete(oauthClientResource).where(eq(oauthClientResource.clientId, made.clientId));
    await t.db.delete(oauthClient).where(eq(oauthClient.clientId, made.clientId));
  });

  it("names the authorization server in the protected-resource metadata and the challenges", async () => {
    const res = await t.app.request("/.well-known/oauth-protected-resource");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ resource: RESOURCE, authorization_servers: [ISSUER] });
    const anonymous = await t.app.request("/v1/me");
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${METADATA}"`);
  });

  it("answers a listed origin, preflight included", async () => {
    for (const path of ["/idp/.well-known/openid-configuration", "/idp/jwks"]) {
      const pre = await t.app.request(path, {
        method: "OPTIONS",
        headers: { origin: ORIGIN, "access-control-request-method": "GET" },
      });
      expect(pre.status, path).toBe(204);
      expect(pre.headers.get("access-control-allow-origin")).toBe(ORIGIN);
      const res = await t.app.request(path, { headers: { origin: ORIGIN } });
      expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
      expect(res.headers.get("access-control-allow-credentials")).toBeNull();
      const other = await t.app.request(path, { headers: { origin: "https://evil.example.com" } });
      expect(other.headers.get("access-control-allow-origin")).toBeNull();
    }
  });
});

describe("the key set", () => {
  it("publishes the public half of the signing key only", async () => {
    const res = await t.app.request("/idp/jwks");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const { keys } = (await res.json()) as { keys: Array<Record<string, unknown>> };
    expect(keys).toHaveLength(1);
    const [key] = keys;
    expect(key).toMatchObject({ kty: "RSA", alg: "RS256", use: "sig" });
    expect(Object.keys(key ?? {}).sort()).toEqual(["alg", "e", "kid", "kty", "n", "use"]);
  });
});

describe("every other endpoint", () => {
  // Each path the authorization server's better-auth instance registers.
  const PATHS = [
    "/admin/oauth2/resources/x",
    "/admin/oauth2/resources/x/clients/y",
    "/.well-known/oauth-authorization-server",
    "/account-info",
    "/admin/oauth2/resources",
    "/delete-user/callback",
    "/error",
    "/list-accounts",
    "/list-sessions",
    "/oauth2/get-client",
    "/oauth2/get-clients",
    "/oauth2/get-consent",
    "/oauth2/get-consents",
    "/oauth2/public-client",
    "/ok",
    "/reset-password/x",
    "/token",
    "/verify-email",
    "/callback/x",
    "/get-session",
    "/oauth2/authorize",
    "/oauth2/end-session",
    "/oauth2/userinfo",
    "/admin/oauth2/update-client",
    "/admin/oauth2/create-client",
    "/change-email",
    "/change-password",
    "/delete-user",
    "/get-access-token",
    "/link-social",
    "/oauth2/client/rotate-keys",
    "/oauth2/client/rotate-secret",
    "/oauth2/consent",
    "/oauth2/continue",
    "/oauth2/create-client",
    "/oauth2/delete-client",
    "/oauth2/delete-consent",
    "/oauth2/end-session/confirm",
    "/oauth2/introspect",
    "/oauth2/public-client-prelogin",
    "/oauth2/register",
    "/oauth2/revoke",
    "/oauth2/token",
    "/oauth2/update-client",
    "/oauth2/update-consent",
    "/refresh-token",
    "/request-password-reset",
    "/reset-password",
    "/revoke-other-sessions",
    "/revoke-session",
    "/revoke-sessions",
    "/send-verification-email",
    "/sign-in/email",
    "/sign-in/social",
    "/sign-out",
    "/sign-up/email",
    "/unlink-account",
    "/update-session",
    "/update-user",
    "/verify-password",
  ];

  // Mounted, and forwarded to the plugin after the server's own checks.
  const mounted = new Set(AUTHORIZATION_SERVER_ROUTES.map((r) => `${r.method} ${r.path}`));
  const isMounted = (method: string, path: string) =>
    mounted.has(`${method} /idp${path}`) || (method === "HEAD" && mounted.has(`GET /idp${path}`));

  it("is 404 under /idp, whoever asks, and never reaches better-auth", async () => {
    const handler = vi.spyOn(authServer(), "handler");
    const session = await t.app.request("/v1/auth/sign-in", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "olive.owner", password: PASSWORD }),
    });
    const { token } = (await session.json()) as { token: string };
    const callers = [{}, bearer(token), bearer(await sign({ sub: userId }))];
    try {
      for (const path of PATHS) {
        for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]) {
          if (isMounted(method, path)) continue;
          for (const headers of callers) {
            const res = await t.app.request(`/idp${path}`, {
              method,
              headers: { "content-type": "application/json", origin: RESOURCE, ...headers },
              ...(method === "GET" || method === "HEAD" ? {} : { body: "{}" }),
            });
            expect(res.status, `${method} /idp${path}`).toBe(404);
          }
        }
      }
      for (const path of ["/.well-known/openid-configuration", "/.well-known/oauth-authorization-server"]) {
        expect((await t.app.request(path)).status, path).toBe(404);
      }
      expect(handler).not.toHaveBeenCalled();
    } finally {
      handler.mockRestore();
    }
  });
});

describe("an access token from the built-in issuer", () => {
  it("is a token principal of the account, shown with IDP_ISSUER", async () => {
    const res = await me(await sign({ sub: userId }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: userId,
      username: "olive.owner",
      kind: "user",
      // Catalog scopes only, with the prefix; openid and offline_access are dropped.
      scopes: ["olliefms:me:read", "olliefms:trips:read"],
      scopedDown: false,
      issuer: ISSUER,
    });
  });

  it("carries what the token holds and nothing the account's roles add", async () => {
    const res = await me(await sign({ sub: otherId, scope: "olliefms:system:admin" }));
    expect(res.status).toBe(200);
    // A driver's account: the token is the only authority, as with any issuer.
    expect(((await res.json()) as { scopes: string[] }).scopes).toEqual(["olliefms:system:admin"]);
  });

  it.each([
    ["another audience", { aud: [`${RESOURCE}/other`] }, "wrong audience"],
    ["the issuer as audience", { aud: ISSUER }, "wrong audience"],
    ["no client (an ID token's shape)", { client_id: undefined }, "missing client"],
    ["no scope claim", { scope: undefined }, "no scope claim"],
    ["an expired token", { iat: 1, exp: 2 }, "token expired"],
    ["another issuer", { iss: "https://id.example.com" }, "wrong issuer"],
    ["a trailing slash on the issuer", { iss: `${ISSUER}/` }, "wrong issuer"],
  ])("refuses %s with 401 invalid_token", async (_, claims, reason) => {
    const res = await me(await sign({ sub: userId, ...claims }));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer error="invalid_token", error_description="${reason}", resource_metadata="${METADATA}"`,
    );
    expect(await res.json()).toMatchObject({ type: `${TYPE}invalid_token` });
  });

  it("allows 60 s of clock skew on exp and nbf, and no more", async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const [claims, status] of [
      [{ iat: now - 930, exp: now - 30 }, 200],
      [{ iat: now - 990, exp: now - 90 }, 401],
      [{ nbf: now + 30 }, 200],
      [{ nbf: now + 90 }, 401],
    ] as const) {
      const res = await me(await sign({ sub: userId, ...claims }));
      expect(res.status, JSON.stringify(claims)).toBe(status);
    }
  });

  it("refuses a tampered payload, alg none, and HS256 keyed with the public key", async () => {
    const good = await sign({ sub: userId });
    const [header, , signature] = good.split(".");
    const forged = Buffer.from(
      JSON.stringify({ ...decodeJwt(good), scope: "olliefms:system:admin" }),
    ).toString("base64url");
    expect((await me(`${header}.${forged}.${signature}`)).status).toBe(401);
    const { kid } = decodeProtectedHeader(good);
    const none = Buffer.from(JSON.stringify({ alg: "none", typ: "at+jwt", kid })).toString("base64url");
    expect((await me(`${none}.${good.split(".")[1]}.`)).status).toBe(401);
    // The classic confusion: the RSA public key (its modulus) as an HMAC secret.
    const { keys } = (await (await t.app.request("/idp/jwks")).json()) as { keys: Array<{ n: string }> };
    const secret = Buffer.from(keys[0]?.n ?? "", "base64url");
    const hs = await new SignJWT(decodeJwt(good))
      .setProtectedHeader({ alg: "HS256", typ: "at+jwt", kid: kid ?? "" })
      .sign(secret);
    expect((await me(hs)).status).toBe(401);
  });

  it("refuses a token that is not at+jwt", async () => {
    for (const typ of [null, "JWT", "id+jwt"]) {
      const res = await me(await sign({ sub: userId }, { typ }));
      expect(res.status, String(typ)).toBe(401);
    }
  });

  it("refuses a subject with no principal, and never makes one", async () => {
    const res = await me(await sign({ sub: "01900000-0000-7000-8000-000000000000" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ type: `${TYPE}principal_not_provisioned` });
  });

  it("stops at once when the principal is disabled", async () => {
    const token = await sign({ sub: otherId });
    expect((await me(token)).status).toBe(200);
    await setStatus(t.db, otherId, "disabled");
    try {
      const res = await me(token);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ type: `${TYPE}principal_disabled` });
    } finally {
      await setStatus(t.db, otherId, "active");
    }
  });

  it("never reaches the legacy better-auth instance, and manages no credential", async () => {
    const getSession = vi.spyOn(t.auth.api, "getSession");
    const handler = vi.spyOn(t.auth, "handler");
    const token = await sign({ sub: userId, scope: "olliefms:users:write olliefms:users:read" });
    try {
      for (const [method, path] of [
        ["GET", "/v1/auth/get-session"],
        ["POST", "/v1/auth/sign-out"],
        ["GET", "/v1/auth/passkey/list-user-passkeys"],
        ["DELETE", `/v1/users/${userId}/credentials/01900000-0000-7000-8000-000000000000`],
      ] as const) {
        const res = await t.app.request(path, { method, headers: { ...bearer(token), origin: RESOURCE } });
        expect(res.status, `${method} ${path}`).toBe(403);
      }
      expect(getSession).not.toHaveBeenCalled();
      expect(handler).not.toHaveBeenCalled();
    } finally {
      getSession.mockRestore();
      handler.mockRestore();
    }
  });
});

describe("signing keys", () => {
  it("keeps a token signed before a rotation valid, and trusts the new key at once", async () => {
    const before = await sign({ sub: userId });
    const rotated = await cli(t, ["idp", "key", "rotate", "--json"]);
    expect(rotated.code).toBe(0);
    const out = JSON.parse(rotated.stdout) as { kid: string; alg: string; retired: string[] };
    expect(out.alg).toBe("RS256");
    expect(out.retired).toHaveLength(1);
    const after = await sign({ sub: userId });
    expect(after.split(".")[0]).not.toBe(before.split(".")[0]);
    expect((await me(after)).status).toBe(200);
    expect((await me(before)).status).toBe(200);
    // From an app whose key set endpoint has read nothing yet: this one may
    // serve the set it read a few seconds ago (oauth-flows.test.ts).
    const { keys } = (await (await freshApp().request("/idp/jwks")).json()) as {
      keys: Array<{ kid: string }>;
    };
    expect(keys.map((k) => k.kid)).toEqual([out.kid, ...out.retired]);
    const [audit] = await t.db.select().from(adminAudit).where(eq(adminAudit.command, "idp key rotate"));
    expect(audit).toMatchObject({ result: "ok", target: out.kid });
    expect(audit?.detail).toEqual({ kid: out.kid, alg: "RS256", retired: out.retired });
    expect(JSON.stringify(audit)).not.toMatch(/privateKey|"d":/);

    // Once the grace period has passed, the retired key is gone, for a fresh verifier.
    await t.db
      .update(jwks)
      .set({ expiresAt: new Date(Date.now() - 24 * 60 * 60 * 1000) })
      .where(ne(jwks.id, out.kid));
    const fresh = freshApp();
    const res = await fresh.request("/v1/me", { headers: bearer(before) });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain('error_description="unknown signing key"');
    expect((await fresh.request("/v1/me", { headers: bearer(after) })).status).toBe(200);
  });

  it("refuses to boot on another IDP_SIGNING_ALG or AUTH_SECRET until a rotation", async () => {
    const es256 = loadConfig(cliEnv(t.url, { IDP_SIGNING_ALG: "ES256" }));
    await expect(checkSigningKey(createAuthServer(t.db, es256, { quiet: true }), es256)).rejects.toThrow(
      /IDP_SIGNING_ALG is ES256 .* idp key rotate/,
    );
    const secret = loadConfig(cliEnv(t.url, { AUTH_SECRET: "u".repeat(40) }));
    await expect(checkSigningKey(createAuthServer(t.db, secret, { quiet: true }), secret)).rejects.toThrow(
      /AUTH_SECRET .* idp key rotate/,
    );
    const rotated = await cli(t, ["idp", "key", "rotate"], { env: { IDP_SIGNING_ALG: "ES256" } });
    expect(rotated.code).toBe(0);
    expect(rotated.stdout).toMatch(/new signing key .* \(ES256\)/);
    await expect(
      checkSigningKey(createAuthServer(t.db, es256, { quiet: true }), es256),
    ).resolves.toHaveProperty("kid");
    // A token signed with the ES256 key verifies too.
    const token = await sign({ sub: userId }, { config: es256 });
    expect(JSON.parse(Buffer.from(token.split(".")[0] ?? "", "base64url").toString())).toMatchObject({
      alg: "ES256",
      typ: "at+jwt",
    });
    expect((await freshApp().request("/v1/me", { headers: bearer(token) })).status).toBe(200);
  });
});
