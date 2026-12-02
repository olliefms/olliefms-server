# Plan (#19): `test(auth): multi-IdP matrix` and `docs: identity providers`

- **ADR:** `docs/adr/0001-auth.md` (§4.5, §7.3, §9)
- **Chain item:** #19
- **Needs:** Starts with #7 and grows with each PR; closes after #17
- **Compatibility:** Tests, CI workflows, and operator documentation
- **State machines doc update:** No

## Goal

Complete the parametrised multi-IdP integration test matrix (`test/auth-matrix/*.test.ts` × issuer) across independent OIDC stacks and ship `docs/identity-providers.md` with generated recommended role bundles, per-IdP configuration guides, and SDK token-endpoint guidance.

## Scope Lock

### In scope
- Add testcontainers fixtures and CI matrix jobs for upstream IdPs:
  - **Ory Hydra** (`test/auth-matrix/idps/hydra/`, with minimal login and consent app — exercises strict per-client token-endpoint auth enforcement and `typ: JWT` access tokens).
  - **Keycloak** (`test/auth-matrix/idps/keycloak/`, realm import generated at test time — client scopes in `scope`, audience mapper, service accounts with own `sub`).
  - **Authentik** (`test/auth-matrix/idps/authentik/`, blueprint generated at test time — scope mappings, `OIDC_AUDIENCE` = client ID verification).
  - **Dex** (`test/auth-matrix/idps/dex/`, static config — **negative case** asserting a clean 401 `invalid_token` for role/group-only IdPs: their tokens carry no scope claim, which verifier rule 6 refuses. This draft first said 403 `insufficient_scope`).
  - Optional: **Zitadel** (opaque-token negative case returning clean 401 until #20) and Docker **OpenID Conformance Suite** (`oidcc-basic` / `oidcc-config`) against the built-in IdP.
- Wire GitHub Actions CI workflows:
  - Built-in IdP + in-process `oidc-provider` on every PR (including the shared suite).
  - Hydra, Keycloak, Authentik and Dex in `auth-matrix.yml`, on manual dispatch only until the owner adds a schedule (the shared self-hosted runner's disk); Zitadel and conformance deferred.
  - Include container-to-container networking pre-flight check, consistent issuer URL handling, fresh-user/consent isolation, and dedicated refresh-replay sessions.
- Write `docs/identity-providers.md`:
  - Standalone (built-in IdP) setup.
  - External IdP setup guides: Keycloak, Authentik, generic Ory Hydra-based issuer, Dex limitation note, and hosted IdP recipes (Auth0 with `OIDC_SCOPE_CLAIM=permissions`, Entra ID).
  - **Recommended role bundles table** generated from `src/idp/roles.ts` (with a CI drift check) in wire-prefixed form.
  - Required operator settings checklist: `API_RESOURCE` = public origin, clients always sending RFC 8707 `resource`, concrete lowercase prefixed scopes with no `*`, where each IdP places scopes.
  - SDK guidance on token-endpoint client authentication (`client_secret_basic` default, configurable to match client registration, `none` for public PKCE clients) and `GET /v1/me` UI capability discovery.

### Out of scope
- Private/deployment-specific IdP workflows or organisation-specific registration runbooks (keep those in deployment repos or forks, never upstream).
- Token introspection (#20) or external IdP provisioning hooks (#21).

## Acceptance Criteria
- Every shared suite area in ADR-0001 §9 runs against Built-in IdP, `oidc-provider`, Hydra, Keycloak, and Authentik; Dex passes as a clean 401 `invalid_token` negative case.
- `docs/identity-providers.md` bundle table matches `src/idp/roles.ts` with a CI drift check.
- `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build` pass.
