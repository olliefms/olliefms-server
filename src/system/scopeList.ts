import { toWire } from "../core/auth/prefix.js";
import { SCOPE_CATALOG, type Scope, type ScopeDef } from "../core/auth/scopes.js";

// active: a route requires it. reserved: defined for a route that does not exist
// yet. backlog: no feature is planned.
export const SCOPE_STATUSES = ["active", "reserved", "backlog"] as const;

function status(def: ScopeDef): (typeof SCOPE_STATUSES)[number] {
  if (def.backlog) return "backlog";
  return def.reserved ? "reserved" : "active";
}

// The catalog as clients see it, in catalog order, without retired scopes. It
// says nothing about roles or bundles, or about when a reserved scope arrives.
export function publishedScopes(
  prefix: string,
  catalog: Readonly<Partial<Record<Scope, Readonly<ScopeDef>>>> = SCOPE_CATALOG,
) {
  return (Object.entries(catalog) as Array<[Scope, ScopeDef]>)
    .filter(([, def]) => !def.retired)
    .map(([scope, def]) => ({
      name: toWire(scope, prefix),
      description: def.description,
      status: status(def),
    }));
}

// The names RFC 9728 scopes_supported lists: those the version route publishes,
// less the backlog ones, which no token can usefully ask for.
export const supportedScopeNames = (prefix: string): string[] =>
  publishedScopes(prefix)
    .filter((scope) => scope.status !== "backlog")
    .map((scope) => scope.name);
