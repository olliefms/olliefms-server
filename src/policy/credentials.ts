import type { Scope } from "../core/auth/scopes.js";

// Every mounted route declares one. A route that has none fails startup.
export type RouteAccess = "open";

// What a route asks of its caller. It describes what the route and its handler
// enforce, and enforces nothing itself.
export type RouteAuth =
  | { kind: "public" }
  | { kind: "authenticated" }
  // scopes is any-of: one of them is enough. /openapi.json publishes it as such.
  | { kind: "scoped"; scopes: readonly Scope[] };

type DeclaredRoute = {
  method: string;
  path: string;
  access: RouteAccess;
  auth: RouteAuth;
  pattern: RegExp;
};

const declared: DeclaredRoute[] = [];

// Middleware is mounted as ALL. That set is only for the boot check. A runtime
// lookup must not treat method ALL as a real route.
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
  return scopes(a) === scopes(b);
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

// The auth requirement of the declared route a request reaches, or undefined
// for a path and method no route declares. HEAD has no route of its own: Hono
// dispatches it to the GET route and leaves c.req.method as HEAD.
export function routeAuthFor(method: string, path: string): RouteAuth | undefined {
  const verb = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  const concrete = normalizePath(path);
  const found = declared
    .filter((route) => route.method === verb && route.pattern.test(concrete))
    .sort((a, b) => specificity(b.path) - specificity(a.path) || b.path.length - a.path.length);
  return found[0]?.auth;
}

// buildApp calls this after every route is mounted. A route with no class throws.
export function assertRoutesClassified(routes: ReadonlyArray<{ method: string; path: string }>): void {
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const route of routes) {
    const key = `${route.method} ${route.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // Middleware is stored as ALL. It has to be declared. Anything else fails boot.
    // The ALL set is not the runtime table routeAuthFor reads.
    if (route.method === "ALL") {
      if (declaredAll.find((item) => item.path === route.path)?.access !== "open") missing.push(key);
      continue;
    }
    const access = declared.find((item) => item.method === route.method && item.path === route.path)?.access;
    if (access !== "open") missing.push(key);
  }
  if (missing.length > 0) throw new Error(`Unclassified route: ${missing.join(", ")}`);
}
