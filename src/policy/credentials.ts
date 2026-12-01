import type { Principal } from "../auth/principal.js";
import type { Scope } from "../core/auth/scopes.js";
import { ALLOW, type Allow, type Deny, deny } from "./types.js";

// Every mounted route is one of these. A route that has neither fails startup.
export type RouteAccess = "open" | "credential";

// What a route asks of its caller. It describes what the route and its handler
// enforce, and enforces nothing itself.
export type RouteAuth =
  | { kind: "public" }
  | { kind: "authenticated" }
  // scopes is any-of: one of them is enough. /openapi.json publishes it as such.
  // orOwnSession: only a user session acting on its own account is exempt from
  // the scopes. An API key needs them even for its own user (canManageUserWith
  // in users.ts). A "credential" route also refuses API keys, scoped-down
  // sessions and device-unlocked sessions, whatever scopes they hold.
  | { kind: "scoped"; scopes: readonly Scope[]; orOwnSession?: true };

export type CredentialDecision = "open" | "guard" | "refuse" | "unknown";

export const UNLISTED_AUTH_METHOD = "Method is not listed for this auth route";

// The /v1/auth/* handler dispatches the forwarded allowlist. It is not itself
// one class: each sub-path declares its own. Only these methods are mounted.
export const AUTH_DISPATCHER_PATH = "/v1/auth/*";
const AUTH_DISPATCHER_METHODS = new Set(["GET", "POST"]);

type DeclaredRoute = {
  method: string;
  path: string;
  access: RouteAccess;
  auth: RouteAuth;
  pattern: RegExp;
};

const declared: DeclaredRoute[] = [];

// Middleware is mounted as ALL. That set is only for the boot check. A runtime
// lookup must not treat method ALL as a real route (credentialDecision("ALL")
// used to answer "open" because these shared the request table).
const declaredAll: Array<{ path: string; access: RouteAccess }> = [];

export function honoPath(path: string): string {
  return path.replaceAll(/\{([^}]+)\}/g, ":$1");
}

