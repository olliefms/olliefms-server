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

type Annotatable = { info: { title: string; description?: string }; components?: object; paths?: object };

const problem = (extra: Record<string, object> = {}) => ({
  "application/problem+json": {
    schema: {
      type: "object",
      properties: {
        type: { type: "string" },
        title: { type: "string" },
        status: { type: "integer" },
        detail: { type: "string" },
        ...extra,
      },
      required: ["type", "title", "status"],
    },
  },
});

const challengeHeader = (description: string) => ({
  "WWW-Authenticate": { description, schema: { type: "string" } },
});

// What every protected operation can answer. A route's own 401 or 403 stands.
const REFUSALS = {
  "401": {
    description: "No usable credential (unauthenticated), or a bad access token (invalid_token)",
    headers: challengeHeader("A Bearer challenge"),
    content: problem(),
  },
  "403": {
    description:
      "A good credential that is refused: a missing scope (insufficient_scope), a principal that is " +
      "disabled, unknown or ambiguous, or another rule of the operation",
    headers: challengeHeader("A Bearer challenge, sent with insufficient_scope only"),
    content: problem({
      requiredScope: { type: "string" },
      alsoAccepted: { type: "array", items: { type: "string" } },
    }),
  },
};

const BEARER_SCHEME = "bearer";
const OIDC_SCHEME = "oidc";

// Writes what the route auth registry says about each operation into the document:
//   public: nothing
//   authenticated: x-required-scopes: []
//   scoped: x-required-scopes in wire form, an any-of list, and
//           x-own-session-without-scope when the route allows the caller's own session
// An operation that is not public also gets its security requirement and the 401
// and 403 problems. With oidcDiscoveryUrl, the document declares the identity
// provider too, and each such scope is an alternative of its own. No oauth2
// scheme: this server knows no authorization or token endpoint.
// Returns a new document. Throws for an operation the registry does not know, so a
// server that cannot describe a route does not start.
export function annotateScopes<D extends Annotatable>(
  document: D,
  authOf: (method: string, path: string) => RouteAuth | undefined,
  prefix: string,
  oidcDiscoveryUrl?: string,
): D & { "x-scope-prefix": string } {
  const security = (scopes: string[]) => {
    const alternatives: Array<Record<string, string[]>> = [{ [BEARER_SCHEME]: [] }];
    if (oidcDiscoveryUrl === undefined) return alternatives;
    // Alternatives are any-of; the scopes inside one would all be required.
    const anyOf = scopes.length === 0 ? [[]] : scopes.map((scope) => [scope]);
    return [...alternatives, ...anyOf.map((required) => ({ [OIDC_SCHEME]: required }))];
  };
  const annotate = (method: string, path: string, operation: object): object => {
    const auth = authOf(method, path);
    if (!auth) throw new Error(`OpenAPI operation ${method} ${path} has no declared auth requirement`);
    if (auth.kind === "public") return operation;
    const scopes = auth.kind === "scoped" ? auth.scopes.map((scope) => toWire(scope, prefix)) : [];
    return {
      ...operation,
      responses: { ...REFUSALS, ...(operation as { responses?: object }).responses },
      security: security(scopes),
      "x-required-scopes": scopes,
      ...(auth.kind === "scoped" && auth.orOwnSession ? { "x-own-session-without-scope": true } : {}),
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
  const { components } = document;
  return {
    ...document,
    components: {
      ...components,
      securitySchemes: {
        [BEARER_SCHEME]: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
        ...(oidcDiscoveryUrl === undefined
          ? {}
          : { [OIDC_SCHEME]: { type: "openIdConnect", openIdConnectUrl: oidcDiscoveryUrl } }),
      },
    },
    "x-scope-prefix": prefix,
    info: { ...document.info, description: description ? `${description}\n\n${SCOPE_NOTE}` : SCOPE_NOTE },
    paths,
  };
}
