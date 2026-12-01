# Plan (#16): `feat(idp): env-file bootstrap and admin API`

- **ADR:** `docs/adr/0001-auth.md` (§3.2, §7.1, §8)
- **Chain item:** #16
- **Needs:** #15
- **Compatibility:** Additive (built-in mode only; advertised via `idp.builtin`)
- **State machines doc update:** No

## Goal

Complete standalone user and client administration by adding unattended env-file owner bootstrap, `/v1/idp/users` and `/v1/idp/clients` HTTP admin routes, one-time reset and passkey-enrol links (HTTP + CLI), HTTP last-owner protection, and the IdP-to-core status kill-switch hook.

## Scope Lock

### In scope
- Unattended env-file owner bootstrap on boot (built-in mode only):
  - `IDP_BOOTSTRAP_OWNER_USERNAME` + `IDP_BOOTSTRAP_OWNER_PASSWORD_FILE`, honoured **only while zero IdP users exist**; reads file once and logs a reminder to delete the file; prints no setup URL to logs.
- Mount `/v1/idp/users` (`users:write` / `users:read`, owner transfer or `owner` role guarded by `system:admin`) and `/v1/idp/clients` (`system:admin`), only when `OIDC_ISSUER` is unset (advertised via `idp.builtin` capability on `/v1/system/version`):
  - Create/list/get/update local users, set roles and extra scopes (catalog-validated, no `*`), disable/enable, set password, issue one-time password-reset and passkey-enrol links (returned once to admin, stored hashed, single-use, default 1 h TTL; no mailer).
  - Create/list/get/update/delete/rotate-secret for OAuth clients.
  - Enforce HTTP last-owner protection (cannot disable or demote last active owner via HTTP; break-glass remains `olliefms` CLI).
  - Never expose internal `@invalid` / `@local.invalid` placeholder email addresses.
- Add CLI commands under `src/idp/cli/` (extending #4a):
  - `olliefms user password reset-link <user> [--ttl 1h]`
  - `olliefms user passkey reset <user> [--credential ID] [--link]`
- Wire IdP-to-core status hook via `src/core/auth/public.ts` (`principals.setStatus('disabled')`): disabling a user at the built-in IdP revokes refresh families and disables the core principal immediately so active access tokens and SSE streams stop at once.
- Write `admin_audit` rows (and no `events` rows) for IdP admin mutations, matching upstream #19.
- Regenerate `openapi.json`.

### Out of scope
- Dynamic client registration (`IDP_DCR`) and `client_credentials` service accounts (#17).
- Removing legacy session bearer endpoints (#18).
- Outbound email delivery (deliberately omitted).

## Acceptance Criteria
- Integration tests cover: env-file bootstrap (creates owner once, ignored when users exist), `/v1/idp/users` and `/v1/idp/clients` scope checks (`users:write` / `system:admin`), one-time reset and passkey-enrol links (single-use, expiry, hashed at rest, rate-limited), HTTP last-owner protection, IdP user disable immediately returning 403 `principal_disabled` on existing access tokens and ending SSE streams, and routes absent (404) when `OIDC_ISSUER` is set.
- `npm run lint`, `npm run typecheck`, `npm test`, `npm run openapi` (zero drift), and `npm run build` pass.
