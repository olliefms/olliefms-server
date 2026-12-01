# Plan (#11): `refactor(auth): remove API keys`

- **ADR:** `docs/adr/0001-auth.md` (§2, §5.1)
- **Chain item:** #11
- **Needs:** #8 (service accounts exist at an external IdP first; may move earlier if an interim gap is acceptable)
- **Compatibility:** **Pre-GA breaking** (server is unpublished; no deprecation period)
- **State machines doc update:** **Yes** (`docs/STATE_MACHINES.md`)
- **Reconciliation:** Supersedes upstream issue #13 (ADV-5: API-key role escalation)

## Goal

Delete user-minted `olld_` API keys completely (routes, credential resolution, better-auth `apiKey` plugin, `apikey` table, `apikeys:write:self` scope, OpenAPI scheme, and tests) so OAuth `client_credentials` service accounts are the sole machine credential.

## Scope Lock

### In scope
- Delete `src/auth/apiKeys.ts` and `principalFromApiKey` from `src/auth/principal.ts`.
- Remove `@better-auth/api-key` from `package.json`, `package-lock.json`, and `src/auth/betterAuth.ts` (and `scripts/better-auth-cli-config.ts`).
- Delete `/v1/users/{id}/api-keys` (create/list/delete) routes and related handlers/policies.
- Add Drizzle migration dropping the `apikey` table and remove `apikey.mintedByDeviceSessionId` cascade handling from `src/auth/deviceSessions.ts`.
- Remove any remaining `apikeys:*` scope references from `src/core/auth/scopes.ts`, role bundles, `docs/scopes.md`, and OpenAPI security schemes (`auth.api-keys` absent from `/v1/system/version`).
- Delete API-key tests and add regression test confirming `Authorization: Bearer olld_…` is rejected as an ordinary 401 `invalid_token`.
- Update `docs/STATE_MACHINES.md` (remove API key section/references and update credential provenance & idempotency principal-kind notes) and `AGENTS.md` (remove API-key wording from the `writeEvent` rule).
- Update docs (`README.md`, `src/llms.txt` if applicable) to point headless integrations to OAuth `client_credentials` service accounts (external IdP from #7, built-in IdP from #17).
- Regenerate `openapi.json` and `docs/scopes.md`.

### Out of scope
- Built-in IdP service-account CLI and `client_credentials` grant (#17).
- Replacing device sessions with truck-bound device credentials (#12).
- Removing legacy session bearer routes (#18).

## Acceptance Criteria
- Zero references to `olld_`, `apikey`, `@better-auth/api-key`, `principalFromApiKey`, or `apikeys:write:self` remain in `src/` or `openapi.json`.
- `Bearer olld_…` returns 401 `invalid_token`; `/v1/users/{id}/api-keys` returns 404.
- `docs/STATE_MACHINES.md` updated in the same PR.
- `npm run lint`, `npm run typecheck`, `npm test`, `npm run openapi` (zero drift), `npm run build`, and runtime image gate pass.
