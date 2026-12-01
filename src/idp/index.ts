import type { Config } from "../config.js";
import { type BuiltinAccounts, trustedProxySet } from "../core/auth/public.js";
import type { Db } from "../db/client.js";
import { mountIdpClients } from "./admin/clients.js";
import { mountIdpUsers } from "./admin/users.js";
import { entitlementOf, serviceScopes } from "./authority.js";
import { type AuthServer, createAuthServer } from "./authServer.js";
import { type Auth, createAuth } from "./betterAuth.js";
import { bootstrapOwner } from "./bootstrap.js";
import { loadLogo } from "./branding.js";
import { builtinUserCommands } from "./cli/builtin.js";
import { applyClientsFile, readClientsFile } from "./clientsFile.js";
import { mountUserCredentials } from "./credentials.js";
import { mountRegistration, narrowDynamicClients, REGISTER_PATH } from "./dcr.js";
import { checkSigningKey, publishedKeys } from "./keys.js";
import { mountLinkPages } from "./linkPages.js";
import { IDP_CORS_PATHS, mountAuthorizationServer } from "./oauthRoutes.js";
import { ownerGuard, ownersWithoutPasskey } from "./ownerProtection.js";
import { mountIdpPages } from "./pages.js";
import { FORWARDED_AUTH_ROUTES, mountForwardedAuth } from "./routes.js";
import { inactiveSession, resolveSession, sessionLive } from "./session.js";
import { signInHandler, signInRoute } from "./signIn.js";

// The built-in identity provider. A composition root (src/boot.ts, src/cli/run.ts)
// imports this module dynamically, and only when OIDC_ISSUER is unset; nothing
// in the core imports it. It owns better-auth, the local users, passwords,
// passkeys, roles and their scope bundles, the sign-in limiter and the built-in
// CLI commands.

// auth and authServer default to better-auth instances on db: the legacy one at
// /v1/auth and the authorization server at /idp. Tests and the OpenAPI script
// pass their own.
export function createBuiltinAccounts(options: {
  db: Db;
  config: Config;
  auth?: Auth;
  authServer?: AuthServer;
}): BuiltinAccounts {
  const { db, config } = options;
  const idp = config.idp;
  if (!idp) throw new Error("the built-in identity provider needs built-in mode (OIDC_ISSUER unset)");
  const auth = options.auth ?? createAuth(db, config);
  const authServer = options.authServer ?? createAuthServer(db, config);
  const proxies = trustedProxySet(config.trustedProxies);
  const deps = { db, auth, config, proxies };
  // Read now, so a bad logo fails boot.
  const logo = loadLogo(idp);
  const branding = { instanceName: idp.instanceName, hasLogo: logo !== null };
  return {
    owners: ownerGuard,
    entitlement: (tx, principalId) => entitlementOf(tx, principalId, config.scopePrefix),
    serviceScopes: (tx, clientId) => serviceScopes(tx, clientId, config.scopePrefix),
    issuer: {
      issuer: idp.issuer,
      // Both: a token signed before IDP_SIGNING_ALG changed verifies until it expires.
      algorithms: ["RS256", "ES256"],
      loadKeys: () => publishedKeys(db, idp),
    },
    // At boot, after the migrations: the signing key (made on first boot), the
    // first owner IDP_BOOTSTRAP_OWNER_* names while there are no users, then
    // the clients IDP_CLIENTS_FILE declares. Any of them failing fails boot.
    prepare: async () => {
      await checkSigningKey(authServer, config);
      await bootstrapOwner(db, config);
      if (config.trustedProxies.length === 0) {
        console.warn(
          "TRUSTED_PROXIES is empty: X-Forwarded-For is ignored and the sign-in limiter keys on each " +
            "connection's own address. Behind a proxy on loopback that means the identifier alone (no " +
            "client network), so a stranger's failures delay the owner; behind any other proxy every " +
            "client shares the proxy's network. List the proxy's address in TRUSTED_PROXIES.",
        );
      }
      if (!config.authLocalSignIn && (await ownersWithoutPasskey(db)) > 0) {
        console.warn(
          "AUTH_LOCAL_SIGNIN is false and an active owner has no passkey: that owner cannot sign in " +
            "at the authorization server. Register a passkey, or turn password sign-in back on.",
        );
      }
      if (idp.clientsFile) {
        const seeded = await applyClientsFile(
          db,
          config,
          readClientsFile(idp.clientsFile, config.scopePrefix),
        );
        console.log(
          `IDP_CLIENTS_FILE: ${seeded.created.length} client(s) created, ${seeded.changed.length} updated`,
        );
      }
      if (idp.dcr) {
        const narrowed = await narrowDynamicClients(db, config);
        if (narrowed > 0) console.log(`IDP_DCR_SCOPES: ${narrowed} dynamic client(s) narrowed`);
      }
    },
    resolveSession: (headers, driverProfileIdFor) => resolveSession(db, auth, headers, driverProfileIdFor),
    sessionLive: (principal) => sessionLive(db, principal),
    inactiveSession: (headers) => inactiveSession(db, auth, headers),
    mountSignIn: (app) => {
      app.openapi(signInRoute, signInHandler(deps));
    },
    mountAccountRoutes: (app) => {
      mountUserCredentials(app, deps);
      mountIdpUsers(app, deps);
      mountIdpClients(app, deps, () => authServer.$context);
      mountForwardedAuth(app, deps);
    },
    mountAuthorizationServer: (app) => {
      mountAuthorizationServer(app, { db, config, authServer, branding });
      mountRegistration(app, { db, config, ensureResource: () => authServer.$context });
      mountIdpPages(app, { db, config, authServer, proxies, branding, logo });
      mountLinkPages(app, { db, config, branding });
    },
    corsPaths: IDP_CORS_PATHS,
    limitedRoutes: idp.dcr
      ? [{ method: "POST", path: REGISTER_PATH, limitClass: "register", accepts: "application/json" }]
      : [],
    forwardedRoutes: FORWARDED_AUTH_ROUTES,
    // better-auth hands a new session token back in this header.
    exposeHeaders: ["set-auth-token"],
    capabilities: ["idp.builtin"],
  };
}

// What the CLI composition root registers in built-in mode.
export const builtinCli = { commands: builtinUserCommands, owners: ownerGuard };
