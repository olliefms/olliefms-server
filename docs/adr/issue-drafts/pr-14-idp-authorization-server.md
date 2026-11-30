# Plan (#14): `feat(idp): OAuth 2.1 / OIDC authorization server`

- **ADR:** `docs/adr/0001-auth.md` (§3.2, §7)
- **Chain item:** #14
- **Needs:** #5 (`better-auth ≥1.7.29`), #7 (`IssuerVerifier`), #13 (`src/idp/` boundary), and the **in-app rate-limiter design note (upstream #3)**
- **Compatibility:** Additive (built-in mode gains OAuth 2.1 / OIDC endpoints)
- **State machines doc update:** **Yes** (`docs/STATE_MACHINES.md`)

## Goal

Turn `src/idp/` into a standards-compliant OAuth 2.1 / OIDC authorization server (discovery, JWKS, authorize with PKCE S256, token with refresh rotation, userinfo, revocation, end-session, RFC 8707 `resource`, and prefixed bundle-to-scope issuance) trusted by the core strictly through `IssuerVerifier` with an in-process JWKS.

## Scope Lock

### In scope
- **Time-boxed spike first:** evaluate `@better-auth/oauth-provider` + better-auth `jwt` plugin against every requirement in ADR-0001 §7.1 (PKCE S256 only, RFC 8707 `resource`, `typ: at+jwt`, `nbf = iat`, prefixed `scope` + `scp`, strict per-client token-endpoint auth method enforcement, rotated refresh tokens with replay family revocation, RFC 7009 revocation, RP-initiated `end_session`). Record the spike outcome on this issue; if the plugin falls short, fall back to panva `oidc-provider` behind the same `src/idp/` boundary.
- Implement built-in IdP endpoints under `/idp` (mounted only when `OIDC_ISSUER` is unset):
  - Discovery: `{issuer}/.well-known/openid-configuration` (default `IDP_ISSUER = ${PUBLIC_BASE_URL}/idp`) and RFC 8414 `/.well-known/oauth-authorization-server/idp`.
  - JWKS at `{issuer}/jwks`: RS256 default, optional `IDP_SIGNING_ALG=ES256`, key rotation keeping prior key published until `IDP_ACCESS_TOKEN_TTL` (default 15 min) passes.
  - Authorization (`authorization_code` with **PKCE S256 only**; no `plain`, no implicit/password/device-code grants), token (code + rotated `refresh_token` issued only with `offline_access`, strict enforcement of registered `client_secret_basic` / `client_secret_post` / `none`), `userinfo` and ID tokens (`sub`, `name`, `preferred_username`, real `email`/`email_verified` only — never placeholder `@invalid` address, never `roles`), RFC 7009 revocation, RP-initiated `end_session_endpoint` with `post_logout_redirect_uri` allow-list.
  - RFC 8707 `resource`: reject token requests without `API_RESOURCE`; set `aud = API_RESOURCE`, never client ID.
  - Scope grant rule: `requested ∩ user entitlement (role bundles + extra scopes) ∩ client allowed scopes`, advertised and issued in `OIDC_SCOPE_PREFIX` prefixed form; `access_denied` when zero API scopes remain.
  - Core verifies built-in access tokens solely via `IssuerVerifier` with an injected in-process JWKS.
- Client management:
  - Seed file (`IDP_CLIENTS_FILE`) with first-party flag support.
  - Built-in CLI commands under `src/idp/cli/`: `olliefms idp client add|list|remove|rotate-secret`, `olliefms idp key rotate`.
  - Extend `olliefms user disable` to also revoke refresh-token families.
- Apply the in-app rate-limiter design (upstream #3) to the new `/idp` authorize and token endpoints.
- Update `docs/STATE_MACHINES.md` for refresh-token rotation/replay, key rotation, and OAuth client/grant lifecycles.
- Wire built-in IdP as an issuer target in `test/auth-matrix/*.test.ts`.

### Out of scope
- Server-rendered HTML sign-in, consent, sign-out, and error pages (#15 — PR #14 may use minimal test/internal stubs only until #15 lands, or split authorize UI into #15).
- Env-file owner bootstrap (`IDP_BOOTSTRAP_OWNER_*`), `/v1/idp/users`, `/v1/idp/clients`, and one-time reset/enrol links (#16).
- Dynamic client registration (`IDP_DCR`) and `client_credentials` service accounts (#17).
- Removing legacy session bearer endpoints (#18).

## Acceptance Criteria
- Spike decision recorded on this issue before full implementation.
- Shared `test/auth-matrix/*.test.ts` suite passes against the in-process built-in IdP, plus built-in-only cases: PKCE S256 required (`plain` rejected), exact redirect URI match, refresh rotation + replay revokes family, strict client-auth mismatch returns `invalid_client` without consuming refresh token, RFC 8707 `resource` required, placeholder `@invalid` email never emitted, key rotation keeps old key valid through TTL.
- `docs/STATE_MACHINES.md`, `openapi.json`, and `npm run lint` / `typecheck` / `test` / `build` pass (including import-boundary check).
