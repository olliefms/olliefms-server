# Plan (#10): `feat(api): principals admin`

- **ADR:** `docs/adr/0001-auth.md` (§2, §4.2, §6.3)
- **Chain item:** #10
- **Needs:** #8
- **Compatibility:** Additive
- **State machines doc update:** No

## Goal

Expose the issuer-agnostic `/v1/principals` HTTP admin API so authorized operators (`users:read` / `users:write`) can list, inspect, disable, and re-enable principals regardless of whether the deployment uses the built-in IdP or an external IdP.

## Scope Lock

### In scope
- Add HTTP routes under `/v1/principals`:
  - `GET /v1/principals` — cursor-paginated list with optional filters (`status`, `kind`, `issuer`, `orphaned`); requires `users:read`.
  - `GET /v1/principals/{id}` — single principal presentation (display label, issuer, subject, kind, status, optional email if present, `lastSeenAt`); requires `users:read`.
  - `POST /v1/principals/{id}/disable` — sets `status = 'disabled'` (immediate local kill switch, ends open SSE streams on next heartbeat); requires `users:write`.
  - `POST /v1/principals/{id}/enable` — sets `status = 'active'`; requires `users:write`.
- Enforce last-owner protection on HTTP disable (cannot disable the last active owner via HTTP; break-glass remains in `olliefms` CLI).
- Enforce access decisions in policies only and return presented rows only (`AGENTS.md`); annotate routes with `x-required-scopes` and regenerate `openapi.json`.
- Never expose internal placeholder email addresses (`@invalid` / `@local.invalid`) in API responses.

### Out of scope
- Built-in IdP user/password/passkey/role management routes (`/v1/idp/users`, #16).
- Principal relinking via HTTP (remains CLI-only, #8).
- Creating principals via HTTP (provisioning and `olliefms principal add` handle registration).

## Acceptance Criteria
- Integration tests cover cursor pagination, filtering, `users:read` / `users:write` 403 `insufficient_scope` enforcement, immediate 403 `principal_disabled` after disable and recovery after enable, SSE termination after disable, and last-owner protection.
- `npm run lint`, `npm run typecheck`, `npm test`, `npm run openapi` (zero drift), and `npm run build` pass.
