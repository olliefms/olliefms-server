import { toWire } from "../core/auth/prefix.js";
import type { RouteAuth } from "../policy/credentials.js";

const METHODS = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);

// Served in info.description, so a reader of the document alone has the rules.
const SCOPE_NOTE =
  "`x-required-scopes` on an operation lists scope names with the `x-scope-prefix` prefix. " +
  "The caller needs any one of them, and a scope without `:self` also satisfies its `:self` form. " +
  "An empty list needs sign-in and no scope. An operation without `x-required-scopes` is public. " +
  "With `x-own-session-without-scope`, a user session acting on its own account needs none of them. " +
  "An operation can refuse a caller for other reasons too: credential management needs a full user session.";

type Annotatable = { info: { title: string; description?: string }; paths?: object };

// Writes what the route auth registry says about each operation into the document:
//   public: no extension
//   authenticated: x-required-scopes: []
//   scoped: x-required-scopes in wire form, an any-of list, and
//           x-own-session-without-scope when the route allows the caller's own session
// Returns a new document. Throws for an operation the registry does not know, so a
// server that cannot describe a route does not start.
export function annotateScopes<D extends Annotatable>(
  document: D,
  authOf: (method: string, path: string) => RouteAuth | undefined,
  prefix: string,
): D & { "x-scope-prefix": string } {
  const annotate = (method: string, path: string, operation: object): object => {
    const auth = authOf(method, path);
    if (!auth) throw new Error(`OpenAPI operation ${method} ${path} has no declared auth requirement`);
    if (auth.kind === "public") return operation;
    if (auth.kind === "authenticated") return { ...operation, "x-required-scopes": [] };
    return {
      ...operation,
      "x-required-scopes": auth.scopes.map((scope) => toWire(scope, prefix)),
      ...(auth.orOwnSession ? { "x-own-session-without-scope": true } : {}),
    };
  };
  const paths = Object.fromEntries(
    Object.entries((document.paths ?? {}) as Record<string, object>).map(([path, item]) => [
      path,
      Object.fromEntries(
        Object.entries(item).map(([key, value]) => [
          key,
          METHODS.has(key) ? annotate(key.toUpperCase(), path, value as object) : value,
        ]),
      ),
    ]),
  );
  const { description } = document.info;
  return {
    ...document,
    "x-scope-prefix": prefix,
    info: { ...document.info, description: description ? `${description}\n\n${SCOPE_NOTE}` : SCOPE_NOTE },
    paths,
  };
}
