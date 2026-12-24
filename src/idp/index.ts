import type { Config } from "../config.js";
import { type BuiltinAccounts, tenantConfig, tenantSlug, trustedProxySet } from "../core/auth/public.js";
import type { Db } from "../db/client.js";
import type { DocumentFetcher } from "../http/publicDocument.js";
import { mountIdpClients } from "./admin/clients.js";
import { mountCompanySignIn } from "./admin/companySignIn.js";
import { mountIdpUsers } from "./admin/users.js";
import { entitlementOf } from "./authority.js";
import { type AuthServer, perTenantAuthServer } from "./authServer.js";
import { bootstrapOwner } from "./bootstrap.js";
import { loadLogo } from "./branding.js";
import { builtinUserCommands } from "./cli/builtin.js";
import { metadataClients, syncMetadataScopes } from "./clientMetadata.js";
import { clientNames, connectedPrograms } from "./clientNames.js";
import { linkClients } from "./clients.js";
import {
  applyClientsFile,
  ClientsFileProblem,
  readClientsFile,
  readTenantClientsFile,
} from "./clientsFile.js";
import { companyShown } from "./company.js";
import { mountCompanyApps } from "./companySignIn/appsRoute.js";
import { type ProviderFetch, Providers, providerFetch } from "./companySignIn/oidc.js";
import { mountUserCredentials } from "./credentials.js";
import { mountRegistration, narrowDynamicClients } from "./dcr.js";
import { mountDemoPages, visitorAccounts } from "./demo.js";
import type { Branding } from "./html.js";
import { adviceForKey, checkSigningKey, publishedKeys } from "./keys.js";
import { idpLimitedRoutes } from "./limits.js";
import { mountLinkPages } from "./linkPages.js";
import { IDP_CORS_PATHS, mountAuthorizationServer } from "./oauthRoutes.js";
import { inviteOwner } from "./ownerInvitation.js";
import { ownerAddresses, ownerGuard, ownersWithoutPasskey } from "./ownerProtection.js";
import { mountIdpPages } from "./pages.js";

// The built-in identity provider. A composition root (src/boot.ts, src/cli/run.ts)
// imports this module dynamically, and only when OIDC_ISSUER is unset; nothing
// in the core imports it. It owns better-auth, the local users, passwords,
// passkeys, roles and their scope bundles, the sign-in limiter and the built-in
// CLI commands. Its only sign-in is the authorization server at /idp: no
// session is a /v1 credential.

