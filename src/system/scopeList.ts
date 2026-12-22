import { toWire } from "../core/auth/prefix.js";
import { allScopes, type Scope, type ScopeDef, scopeDef } from "../core/auth/scopes.js";

// active: a route requires it. reserved: defined for a route that does not exist
// yet. backlog: no feature is planned.
export const SCOPE_STATUSES = ["active", "reserved", "backlog"] as const;

function status(def: ScopeDef): (typeof SCOPE_STATUSES)[number] {
  if (def.backlog) return "backlog";
  return def.reserved ? "reserved" : "active";
}

// The catalog as clients see it, in catalog order, without retired scopes: the
// core's, then those of the loaded modules. It says nothing about roles or
// bundles, or about when a reserved scope arrives.
export function publishedScopes(
  prefix: string,
  catalog?: Readonly<Partial<Record<Scope, Readonly<ScopeDef>>>>,
) {
  const entries = catalog
    ? (Object.entries(catalog) as Array<[Scope, ScopeDef]>)
    : allScopes().map((scope): [Scope, ScopeDef] => [scope, scopeDef(scope)]);
  return entries
    .filter(([, def]) => !def.retired)
    .map(([scope, def]) => ({
      name: toWire(scope, prefix),
      description: def.description,
      status: status(def),
    }));
}

// The names the built-in authorization server accepts: those the version route
// publishes, less the backlog ones, which no token can usefully ask for.
export const supportedScopeNames = (prefix: string): string[] =>
  publishedScopes(prefix)
    .filter((scope) => scope.status !== "backlog")
    .map((scope) => scope.name);

// The names discovery lists (scopes_supported): those above, less the server
// operator's. A client that asks for everything listed must not ask for them:
// no person can hold them, and an outside provider that never registered them
// may refuse the whole sign-in.
export const advertisedScopeNames = (prefix: string): string[] => {
  const operator = new Set(
    allScopes()
      .filter((scope) => scopeDef(scope).operatorOnly)
      .map((scope) => toWire(scope, prefix)),
  );
  return supportedScopeNames(prefix).filter((name) => !operator.has(name));
};
