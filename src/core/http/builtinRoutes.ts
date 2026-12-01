import { declareRoute, type RouteAccess, type RouteAuth } from "../../policy/credentials.js";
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

type BuiltinRoute = { method: string; path: string; access: RouteAccess; auth: RouteAuth };

export const BUILTIN_ROUTES: readonly BuiltinRoute[] = [
  // A user's credentials (src/idp/credentials.ts).
  { method: "GET", path: "/v1/users/{id}/credentials", access: "open", auth: USERS_READ },
  { method: "DELETE", path: "/v1/users/{id}/credentials/{credId}", access: "open", auth: USERS_WRITE },
  // The admin API's users (src/idp/admin/users.ts). The handlers refuse devices.
  { method: "GET", path: "/v1/idp/users", access: "open", auth: USERS_READ },
  { method: "GET", path: "/v1/idp/users/{id}", access: "open", auth: USERS_READ },
  { method: "POST", path: "/v1/idp/users", access: "open", auth: USERS_WRITE },
  { method: "POST", path: "/v1/idp/users/{id}/disable", access: "open", auth: USERS_WRITE },
  { method: "POST", path: "/v1/idp/users/{id}/enable", access: "open", auth: USERS_WRITE },
  { method: "PUT", path: "/v1/idp/users/{id}/roles", access: "open", auth: USERS_WRITE },
  { method: "PUT", path: "/v1/idp/users/{id}/scopes", access: "open", auth: USERS_WRITE },
  { method: "POST", path: "/v1/idp/users/{id}/password", access: "open", auth: USERS_WRITE },
  { method: "POST", path: "/v1/idp/users/{id}/links", access: "open", auth: USERS_WRITE },
  // The admin API's clients (src/idp/admin/clients.ts).
  { method: "GET", path: "/v1/idp/clients", access: "open", auth: SYSTEM_ADMIN },
  { method: "GET", path: "/v1/idp/clients/{clientId}", access: "open", auth: SYSTEM_ADMIN },
  { method: "POST", path: "/v1/idp/clients", access: "open", auth: SYSTEM_ADMIN },
  { method: "POST", path: "/v1/idp/clients/{clientId}/disable", access: "open", auth: SYSTEM_ADMIN },
  { method: "POST", path: "/v1/idp/clients/{clientId}/enable", access: "open", auth: SYSTEM_ADMIN },
  { method: "POST", path: "/v1/idp/clients/{clientId}/rotate-secret", access: "open", auth: SYSTEM_ADMIN },
  { method: "DELETE", path: "/v1/idp/clients/{clientId}", access: "open", auth: SYSTEM_ADMIN },
];

for (const route of BUILTIN_ROUTES) declareRoute(route.method, route.path, route.access, route.auth);
