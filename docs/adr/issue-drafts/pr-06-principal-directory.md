# Plan (#6): `feat(auth): principal directory`

- **ADR:** `docs/adr/0001-auth.md` (§2, §3.1, §8)
- **Chain item:** #6
- **Needs:** #3 (must precede #7)
- **Compatibility:** Additive schema + internal data migration
- **State machines doc update:** **Yes** (`docs/STATE_MACHINES.md`)

## Goal

Introduce the core `principal` table keyed by `(issuer, subject)` with an immediate local `status` kill switch and no `roles` column, migrate existing users into it, retarget domain foreign keys to `principal.id`, and document the new principal and credential state machines.

## Scope Lock

### In scope
- Add Drizzle schema and migration for the `principal` table:
  - `id` (primary key)
  - `kind` (`'user' | 'service' | 'device'`, audit/filtering label only)
  - `issuer` (text, non-null)
  - `subject` (text, non-null)
  - Unique constraint on `(issuer, subject)`
  - `status` (`'active' | 'disabled'`, default `'active'`)
  - `display_name` (label computed as `preferred_username`, else `name`, else `sub`)
  - `username` (nullable)
  - `name` (nullable)
  - `email` (**nullable, never an identity key**)
  - `email_verified` (boolean, default `false`)
  - `last_seen_at` (nullable timestamptz)
  - **No `roles` column** on `principal`.
- Data migration creating `principal` rows for existing local users using the future built-in issuer identifier; legacy roles remain on the better-auth user row until `src/idp/` extraction (#13).
- Retarget domain/audit foreign keys and principal resolution types to reference `principal.id`, checking `principal.status === 'active'` on every request.
- Update `docs/STATE_MACHINES.md` with the principal status state machine and updated credential/session invariants.

### Out of scope
- External JWT verification (`IssuerVerifier`, #7).
- OIDC provisioning modes and `principal` CLI commands (#8).
- `/v1/principals` HTTP admin routes (#10).
- Extracting `src/idp/` (#13).

## Acceptance Criteria
- Unique `(issuer, subject)` enforced at DB level; principals with `email = NULL` and two principals with identical email but distinct `(issuer, subject)` are both allowed.
- Disabling a `principal` immediately denies subsequent requests with 403 `principal_disabled` (and ends open SSE streams on next heartbeat).
- Existing users migrate cleanly without losing references; existing integration suite remains green.
- `docs/STATE_MACHINES.md` updated in the same PR.
- `npm run lint`, `npm run typecheck`, `npm test`, `npm run openapi`, and `npm run build` pass.
