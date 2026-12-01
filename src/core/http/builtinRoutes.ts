import { declareRoute, type RouteAccess, type RouteAuth } from "../../policy/credentials.js";
import { SCOPE } from "../auth/scopes.js";

// Every route the built-in identity provider (src/idp) declares, declared here
// too, in both modes. External mode does not load the module, and its routes
// must still be known for what they are: a credential route or a known
// /v1/auth/ path answers 404 there, an open one falls through to 404 without
// asking for a caller, and nothing is provisioned on any of them. In built-in
// mode the module declares the same routes again, which changes nothing; a
// declaration that differed from one here would fail at load. A test checks
// that this list is exactly what the module mounts.
const PUBLIC = { kind: "public" } as const;
const AUTHENTICATED = { kind: "authenticated" } as const;

type BuiltinRoute = { method: string; path: string; access: RouteAccess; auth: RouteAuth };

export const BUILTIN_ROUTES: readonly BuiltinRoute[] = [
  { method: "POST", path: "/v1/auth/sign-in", access: "open", auth: PUBLIC },
  {
    method: "GET",
    path: "/v1/users/{id}/credentials",
    access: "open",
    auth: { kind: "scoped", scopes: [SCOPE.usersRead], orOwnSession: true },
  },
  {
    method: "DELETE",
    path: "/v1/users/{id}/credentials/{credId}",
    access: "credential",
    auth: { kind: "scoped", scopes: [SCOPE.usersWrite], orOwnSession: true },
  },
  // Forwarded to the module's own handler under /v1/auth/*.
  { method: "POST", path: "/v1/auth/sign-in/username", access: "open", auth: PUBLIC },
  { method: "POST", path: "/v1/auth/sign-in/email", access: "open", auth: PUBLIC },
  { method: "POST", path: "/v1/auth/sign-out", access: "open", auth: PUBLIC },
  { method: "GET", path: "/v1/auth/get-session", access: "open", auth: PUBLIC },
  {
    method: "GET",
    path: "/v1/auth/passkey/generate-register-options",
    access: "credential",
    auth: AUTHENTICATED,
  },
  { method: "POST", path: "/v1/auth/passkey/verify-registration", access: "credential", auth: AUTHENTICATED },
  { method: "GET", path: "/v1/auth/passkey/generate-authenticate-options", access: "open", auth: PUBLIC },
  { method: "POST", path: "/v1/auth/passkey/verify-authentication", access: "open", auth: PUBLIC },
  { method: "GET", path: "/v1/auth/passkey/list-user-passkeys", access: "credential", auth: AUTHENTICATED },
  { method: "POST", path: "/v1/auth/passkey/delete-passkey", access: "credential", auth: AUTHENTICATED },
  { method: "POST", path: "/v1/auth/passkey/update-passkey", access: "credential", auth: AUTHENTICATED },
  { method: "GET", path: "/v1/auth/ok", access: "open", auth: PUBLIC },
  { method: "GET", path: "/v1/auth/error", access: "open", auth: PUBLIC },
];

for (const route of BUILTIN_ROUTES) declareRoute(route.method, route.path, route.access, route.auth);