// authServer defaults to the authorization server (better-auth at /idp) on db.
// Tests and the OpenAPI script pass their own. fetchDocument: how a client
// metadata document is fetched (IDP_CIMD); tests give their own.
export function createBuiltinAccounts(options: {
  db: Db;
  config: Config;
  authServer?: AuthServer;
  fetchDocument?: DocumentFetcher;
  // How companies' own sign-in servers are asked; tests give their own.
  fetchProvider?: ProviderFetch;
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
  // Too, and for the same reason. Only a tenant other than the default one uses it.
  const tenantClients = idp.tenantClientsFile
    ? readTenantClientsFile(idp.tenantClientsFile, config.scopePrefix)
    : null;
  const branding: Branding = {
    instanceName: idp.instanceName,
    hasLogo: logo !== null,
    get company() {
      return companyShown();
    },
    get apps() {
      return { office: config.officeAppUrl, driver: config.driverAppUrl };
    },
  };
  const documents = metadataClients({
    db,
    config,
    ensureResource: () => authServer.$context,
    ...(options.fetchDocument ? { fetcher: options.fetchDocument } : {}),
  });
  const providers = new Providers(options.fetchProvider ?? providerFetch(() => idp.companySignInCidrs));
  // After PUBLIC_BASE_URL, API_RESOURCE or the tenant's address changed.
  const followAddress = async () => {
    const linked = await linkClients(db, config.apiResource);
    if (linked > 0) {
      console.log(
        `the API's address is now ${config.apiResource}: ${linked} client(s) may ask for it. ` +
          "Sign-ins and tokens from the old address do not carry over (docs/operations/changing-address.md)",
      );
    }
  };
  // The tenant's own copies of the clients IDP_TENANT_CLIENTS_FILE declares. A
  // client id the tenant already uses for something else is the tenant's to sort
  // out, and must not take it offline: logged, and the rest of it works.
  const seedTenantClients = async () => {
    if (!tenantClients) return;
    const slug = tenantSlug();
    try {
      const seeded = await applyClientsFile(
        db,
        config,
        tenantClients({ slug, baseUrl: config.publicBaseUrl.replace(/\/$/, "") }),
      );
      if (seeded.created.length + seeded.changed.length > 0) {
        console.log(
          `IDP_TENANT_CLIENTS_FILE: ${slug}: ${seeded.created.length} client(s) created, ` +
            `${seeded.changed.length} updated`,
        );
      }
    } catch (err) {
      if (!(err instanceof ClientsFileProblem)) throw err;
      console.error(`IDP_TENANT_CLIENTS_FILE: nothing applied to ${slug}: ${err.message}`);
    }
  };
  // Clients nobody registered, brought in line with what the settings now let
  // such a client ask for.
  const syncStrangers = async () => {
    const narrowed = await narrowDynamicClients(db, config);
    if (narrowed > 0) console.log(`IDP_DCR_SCOPES: ${narrowed} dynamic client(s) narrowed`);
    const synced = await syncMetadataScopes(db, config);
    if (synced > 0) console.log(`IDP_CIMD_SCOPES: ${synced} metadata client(s) changed`);
  };
  const prepareTenant = async () => {
    await checkSigningKey(authServer, config);
    await followAddress();
    await seedTenantClients();
    await syncStrangers();
  };
  const accounts = visitorAccounts(config, prepareTenant);
  return {
    visitorAccounts: accounts,
    owners: ownerGuard,
    entitlement: (tx, principalId) => entitlementOf(tx, principalId, config.scopePrefix),
    ownerAddresses,
    clientNames: (clientIds) => clientNames(db, clientIds),
    connectedPrograms,
    issuer: {
      get issuer() {
        return builtinIssuer(config);
      },
      // Both: a token signed before IDP_SIGNING_ALG changed verifies until it expires.
      algorithms: ["RS256", "ES256"],
      loadKeys: () => publishedKeys(db, builtinIdp(config)),
    },
    prepareTenant,
    inviteOwner: (tx, input) => inviteOwner(tx, config, input),
    // At boot, after the migrations: the signing key (made on first boot), the
    // first owner IDP_BOOTSTRAP_OWNER_* names while there are no users, then
    // the clients IDP_CLIENTS_FILE declares. Any of them failing fails boot.
    prepare: async () => {
      const { kid } = await checkSigningKey(authServer, config);
      const advice = await adviceForKey(db, kid);
      if (advice) console.warn(advice);
      await followAddress();
      await bootstrapOwner(db, config);
      if (!config.authLocalSignIn && (await ownersWithoutPasskey(db)) > 0) {
        console.warn(
          "AUTH_LOCAL_SIGNIN is false and an active owner has no passkey: that owner cannot sign in " +
            "at the authorization server. Register a passkey, or turn password sign-in back on.",
        );
      }
      // As written: one with {tenant} reads as none for the default company.
      if (!options.config.officeAppUrl) {
        console.log(
          "OFFICE_APP_URL is unset: after someone sets a password, the page can't link to the office app. " +
            "Set it to the app's address",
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
      await syncStrangers();
    },
    mountAccountRoutes: (app) => {
      mountUserCredentials(app, deps);
      mountIdpUsers(app, deps);
      mountIdpClients(app, deps, () => authServer.$context);
      mountCompanySignIn(app, deps, providers);
      mountCompanyApps(app, deps);
    },
    mountAuthorizationServer: (app) => {
      mountAuthorizationServer(app, { db, config, authServer, branding, documents });
      mountRegistration(app, { db, config, ensureResource: () => authServer.$context });
      const { demoSignIn } = mountIdpPages(app, {
        db,
        config,
        authServer,
        proxies,
        branding,
        logo,
        providers,
      });
      mountDemoPages(app, { db, config, branding, proxies, signIn: demoSignIn });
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
