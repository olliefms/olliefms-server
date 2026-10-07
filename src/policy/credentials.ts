import type { Principal } from "../auth/principal.js";
import { ALLOW, type Allow, type Deny, deny } from "./types.js";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type CredentialRoute = { method: Method; path: string };

// Every route that mints or removes a credential. The router requires
// canManageCredentials for each of these. A request that matches
// credentialRouteShape but is not in this list is refused, so a new
// credential route does not run until it is registered here.
export const CREDENTIAL_ROUTES: readonly CredentialRoute[] = [
  { method: "POST", path: "/v1/auth/device-sessions" },
  { method: "POST", path: "/v1/users/:id/api-keys" },
  { method: "DELETE", path: "/v1/users/:id/api-keys/:keyId" },
  { method: "DELETE", path: "/v1/users/:id/credentials/:credId" },
  { method: "GET", path: "/v1/auth/passkey/generate-register-options" },
  { method: "POST", path: "/v1/auth/passkey/verify-registration" },
  { method: "POST", path: "/v1/auth/passkey/update-passkey" },
  { method: "POST", path: "/v1/auth/passkey/delete-passkey" },
];

// Passkey account routes. Update and delete are also credential routes.
// List is not a mint or a delete, but an inactive user must not use it.
export const PASSKEY_MANAGEMENT_SUBPATHS = [
  "passkey/list-user-passkeys",
  "passkey/delete-passkey",
  "passkey/update-passkey",
] as const;

// Shapes that mint or remove credentials. Wider than CREDENTIAL_ROUTES on
// purpose: a new passkey, api-key, device, or credential mutation that is
// not registered is refused.
const CREDENTIAL_SHAPES: ReadonlyArray<{ method: Method; pattern: RegExp }> = [
  { method: "POST", pattern: /^\/v1\/auth\/device-sessions(?:\/.*)?$/ },
  { method: "POST", pattern: /^\/v1\/users\/[^/]+\/api-keys(?:\/.*)?$/ },
  { method: "DELETE", pattern: /^\/v1\/users\/[^/]+\/api-keys\/[^/]+$/ },
  { method: "DELETE", pattern: /^\/v1\/users\/[^/]+\/credentials\/[^/]+$/ },
  {
    method: "GET",
    pattern: /^\/v1\/auth\/passkey\/(?!generate-authenticate-options$|list-user-passkeys$).+/,
  },
  { method: "POST", pattern: /^\/v1\/auth\/passkey\/(?!verify-authentication$).+/ },
];

function templatePattern(path: string): RegExp {
  const body = path
    .split("/")
    .map((segment) => (segment.startsWith(":") ? "[^/]+" : segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("/");
  return new RegExp(`^${body}$`);
}

const REGISTERED = CREDENTIAL_ROUTES.map((route) => ({
  method: route.method,
  pattern: templatePattern(route.path),
}));

export type CredentialDecision = "open" | "guard" | "refuse";

function normalizePath(path: string): string {
  const withoutQuery = path.split("?")[0] ?? path;
  if (withoutQuery.length > 1 && withoutQuery.endsWith("/")) return withoutQuery.slice(0, -1);
  return withoutQuery;
}

export function credentialDecision(method: string, path: string): CredentialDecision {
  const verb = method.toUpperCase();
  if (verb !== "GET" && verb !== "POST" && verb !== "PUT" && verb !== "PATCH" && verb !== "DELETE") {
    return "open";
  }
  const concrete = normalizePath(path);
  if (REGISTERED.some((route) => route.method === verb && route.pattern.test(concrete))) return "guard";
  if (CREDENTIAL_SHAPES.some((shape) => shape.method === verb && shape.pattern.test(concrete)))
    return "refuse";
  return "open";
}

// A full user session only. Scoped-down sessions, device unlocks, and API
// keys must not mint or remove credentials. deviceBound is the session row's
// device_session_id, looked up by the router.
export function canManageCredentials(p: Principal, deviceBound: boolean): Allow | Deny {
  if (p.kind !== "user" || p.scopedDown || deviceBound) {
    return deny("Credential management requires a full user session");
  }
  return ALLOW;
}
