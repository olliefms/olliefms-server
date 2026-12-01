# Plan (#20, Optional): `feat(auth): token introspection`

- **ADR:** `docs/adr/0001-auth.md` (§6.2, §9, §10)
- **Chain item:** #20 *(optional — build only if opaque-token IdP support is requested)*
- **Needs:** #7 (`IssuerVerifier`)
- **Compatibility:** Additive (opt-in configuration)
- **State machines doc update:** No

## Goal

Support external OIDC identity providers that issue opaque (non-JWT) access tokens by implementing RFC 7662 token introspection in the resource-server verifier, while keeping JWT local verification as the default.

## Scope Lock

### In scope
- Add opt-in RFC 7662 introspection configuration (added **only** if this optional PR is approved and built):
  - Resource-server introspection credentials (`OIDC_INTROSPECTION_CLIENT_ID`, `OIDC_INTROSPECTION_CLIENT_SECRET_FILE`, optional `OIDC_INTROSPECTION_ENDPOINT` override from discovery, short bounded cache TTL).
  - Remains strictly a resource-server call: no outbound OAuth authorization-code client and no server-side login.
- Extend `IssuerVerifier` when introspection is configured:
  - Compact JWS tokens continue through local JWKS verification.
  - Opaque bearer tokens call the introspection endpoint with bounded timeout and map `active !== true` to 401 `invalid_token`, unreachable endpoint to 503 `dependency_unavailable`, and active responses through the same `iss`/`aud`/`sub`/`client_id`/prefix-stripped catalog-scope/principal-status pipeline.
- Flip the opaque-token negative case in the multi-IdP test matrix (e.g., Zitadel / `oidc-provider` opaque token fixture) when introspection is enabled, while keeping 401 refusal asserted when introspection is disabled.
- Document introspection settings in `docs/identity-providers.md`.

### Out of scope
- Adding an introspection endpoint to the built-in IdP (built-in IdP issues JWTs verified locally, ADR-0001 §7.2).
- Server-side OAuth login or token acquisition.

## Acceptance Criteria
- Opaque tokens remain rejected with 401 `invalid_token` when introspection is not configured.
- When configured, active opaque tokens resolve principals and catalog-restricted prefixed scopes identically to JWTs; inactive tokens return 401; introspection outages return 503 `dependency_unavailable`; secrets are never read from argv or logged.
- `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build` pass.
