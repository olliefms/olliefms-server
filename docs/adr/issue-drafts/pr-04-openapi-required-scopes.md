# Plan (#4): `feat(openapi): publish required scopes`

- **ADR:** `docs/adr/0001-auth.md` (§4.1, §6.3)
- **Chain item:** #4
- **Needs:** #2, #3
- **Compatibility:** Additive
- **State machines doc update:** No

## Goal

Publish each operation's required scopes in the OpenAPI contract, expose the scope catalog from `/v1/system/version`, and add `GET /v1/me` so any authenticated client or SDK can discover its effective scopes and identity metadata.

## Scope Lock

### In scope
- Every route declares its auth requirement in code (public, authenticated with no scope, or required scopes from the catalog). `x-required-scopes` (prefixed) and top-level `x-scope-prefix` are emitted from those declarations, and emission fails for any operation without one.
- Extend the route-walk test from #2 to verify that every protected operation in the router and emitted `openapi.json` declares at least one catalog scope in `x-required-scopes` and that every public route is on the explicit allow-list (`health`, `version`, discovery, auth/OAuth endpoints).
- Expose the prefixed scope catalog in `GET /v1/system/version`.
- Implement `GET /v1/me`, accessible to **any authenticated caller** (requires authentication, no specific scope):
  - Returns `scopes` (effective set, wire-prefixed), `scopePrefix`, `displayName`, `issuer`, `kind`, `driverProfileId` (`null` until R20 wires driver profiles), and `expiresAt`.
  - Unauthenticated requests receive 401.
- Regenerate `openapi.json` and update `src/llms.txt` if needed.

### Out of scope
- RFC 9728 `/.well-known/oauth-protected-resource`, `oauth2`/`openIdConnect` OpenAPI security schemes, and full `WWW-Authenticate` error headers (#9).
- External JWT verification (#7) and the `principal` table (#6).
- Device truck/roster fields in `GET /v1/me` (#12 and R20).

## Acceptance Criteria
- `openapi.json` carries `x-scope-prefix` and `x-required-scopes` on every protected operation; route-walk test fails if any protected route omits them or names an unknown scope.
- `GET /v1/system/version` includes the catalog in prefixed form.
- `GET /v1/me` succeeds for any authenticated caller (even with an empty scope set) and returns the expected fields; unauthenticated callers get 401.
- `npm run lint`, `npm run typecheck`, `npm test`, `npm run openapi` (zero drift), and `npm run build` pass.
