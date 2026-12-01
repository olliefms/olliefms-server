# Plan (#21, Backlog): `feat(cli): IdP provisioning hook`

- **ADR:** `docs/adr/0001-auth.md` (§8, §10)
- **Chain item:** #21 *(backlog — do not build unless explicitly requested)*
- **Needs:** #8 (`principal` CLI commands)
- **Compatibility:** Additive (opt-in CLI interface only)
- **State machines doc update:** No

## Goal

Provide an operator-supplied executable hook interface (`OIDC_PROVISION_HOOK`) invoked by `olliefms principal provision` so external-mode operators who want CLI-driven account creation in their IdP can plug in their own script without `olliefms-server` shipping IdP-specific adapters or storing IdP admin credentials.

## Scope Lock

### In scope
- Add `OIDC_PROVISION_HOOK` config variable (path to an operator-supplied executable; external mode only).
- Add `olliefms principal provision` CLI command under `src/core/cli/`:
  - Refuses in built-in mode or when `OIDC_PROVISION_HOOK` is unset (exit 4).
  - Writes a fixed JSON payload to hook stdin (`{"action":"create-user","username":...,"email":...,"name":...}`) — never passes secrets or user data via shell interpolation.
  - Reads JSON response from hook stdout (`{"subject":"…"}`), creates the local `principal` row for `(OIDC_ISSUER, subject)` in Postgres, and writes an `admin_audit` row (no `events` row).
  - Never provisions roles, scopes, passwords, or passkeys through the hook.
- Document the stdin/stdout contract and operator recipe pattern in `docs/identity-providers.md`.

### Out of scope
- Shipping any IdP-specific adapter, SDK, or credential management (Keycloak, Authentik, Zitadel, Auth0, Okta, Entra ID, SCIM) inside `olliefms-server`.
- HTTP API exposure for external provisioning.

## Acceptance Criteria
- Integration tests using a mock executable script verify stdin/stdout JSON contract, non-zero hook exit handling, duplicate-subject rejection, `admin_audit` recording, and refusal when unset or in built-in mode.
- Zero IdP-specific adapter code or dependencies added.
- `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build` pass.