function templatePattern(path: string): RegExp {
  const body = path
    .split("/")
    .map((segment) => (segment.startsWith(":") ? "[^/]+" : segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("/");
  return new RegExp(`^${body}$`);
}

function sameAuth(a: RouteAuth, b: RouteAuth): boolean {
  if (a.kind !== "scoped" || b.kind !== "scoped") return a.kind === b.kind;
  const scopes = (auth: typeof a) => [...auth.scopes].sort().join(" ");
  return a.orOwnSession === b.orOwnSession && scopes(a) === scopes(b);
}

// Idempotent for the same declaration so mounting the same route twice (tests)
// is safe. Middleware (ALL) is not a route and has no auth requirement.
export function declareRoute(method: "ALL", path: string, access: RouteAccess): void;
export function declareRoute(method: string, path: string, access: RouteAccess, auth: RouteAuth): void;
export function declareRoute(method: string, path: string, access: RouteAccess, auth?: RouteAuth): void {
  const verb = method.toUpperCase();
  const normalized = honoPath(path);
  if (verb === "ALL") {
    const existing = declaredAll.find((route) => route.path === normalized);
    if (existing) {
      if (existing.access !== access) {
        throw new Error(`Route ALL ${normalized} is classified as both ${existing.access} and ${access}`);
      }
      return;
    }
    declaredAll.push({ path: normalized, access });
    return;
  }
  if (!auth) throw new Error(`Route ${verb} ${normalized} declares no auth requirement`);
  const existing = declared.find((route) => route.method === verb && route.path === normalized);
  if (existing) {
    if (existing.access !== access) {
      throw new Error(`Route ${verb} ${normalized} is classified as both ${existing.access} and ${access}`);
    }
    if (!sameAuth(existing.auth, auth)) {
      throw new Error(`Route ${verb} ${normalized} is declared with a different auth requirement`);
    }
    return;
  }
  declared.push({
    method: verb,
    path: normalized,
    access,
    auth,
    pattern: templatePattern(normalized),
  });
}

export function classifyRoute<T extends { method: string; path: string }>(
  access: RouteAccess,
  route: T,
  auth: RouteAuth,
): T {
  declareRoute(route.method, route.path, access, auth);
  return route;
}

// By declared template, in either the OpenAPI or the hono spelling.
export function routeAuthOf(method: string, path: string): RouteAuth | undefined {
  const verb = method.toUpperCase();
  const normalized = honoPath(path);
  return declared.find((route) => route.method === verb && route.path === normalized)?.auth;
}

function normalizePath(path: string): string {
  const withoutQuery = path.split("?")[0] ?? path;
  if (withoutQuery.length > 1 && withoutQuery.endsWith("/")) return withoutQuery.slice(0, -1);
  return withoutQuery;
}

function specificity(path: string): number {
  return path.split("/").filter((segment) => segment !== "" && !segment.startsWith(":")).length;
}

// HEAD has no route of its own. Hono dispatches it to the GET route and leaves
// c.req.method as HEAD, so the class is the GET class.
export function routeAccessOf(method: string, path: string): RouteAccess | undefined {
  const verb = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  const concrete = normalizePath(path);
  const found = declared
    .filter((route) => route.method === verb && route.pattern.test(concrete))
    .sort((a, b) => specificity(b.path) - specificity(a.path) || b.path.length - a.path.length);
  return found[0]?.access;
}

// The auth requirement of the declared route a request reaches, or undefined
// for a path and method no route declares.
export function routeAuthFor(method: string, path: string): RouteAuth | undefined {
  const verb = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  const concrete = normalizePath(path);
  const found = declared
    .filter((route) => route.method === verb && route.pattern.test(concrete))
    .sort((a, b) => specificity(b.path) - specificity(a.path) || b.path.length - a.path.length);
  return found[0]?.auth;
}

export function credentialDecision(method: string, path: string): CredentialDecision {
  const access = routeAccessOf(method, path);
  if (access === "credential") return "guard";
  if (access === "open") return "open";
  // A known auth path whose method was not declared. HEAD is classified as GET
  // above, so this is a method the sub does not list (POST on a GET-only sub).
  const concrete = normalizePath(path);
  if (concrete.startsWith("/v1/auth/") && declared.some((route) => route.path === concrete)) {
    return "refuse";
  }
  // No declared method. The router requires an authenticated caller and then
  // falls through to the normal 404 or 405. It is not a credential route.
  return "unknown";
}

type ForwardedRoute = { method: string; sub: string; access: string };

// buildApp calls this after every route is mounted. A route with no class throws.
export function assertRoutesClassified(
  routes: ReadonlyArray<{ method: string; path: string }>,
  forwarded: ReadonlyArray<ForwardedRoute>,
): void {
  const missing: string[] = [];
  const mountedDispatcher = new Set<string>();
  const seen = new Set<string>();
  for (const route of routes) {
    const key = `${route.method} ${route.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // Middleware is stored as ALL. It has to be declared. Anything else fails boot.
    // The ALL set is not the runtime table routeAccessOf reads.
    if (route.method === "ALL") {
      const access = declaredAll.find((item) => item.path === route.path)?.access;
      if (access !== "open" && access !== "credential") missing.push(key);
      continue;
    }
    if (route.path === AUTH_DISPATCHER_PATH) {
      mountedDispatcher.add(route.method);
      if (!AUTH_DISPATCHER_METHODS.has(route.method)) missing.push(key);
      continue;
    }
    const access = declared.find((item) => item.method === route.method && item.path === route.path)?.access;
    if (access !== "open" && access !== "credential") missing.push(key);
  }
  for (const route of forwarded) {
    const path = `/v1/auth/${route.sub}`;
    const key = `${route.method} ${path}`;
    if (route.access !== "open" && route.access !== "credential") {
      missing.push(key);
      continue;
    }
    const access = declared.find((item) => item.method === route.method && item.path === path)?.access;
    if (access !== route.access) missing.push(key);
    if (!mountedDispatcher.has(route.method)) missing.push(`${route.method} ${AUTH_DISPATCHER_PATH}`);
  }
  if (missing.length > 0) throw new Error(`Unclassified route: ${missing.join(", ")}`);
}

// Passkey account routes. Update and delete are also credential routes.
// List is not a mint or a delete, but an inactive or revoked session must not use it.
export const PASSKEY_MANAGEMENT_SUBPATHS = [
  "passkey/list-user-passkeys",
  "passkey/delete-passkey",
  "passkey/update-passkey",
] as const;

// A full user session only. Scoped-down sessions, device unlocks, and API
// keys must not mint or remove credentials. deviceBound is the session row's
// device_session_id, looked up by the router.
export function canManageCredentials(p: Principal, deviceBound: boolean): Allow | Deny {
  if (p.kind !== "user" || p.scopedDown || deviceBound) {
    return deny("Credential management requires a full user session");
  }
  return ALLOW;
}
