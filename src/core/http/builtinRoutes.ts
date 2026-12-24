import { declareRoute, type RouteAuth } from "../../policy/credentials.js";
import { SCOPE } from "../auth/scopes.js";

// Every route the built-in identity provider (src/idp) declares, declared here
// too, in both modes. External mode does not load the module, and its routes
// must still be known for what they are: each falls through to 404 without
// asking for a caller, and nothing is provisioned on any of them. In built-in
// mode the module declares the same routes again, which changes nothing; a
// declaration that differed from one here would fail at load. A test checks
// that this list is exactly what the module mounts.
const USERS_READ = { kind: "scoped", scopes: [SCOPE.usersRead] } as const;
const USERS_WRITE = { kind: "scoped", scopes: [SCOPE.usersWrite] } as const;
const SYSTEM_ADMIN = { kind: "scoped", scopes: [SCOPE.systemAdmin] } as const;

type BuiltinRoute = { method: string; path: string; auth: RouteAuth };

export const BUILTIN_ROUTES: readonly BuiltinRoute[] = [
  // A user's credentials (src/idp/credentials.ts).
  { method: "GET", path: "/v1/users/{id}/credentials", auth: USERS_READ },
  { method: "DELETE", path: "/v1/users/{id}/credentials/{credId}", auth: USERS_WRITE },
  // The admin API's users (src/idp/admin/users.ts). The handlers refuse devices.
  { method: "GET", path: "/v1/idp/users", auth: USERS_READ },
  { method: "GET", path: "/v1/idp/users/{id}", auth: USERS_READ },
  { method: "POST", path: "/v1/idp/users", auth: USERS_WRITE },
  { method: "POST", path: "/v1/idp/users/{id}/disable", auth: USERS_WRITE },
  { method: "POST", path: "/v1/idp/users/{id}/enable", auth: USERS_WRITE },
  { method: "POST", path: "/v1/idp/users/{id}/sign-out", auth: USERS_WRITE },
  { method: "PUT", path: "/v1/idp/users/{id}/roles", auth: USERS_WRITE },
  { method: "PUT", path: "/v1/idp/users/{id}/scopes", auth: USERS_WRITE },
  { method: "POST", path: "/v1/idp/users/{id}/password", auth: USERS_WRITE },
  { method: "POST", path: "/v1/idp/users/{id}/links", auth: USERS_WRITE },
  // A user's own sign-out everywhere (src/me/routes.ts, decision ME5): only
  // the built-in identity provider keeps sessions to end.
  { method: "POST", path: "/v1/me/sign-out-everywhere", auth: { kind: "scoped", scopes: [SCOPE.meWrite] } },
  { method: "DELETE", path: "/v1/idp/users/{id}/company-sign-in", auth: USERS_WRITE },
  // The apps the company's own server listed (src/idp/companySignIn/appsRoute.ts).
  { method: "GET", path: "/v1/me/apps", auth: { kind: "scoped", scopes: [SCOPE.meRead] } },
  // The company's own sign-in server (src/idp/admin/companySignIn.ts).
  { method: "GET", path: "/v1/idp/company-sign-in", auth: SYSTEM_ADMIN },
  { method: "PUT", path: "/v1/idp/company-sign-in", auth: SYSTEM_ADMIN },
  { method: "DELETE", path: "/v1/idp/company-sign-in", auth: SYSTEM_ADMIN },
  // The admin API's clients (src/idp/admin/clients.ts).
  { method: "GET", path: "/v1/idp/clients", auth: SYSTEM_ADMIN },
  { method: "GET", path: "/v1/idp/clients/{clientId}", auth: SYSTEM_ADMIN },
  { method: "POST", path: "/v1/idp/clients", auth: SYSTEM_ADMIN },
  { method: "POST", path: "/v1/idp/clients/{clientId}/disable", auth: SYSTEM_ADMIN },
  { method: "POST", path: "/v1/idp/clients/{clientId}/enable", auth: SYSTEM_ADMIN },
  { method: "POST", path: "/v1/idp/clients/{clientId}/rotate-secret", auth: SYSTEM_ADMIN },
  { method: "DELETE", path: "/v1/idp/clients/{clientId}", auth: SYSTEM_ADMIN },
];

for (const route of BUILTIN_ROUTES) declareRoute(route.method, route.path, route.auth);
