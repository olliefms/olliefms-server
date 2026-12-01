# Plan (#7): `feat(auth): external issuer verifier`

- **ADR:** `docs/adr/0001-auth.md` (§3.1, §3.3, §4.1, §6)
- **Chain item:** #7
- **Needs:** #5 (`jose`), #6 (`principal` directory)
- **Compatibility:** Additive (external mode activated when `OIDC_ISSUER` is set)
- **State machines doc update:** No (SSE `exp` rule updates §10 of `docs/STATE_MACHINES.md` if stream states/transitions change)

## Goal

Implement `IssuerVerifier` for the single configured OIDC issuer using `jose`, wire JWT bearer verification and scope extraction into the core credential resolver, enforce SSE termination at token `exp`, and establish the in-process `oidc-provider` test harness that seeds the multi-IdP test matrix (#19).

## Scope Lock

### In scope
- Add `oidc-provider` (panva) as a **devDependency** for fast in-process integration tests (`jose` is already added by #5; do not add `jose` here).
- Implement external-issuer configuration parsing and boot validation:
  - `API_RESOURCE` (default `PUBLIC_BASE_URL`), `OIDC_ISSUER`, `OIDC_AUDIENCE` (default `API_RESOURCE`), `OIDC_CLIENT_IDS`, `OIDC_ALGORITHMS` (default `RS256,ES256,PS256,EdDSA`; reject `none` and `HS*`), `OIDC_JWKS_URI`, `OIDC_CLOCK_TOLERANCE_SECONDS` (default `60`), `OIDC_REQUIRE_AT_JWT` (default `false`), `OIDC_SCOPE_CLAIM` (optional).
  - Single issuer only: reject `OIDC_ISSUERS_FILE` or unknown multi-issuer config; boot error if any `OIDC_*` (other than `OIDC_SCOPE_PREFIX`) is set without `OIDC_ISSUER`.
- Implement `IssuerVerifier` in `src/core/auth/` following ADR-0001 §6.2 rules 1–9:
  - Discovery + JWKS cache (5 min TTL, 10 min last-good window, unknown `kid` refetch throttled to 30 s). Unreachable discovery/JWKS returns **503 `dependency_unavailable`** (never 401).
  - Exact `iss` match (no trailing-slash tolerance), `aud` membership, `exp` required, `nbf`/`iat` within leeway, `sub` required, `client_id` (or `azp`) required, at least one scope claim required (rejecting ID tokens), `OIDC_CLIENT_IDS` allow-list.
  - Effective scopes = `scope` ∪ `scp` ∪ `OIDC_SCOPE_CLAIM` (if set), keeping only entries starting with `OIDC_SCOPE_PREFIX`, prefix stripped, restricted to the catalog; wildcards and unprefixed names dropped; empty set yields 403 `insufficient_scope`, not 401.
  - Set principal audit label `kind = 'service'` when `sub == client_id`, else `'user'`.
  - Map bad/expired/malformed/opaque/wrong-`iss`/wrong-`aud`/ID tokens to 401 `invalid_token`.
- Update SSE stream heartbeat (`streamPrincipalLive`) to end open streams when the JWT's `exp` passes, in addition to checking `principal.status === 'active'` (coordinate with upstream #12).
- Start the parametrised `test/auth-matrix/*.test.ts` suite against in-process `oidc-provider`.

### Out of scope
- Provisioning modes (`link-verified-email`, `create`), `userinfo` fetching, `OIDC_BOOTSTRAP_SUBJECT`, and `principal`/`oidc` CLI commands (#8).
- RFC 9728 metadata, full `WWW-Authenticate` challenge formatting, `CORS_ORIGINS`, and OpenAPI OAuth2 schemes (#9).
- Extracting `src/idp/` (#13) or token introspection (#20).

## Acceptance Criteria
- Parametrized tests against `oidc-provider` cover ADR-0001 §9 matrix cases for: Discovery and keys (cache, rotation, unknown `kid`, 503 outage + last-good), Token validity (`alg: none`, HS256 forged with RSA modulus, tampering, `iss` trailing slash, wrong `aud`, `aud` = client ID, expired, future `nbf`, 30 s accepted / 90 s refused leeway), Token type (ID token, `JWT` vs `at+jwt`, missing scope claim, opaque token 401), Scopes (`scope`/`scp`/`OIDC_SCOPE_CLAIM`, prefix rules, wildcards dropped, role claims ignored), Clients (`sub == client_id` labelled `service`, missing `resource` refused), Streams (ends at `exp`, ends on disable, `Last-Event-ID` resume).
- `npm run lint`, `npm run typecheck`, `npm test`, `npm run openapi`, and `npm run build` pass.
