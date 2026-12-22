import type { Config } from "../config.js";
import { type BuiltinAccounts, tenantConfig, trustedProxySet } from "../core/auth/public.js";
import type { Db } from "../db/client.js";
import { mountIdpClients } from "./admin/clients.js";
import { mountIdpUsers } from "./admin/users.js";
import { entitlementOf } from "./authority.js";
import { type AuthServer, perTenantAuthServer } from "./authServer.js";
import { bootstrapOwner } from "./bootstrap.js";
import { loadLogo } from "./branding.js";
import { builtinUserCommands } from "./cli/builtin.js";
import { applyClientsFile, readClientsFile } from "./clientsFile.js";
import { mountUserCredentials } from "./credentials.js";
import { mountRegistration, narrowDynamicClients } from "./dcr.js";
import { checkSigningKey, publishedKeys } from "./keys.js";
import { idpLimitedRoutes } from "./limits.js";
import { mountLinkPages } from "./linkPages.js";
import { IDP_CORS_PATHS, mountAuthorizationServer } from "./oauthRoutes.js";
import { ownerGuard, ownersWithoutPasskey } from "./ownerProtection.js";
import { mountIdpPages } from "./pages.js";

// The built-in identity provider. A composition root (src/boot.ts, src/cli/run.ts)
// imports this module dynamically, and only when OIDC_ISSUER is unset; nothing
// in the core imports it. It owns better-auth, the local users, passwords,
// passkeys, roles and their scope bundles, the sign-in limiter and the built-in
// CLI commands. Its only sign-in is the authorization server at /idp: no
// session is a /v1 credential.

// authServer defaults to the authorization server (better-auth at /idp) on db.
// Tests and the OpenAPI script pass their own.
export function createBuiltinAccounts(options: {
  db: Db;
  config: Config;
  authServer?: AuthServer;
}): BuiltinAccounts {
  const { db } = options;
  // Each tenant's addresses and issuer (src/tenancy/urls.ts).
  const config = tenantConfig(options.config);
  const idp = config.idp;
  if (!idp) throw new Error("the built-in identity provider needs built-in mode (OIDC_ISSUER unset)");
  // One authorization server per tenant address, made on first use in that
  // tenant (decision T18). A test's own server stands for every tenant.
  const authServer = options.authServer ?? perTenantAuthServer(db, config);
  const proxies = trustedProxySet(config.trustedProxies, config.trustedProxySecret);
  const deps = { db, config, proxies };
  // Read now, so a bad logo fails boot.
  const logo = loadLogo(idp);
  const branding = { instanceName: idp.instanceName, hasLogo: logo !== null };
  return {
    owners: ownerGuard,
    entitlement: (tx, principalId) => entitlementOf(tx, principalId, config.scopePrefix),
    issuer: {
      get issuer() {
        return builtinIssuer(config);
      },
      // Both: a token signed before IDP_SIGNING_ALG changed verifies until it expires.
      algorithms: ["RS256", "ES256"],
      loadKeys: () => publishedKeys(db, builtinIdp(config)),
    },
    prepareTenant: async () => {
      await checkSigningKey(authServer, config);
    },
    // At boot, after the migrations: the signing key (made on first boot), the
    // first owner IDP_BOOTSTRAP_OWNER_* names while there are no users, then
    // the clients IDP_CLIENTS_FILE declares. Any of them failing fails boot.
    prepare: async () => {
      await checkSigningKey(authServer, config);
      await bootstrapOwner(db, config);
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
    mountAccountRoutes: (app) => {
      mountUserCredentials(app, deps);
      mountIdpUsers(app, deps);
      mountIdpClients(app, deps, () => authServer.$context);
    },
    mountAuthorizationServer: (app) => {
      mountAuthorizationServer(app, { db, config, authServer, branding });
      mountRegistration(app, { db, config, ensureResource: () => authServer.$context });
      mountIdpPages(app, { db, config, authServer, proxies, branding, logo });
      mountLinkPages(app, { db, config, branding });
    },
    corsPaths: IDP_CORS_PATHS,
    limitedRoutes: idpLimitedRoutes(config, branding),
    capabilities: ["idp.builtin"],
  };
}

function builtinIdp(config: Config) {
  const idp = config.idp;
  if (!idp) throw new Error("the built-in identity provider needs built-in mode (OIDC_ISSUER unset)");
  return idp;
}
const builtinIssuer = (config: Config) => builtinIdp(config).issuer;

// What the CLI composition root registers in built-in mode.
export const builtinCli = { commands: builtinUserCommands, owners: ownerGuard };
