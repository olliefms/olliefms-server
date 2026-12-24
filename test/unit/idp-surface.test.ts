import { describe, expect, it } from "vitest";
import {
  createAuthServer,
  DISABLED_IDP_PATHS,
  IDP_ISSUANCE_PATHS,
  IDP_SIGN_IN_PATHS,
} from "../../src/idp/authServer.js";
import { AUTHORIZATION_SERVER_ROUTES, FORWARDED_IDP_PATHS } from "../../src/idp/oauthRoutes.js";
import { stubBuiltinConfig } from "../../src/idp/stubConfig.js";

// The authorization server's better-auth instance, constructed with nothing
// behind it: registering endpoints touches no database.
const config = { ...stubBuiltinConfig("olliefms:"), authSecret: "t".repeat(40) };
const server = createAuthServer(null as never, config, { quiet: true });

type Endpoint = {
  path?: string;
  options?: { method?: string | string[]; metadata?: { SERVER_ONLY?: boolean } };
};
const endpoints = (Object.values(server.api) as unknown as Endpoint[]).filter(
  (e): e is Endpoint & { path: string } => typeof e.path === "string",
);

// Every path the instance registers. A new one is a new way in if a route ever
// forwards it, so a person has to read it and add it here.
const REVIEWED = [
  "DELETE /admin/oauth2/resources/:identifier",
  "DELETE /admin/oauth2/resources/:identifier/clients/:client_id",
  "GET /.well-known/oauth-authorization-server",
  "GET /.well-known/openid-configuration",
  "GET /account-info",
  "GET /admin/oauth2/resources",
  "GET /admin/oauth2/resources/:identifier",
  "GET /delete-user/callback",
  "GET /error",
  "GET /jwks",
  "GET /list-accounts",
  "GET /list-sessions",
  "GET /oauth2/get-client",
  "GET /oauth2/get-clients",
  "GET /oauth2/get-consent",
  "GET /oauth2/get-consents",
  "GET /oauth2/public-client",
  "GET /ok",
  "GET /reset-password/:token",
  "GET /token",
  "GET /verify-email",
  "GET|POST /callback/:id",
  "GET|POST /get-session",
  "GET|POST /oauth2/authorize",
  "GET|POST /oauth2/end-session",
  "GET|POST /oauth2/userinfo",
  "PATCH /admin/oauth2/resources/:identifier",
  "PATCH /admin/oauth2/update-client",
  "POST /admin/oauth2/create-client",
  "POST /admin/oauth2/resources",
  "POST /admin/oauth2/resources/:identifier/clients/:client_id",
  "POST /change-email",
  "POST /change-password",
  "POST /delete-user",
  "POST /get-access-token",
  "POST /link-social",
  "POST /oauth2/client/rotate-keys",
  "POST /oauth2/client/rotate-secret",
  "POST /oauth2/consent",
  "POST /oauth2/continue",
  "POST /oauth2/create-client",
  "POST /oauth2/delete-client",
  "POST /oauth2/delete-consent",
  "POST /oauth2/end-session/confirm",
  "POST /oauth2/introspect",
  "POST /oauth2/public-client-prelogin",
  "POST /oauth2/register",
  "POST /oauth2/revoke",
  "POST /oauth2/token",
  "POST /oauth2/update-client",
  "POST /oauth2/update-consent",
  "POST /refresh-token",
  "POST /request-password-reset",
  "POST /reset-password",
  "POST /revoke-other-sessions",
  "POST /revoke-session",
  "POST /revoke-sessions",
  "POST /send-verification-email",
  "POST /sign-in/company",
  "POST /sign-in/demo",
  "POST /sign-in/email",
  "POST /sign-in/passkey",
  "POST /sign-in/passkey/options",
  "POST /sign-in/password",
  "POST /sign-in/social",
  "POST /sign-out",
  "POST /sign-up/email",
  "POST /unlink-account",
  "POST /update-session",
  "POST /update-user",
  "POST /verify-password",
];

describe("the authorization server's endpoint surface", () => {
  it("is exactly the reviewed list", () => {
    const registered = endpoints.map((e) => `${[e.options?.method].flat().join("|")} ${e.path}`).sort();
    expect(registered).toEqual([...REVIEWED].sort());
  });

  it("puts every path without a parameter in exactly one of the issuance, sign-in and disabled lists", () => {
    const paths = [...new Set(endpoints.map((e) => e.path))].filter((p) => !p.includes(":"));
    const lists = [
      new Set<string>(IDP_ISSUANCE_PATHS),
      new Set<string>(IDP_SIGN_IN_PATHS),
      new Set(DISABLED_IDP_PATHS),
    ];
    for (const path of paths) {
      expect(lists.filter((list) => list.has(path)).length, path).toBe(1);
    }
    expect([...lists.flatMap((list) => [...list])].filter((p) => !paths.includes(p))).toEqual([]);
  });

  it("forwards the issuance paths but consent from outside, and never a sign-in path", () => {
    // The app's routes under /idp/oauth2 are the ones forwarded to the plugin.
    // Consent and sign-in are called only by the pages, after their own checks.
    const forwarded = new Set(
      AUTHORIZATION_SERVER_ROUTES.filter((r) => r.path.startsWith("/idp/oauth2/")).map((r) =>
        r.path.slice("/idp".length),
      ),
    );
    expect([...forwarded].sort()).toEqual(IDP_ISSUANCE_PATHS.filter((p) => p !== "/oauth2/consent").sort());
    expect([...forwarded].sort()).toEqual([...FORWARDED_IDP_PATHS].sort());
    const mounted = new Set<string>(AUTHORIZATION_SERVER_ROUTES.map((r) => r.path));
    for (const path of IDP_SIGN_IN_PATHS) expect(mounted.has(`/idp${path}`), path).toBe(false);
  });

  it("disables them inside better-auth too", () => {
    expect(server.options.disabledPaths).toEqual(DISABLED_IDP_PATHS);
  });

  it("allows no dynamic registration and no client or resource administration", async () => {
    const plugin = server.options.plugins.find((p) => p.id === "oauth-provider") as unknown as {
      options: {
        allowDynamicClientRegistration?: boolean;
        allowUnauthenticatedClientRegistration?: boolean;
        clientPrivileges: (c: unknown) => unknown;
        resourcePrivileges: (c: unknown) => unknown;
        requestUriResolver?: unknown;
        pairwiseSecret?: unknown;
      };
    };
    expect(plugin.options.allowDynamicClientRegistration).toBe(false);
    expect(plugin.options.allowUnauthenticatedClientRegistration).toBe(false);
    for (const action of ["create", "read", "update", "delete", "list", "rotate"]) {
      expect(await plugin.options.clientPrivileges({ action })).toBe(false);
      expect(await plugin.options.resourcePrivileges({ action })).toBe(false);
    }
    expect(plugin.options.requestUriResolver).toBeUndefined();
    expect(plugin.options.pairwiseSecret).toBeUndefined();
  });

  it("never sets the jwt plugin's session token header, and gives it an audience that is not the API", () => {
    const plugin = server.options.plugins.find((p) => p.id === "jwt") as unknown as {
      options: { disableSettingJwtHeader?: boolean; jwt?: { audience?: string; issuer?: string } };
    };
    expect(plugin.options.disableSettingJwtHeader).toBe(true);
    expect(plugin.options.jwt?.issuer).toBe(config.idp?.issuer);
    expect(plugin.options.jwt?.audience).not.toBe(config.apiResource);
  });
});
