# Plan (#17): `feat(idp): dynamic registration and service accounts`

- **ADR:** `docs/adr/0001-auth.md` (§5.1, §7.1, §8)
- **Chain item:** #17
- **Needs:** #14 (built-in authorization server), #8 (principal directory + provisioning)
- **Compatibility:** Additive (built-in mode only)
- **State machines doc update:** No

## Goal

Add opt-in RFC 7591 dynamic client registration (`IDP_DCR`) and the `client_credentials` service-account grant + CLI commands in the built-in IdP, completing the headless machine-credential story in standalone mode.

## Scope Lock

### In scope
- Opt-in Dynamic Client Registration (RFC 7591) under `/idp`:
  - Controlled by `IDP_DCR=on` (off by default).
  - Public clients only (`token_endpoint_auth_method: 'none'`).
  - Allowed scopes capped by `IDP_DCR_SCOPES` (catalog-validated).
  - Dynamically registered clients are never first-party (consent is always shown).
  - Rate-limited per the upstream #3 limiter design.
- `client_credentials` grant for admin-registered confidential service accounts in the built-in IdP:
  - Enforces RFC 8707 `resource=<API_RESOURCE>`, strict registered client authentication (`client_secret_basic` or `client_secret_post`), 15-minute JWT access tokens (`sub == client_id`, prefixed `scope`/`scp`, `aud = API_RESOURCE`).
  - Core recognises `sub == client_id` as an ordinary principal labelled `service` for audit.
- Built-in CLI commands under `src/idp/cli/` (exit 4 `managed_by_idp` in external mode):
  - `olliefms idp service-account create --name N --scope S… [--allow-privileged] [--description T]`:
    - Registers confidential `client_credentials` client **and** creates its core `principal` (`issuer = IDP_ISSUER`, `subject = clientId`, `kind = 'service'`) in one transaction.
    - `--scope` requires an explicit catalog-valid list (no `all`, no `*`).
    - Granting `system:admin` or `users:write` fails (exit 4) unless `--allow-privileged` is passed.
    - Prints the client secret **once** to stdout and stores only its hash; writes `admin_audit` row without the secret.
  - `olliefms idp service-account list|disable|enable|rotate-secret|delete <client>`:
    - `list` shows client id, name, scopes, status, created/last-used timestamps — never the secret.
    - `rotate-secret` invalidates old secret and prints new secret once.
    - `disable` also disables the core principal immediately via `principals.setStatus('disabled')`.
- Regenerate `openapi.json` if `/v1/idp/clients` gains service-account fields.

### Out of scope
- Removing legacy session bearer endpoints (#18).
- External IdP service-account creation (managed at the external IdP).

## Acceptance Criteria
- Tests cover ADR-0001 §9 *Machine access*, *Clients*, *Admin CLI*, and *Built-in IdP only* cases: DCR off by default, DCR public-only + `IDP_DCR_SCOPES` cap + mandatory consent + rate limiting; `idp service-account create` explicit catalog validation, `--allow-privileged` guard, single-tx client+principal creation, secret shown once and omitted from `admin_audit`, `client_credentials` token acquisition with `resource` (and refusal without `resource`), `service` audit label, `rotate-secret` invalidating old secret, and `disable` stopping access immediately.
- `npm run lint`, `npm run typecheck`, `npm test`, `npm run openapi` (zero drift), and `npm run build` pass.
