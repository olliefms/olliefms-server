import type { Config } from "../config.js";
import type { BuiltinAccounts } from "../core/auth/public.js";
import type { Db } from "../db/client.js";
import { type Auth, createAuth } from "./betterAuth.js";
import { builtinUserCommands } from "./cli/builtin.js";
import { mountUserCredentials } from "./credentials.js";
import { ownerGuard } from "./ownerProtection.js";
import { FORWARDED_AUTH_ROUTES, mountForwardedAuth } from "./routes.js";
import { inactiveSession, resolveSession, sessionLive } from "./session.js";
import { signInHandler, signInRoute } from "./signIn.js";

// The built-in identity provider. A composition root (src/boot.ts, src/cli/run.ts)
// imports this module dynamically, and only when OIDC_ISSUER is unset; nothing
// in the core imports it. It owns better-auth, the local users, passwords,
// passkeys, roles and their scope bundles, the sign-in limiter and the built-in
// CLI commands.

// auth defaults to a better-auth instance on db. Tests and the OpenAPI script
// pass their own.
export function createBuiltinAccounts(options: { db: Db; config: Config; auth?: Auth }): BuiltinAccounts {
  const { db, config } = options;
  const auth = options.auth ?? createAuth(db, config);
  const deps = { db, auth, config };
  return {
    owners: ownerGuard,
    resolveSession: (headers, driverProfileIdFor) => resolveSession(db, auth, headers, driverProfileIdFor),
    sessionLive: (principal) => sessionLive(db, principal),
    inactiveSession: (headers) => inactiveSession(db, auth, headers),
    mountSignIn: (app) => {
      app.openapi(signInRoute, signInHandler(deps));
    },
    mountAccountRoutes: (app) => {
      mountUserCredentials(app, deps);
      mountForwardedAuth(app, deps);
    },
    forwardedRoutes: FORWARDED_AUTH_ROUTES,
    // better-auth hands a new session token back in this header.
    exposeHeaders: ["set-auth-token"],
    capabilities: [],
  };
}

// What the CLI composition root registers in built-in mode.
export const builtinCli = { commands: builtinUserCommands, owners: ownerGuard };
