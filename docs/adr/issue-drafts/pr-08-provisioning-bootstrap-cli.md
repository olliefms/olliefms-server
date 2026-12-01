# Plan (#8): `feat(auth): provisioning and bootstrap subject`

- **ADR:** `docs/adr/0001-auth.md` (§3.3, §6.1, §8)
- **Chain item:** #8
- **Needs:** #7 (`IssuerVerifier`), #4a (`olliefms` CLI framework)
- **Compatibility:** Additive (external mode becomes usable end to end)
- **State machines doc update:** No

## Goal

Implement principal provisioning modes (`off`, `link-verified-email`, `create`), `OIDC_BOOTSTRAP_SUBJECT`, the profile-only `userinfo` guard, and the `principal` and `oidc` CLI commands so external-IdP deployments work end to end.

## Scope Lock

### In scope
- Implement provisioning configuration and runtime behaviour:
  - `OIDC_PROVISIONING` (`off` default · `link-verified-email` · `create`).
  - `OIDC_BOOTSTRAP_SUBJECT` (honoured only while the `principal` table is empty).
  - `OIDC_USERINFO` (`auto` default · `off`).
- Enforce provisioning invariants (ADR-0001 §8):
  - Identity key is `(issuer, subject)`, never email; email is optional.
  - `link-verified-email` links an unmapped subject only when `email_verified === true` on **both** the token/userinfo and the existing principal row (refusing unverified local accounts).
  - `userinfo` is called only for an unmapped subject when needed (`link-verified-email` without verified email in token, where outage/5xx returns 503; or best-effort display fill where failure is ignored), enforcing `sub` match, `redirect: manual`, 10 s timeout, and 16 KiB response cap, and **never** reading roles or permissions.
  - Display label precedence: `preferred_username` → `name` → `sub`.
  - No `pending` principal status, no role sync, no role map, no role cache.
- Add core CLI commands under `src/core/cli/` (available in both modes unless noted):
  - `olliefms principal list [--issuer I] [--orphaned] [--status S] [--kind user|service]`
  - `olliefms principal show <id>`
  - `olliefms principal add --issuer I --subject S [--name N]`
  - `olliefms principal relink <principal> --issuer I --subject S` / `--map FILE`, and `principal unlink <principal>` (refuses already-linked subject; audited)
  - `olliefms principal disable <id>` and `principal enable <id>` (last-owner protection; audited)
  - `olliefms oidc verify <token|->` (reads token from file or stdin, never argv; runs real verifier and prints checks, claims, and effective scopes)
  - `olliefms oidc check [--issuer I]` (external mode: fetches discovery + JWKS, verifies `iss`, prints algorithms and `scopes_supported`; obtains no token)

### Out of scope
- RFC 9728 metadata, `WWW-Authenticate` headers, and `CORS_ORIGINS` (#9).
- `/v1/principals` HTTP routes (#10).
- `olliefms principal provision` external hook (#21, backlog).
- Extracting `src/idp/` (#13).

## Acceptance Criteria
- Tests cover: provisioning `off`/`link-verified-email`/`create`, email-less principals, two subjects sharing an email staying distinct principals, `email_verified: false` refused on either side, `userinfo` guards (`sub` mismatch ignored, no redirect follow, timeout/5xx 503 only when required, never called for permissions), `OIDC_BOOTSTRAP_SUBJECT` ignored once any principal exists, display label fallback, and all new CLI commands (including `admin_audit` rows and no `events` rows).
- `npm run lint`, `npm run typecheck`, `npm test`, `npm run openapi`, and `npm run build` pass.
