# Plan (#13): `refactor(idp): extract local credentials into src/idp`

- **ADR:** `docs/adr/0001-auth.md` (§3.2, §3.3, §7)
- **Chain item:** #13
- **Needs:** #3 (policies on scopes), #4a (`olliefms` CLI)
- **Compatibility:** Internal refactor (plus mode exclusivity boot checks)
- **State machines doc update:** No (update file paths in `docs/STATE_MACHINES.md` where moved)

## Goal

Mechanically extract all local identity code (better-auth instance, local users, passwords, passkeys, role bundles `roles.ts`, sign-in limiter, and built-in CLI commands) into `src/idp/`, enforce the strict import boundary in CI, and dynamically load `src/idp/` only in built-in mode (`OIDC_ISSUER` unset).

## Scope Lock

### In scope
- Create `src/core/auth/public.ts` exporting only the approved surface `src/idp/` may import (`requireScope`, `principals.setStatus`, and the read-only scope catalog).
- Move into `src/idp/`:
  - better-auth instance (`src/auth/betterAuth.ts` → `src/idp/`), `scripts/better-auth-cli-config.ts` updated accordingly.
  - Local user creation/management, passwords, passkeys, `auth_failure` sign-in limiter (`LIMITER.md` semantics preserved).
  - Role definitions and scope bundles (`src/idp/roles.ts`).
  - Built-in CLI commands (`create-owner`, `user …`) into `src/idp/cli/`.
- Update composition roots (`src/app.ts`, `src/cli/`) to dynamically `import("./idp/...")` **only when `OIDC_ISSUER` is unset**:
  - When `OIDC_ISSUER` is set: `src/idp/` is never loaded, no `/idp` or IdP routes exist, `idp.builtin` capability is absent, setting any `IDP_*` env var is a boot error, and invoking built-in CLI commands (`create-owner`, `user …`, `idp …`) exits 4 with `managed_by_idp`.
  - When `OIDC_ISSUER` is unset: setting any `OIDC_*` env var other than `OIDC_SCOPE_PREFIX` is a boot error.
- Add Biome `noRestrictedImports` rule and/or automated dependency test failing CI if:
  - Anything under `src/core/` (or anywhere outside `src/idp/` and composition roots) imports `src/idp/` or `better-auth`.
  - Anything under `src/idp/` imports core files outside `src/core/auth/public.ts`.
  - Core code references any role name.
- Spike whether better-auth accepts the reserved email-less placeholder `<user-id>@invalid` (with `email_verified: false`), falling back to `<user-id>@local.invalid` if better-auth rejects dotless domains; document the confirmed format.

### Out of scope
- Adding `@better-auth/oauth-provider` or OAuth 2.1 / OIDC authorization-server endpoints (#14).
- Server-rendered `/idp` sign-in and consent pages (#15).
- `/v1/idp/*` HTTP admin API (#16).
- Removing legacy session bearer endpoints (#18).

## Acceptance Criteria
- Test importing the app with `OIDC_ISSUER` set asserts `src/idp/` is not loaded, no `idp.builtin` capability is advertised, any `IDP_*` var causes boot failure, and built-in CLI commands exit 4 `managed_by_idp`.
- Boundary lint/test fails if a core file imports `src/idp/` or `better-auth`, or if `src/idp/` bypasses `src/core/auth/public.ts`.
- Placeholder email format (`@invalid` vs `@local.invalid`) confirmed and tested never to appear in API or CLI output.
- `npm run lint`, `npm run typecheck`, `npm test`, `npm run openapi`, and `npm run build` pass.
