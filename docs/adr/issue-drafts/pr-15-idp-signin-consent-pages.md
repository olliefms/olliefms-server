# Plan (#15): `feat(idp): sign-in and consent pages`

- **ADR:** `docs/adr/0001-auth.md` (§7.1)
- **Chain item:** #15
- **Needs:** #14
- **Compatibility:** Additive (HTML UI under `/idp` in built-in mode only)
- **State machines doc update:** No (update `src/idp/` limiter docs if ADV-10 mitigation changes limiter transitions)
- **Reconciliation:** Carries upstream issue #7 (ADV-10: sign-in lockout DoS) as a stated requirement

## Goal

Serve minimal, hardened, server-rendered HTML pages under `/idp` for sign-in (username/password and passkey), consent, sign-out confirmation, and errors, moving `AUTH_LOCAL_SIGNIN` semantics here and addressing upstream #7 (ADV-10).

## Scope Lock

### In scope
- Implement minimal server-rendered HTML pages under `/idp` (mounted only in built-in mode):
  - Sign-in page: username/password form + passkey sign-in flow; honours `AUTH_LOCAL_SIGNIN=false` (disables password sign-in while keeping passkey sign-in available, matching existing semantics).
  - Consent page: shown for non-first-party clients, displaying requested prefixed/described scopes and allowing approve/deny.
  - Sign-out confirmation page for RP-initiated `end_session`.
  - Error page for invalid OAuth requests.
- Security hardening on all `/idp` pages:
  - No SPA, no third-party scripts, strict `Content-Security-Policy`, CSRF token protection, `__Host-` session cookies on HTTPS, IdP cookie scoped to `/idp` (30-day idle, 90-day absolute).
  - Instance display name and optional logo configurable via env vars.
- Address **upstream #7 (ADV-10 — sign-in lockout DoS)** on the sign-in flow (and ensure consistent handling with the token-endpoint limiter from #14 and upstream #3).

### Out of scope
- Admin UI or account self-service UI (deliberately omitted per ADR-0001 §7.2; SDK host apps build those against `/v1/idp/*`).
- Outbound email / mailer for password resets or invitations (deliberately omitted).
- Env-file bootstrap, `/v1/idp/users`, `/v1/idp/clients`, and one-time reset/enrol links (#16).
- Removing `/v1/auth/*` legacy endpoints (#18).

## Acceptance Criteria
- Integration tests cover: password sign-in, passkey sign-in, `AUTH_LOCAL_SIGNIN=false` (password refused, passkey works), consent shown for non-first-party and skipped for first-party, sign-out confirmation, CSRF rejection without valid token, CSP and cookie attributes (`__Host-` on HTTPS, `/idp` path), and ADV-10 regression test.
- Zero `/idp` HTML routes exist when `OIDC_ISSUER` is set.
- `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build` pass.
