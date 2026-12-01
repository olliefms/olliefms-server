# Plan (#9): `feat(auth): protected-resource metadata and challenges`

- **ADR:** `docs/adr/0001-auth.md` (§3.4, §6.1, §6.3)
- **Chain item:** #9
- **Needs:** #8
- **Compatibility:** Additive (SDK discovery and RFC 6750/9728 compliance)
- **State machines doc update:** No

## Goal

Expose RFC 9728 protected-resource metadata, standardize the 401/403/503 challenge and problem+json error contract, publish OpenAPI `oauth2`/`openIdConnect` security schemes, add `CORS_ORIGINS`, and advertise auth capabilities on `/v1/system/version`.

## Scope Lock

### In scope
- Serve RFC 9728 metadata at `/.well-known/oauth-protected-resource` (plus the path-suffixed form when `API_RESOURCE` includes a path), advertising `resource` (`API_RESOURCE`), `authorization_servers` (the single configured issuer), and `scopes_supported` (wire-prefixed).
- Enforce the ADR-0001 §6.3 error contract across auth middleware and policy denials:
  - Missing credential on protected route → 401 `unauthenticated` with `WWW-Authenticate: Bearer resource_metadata="…"` (no `error` parameter, per RFC 6750 §3.1).
  - Bad/expired/wrong-`iss`/wrong-`aud`/ID/opaque/malformed token → 401 `invalid_token` with `WWW-Authenticate: Bearer error="invalid_token", error_description="…", resource_metadata="…"`.
  - Unreachable discovery/JWKS → 503 `dependency_unavailable` with `Retry-After`.
  - Disabled principal → 403 `principal_disabled`.
  - Missing scope → 403 `insufficient_scope` with `WWW-Authenticate: Bearer error="insufficient_scope", scope="<prefixed>", resource_metadata="…"` and problem body carrying `requiredScope` (plain scope if `:self` also suffices) and optional `alsoAccepted`.
- Add `oauth2` and `openIdConnect` security schemes to `openapi.json` (using wire-prefixed scopes from the catalog).
- Add `CORS_ORIGINS` allow-list middleware with `credentials: false` (bearer-only) for browser SDK hosts.
- Update `/v1/system/version` capabilities to advertise `auth.oidc` (and keep `auth.device-credentials` / `idp.builtin` aligned with active mode).
- Regenerate `openapi.json`.

### Out of scope
- `/v1/principals` admin routes (#10).
- Removing API keys and the API-key OpenAPI scheme (#11).
- Built-in IdP discovery endpoints under `/idp` (#14).

## Acceptance Criteria
- Integration tests cover every row of the §6.3 error contract table, RFC 9728 response fields (including prefix changes), OpenAPI security scheme generation, `CORS_ORIGINS` preflight/allow/deny with `credentials: false`, and `/v1/system/version` capabilities.
- `npm run lint`, `npm run typecheck`, `npm test`, `npm run openapi` (zero drift), and `npm run build` pass.
