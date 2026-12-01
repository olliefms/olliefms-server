# Plan (#18): `chore(auth): remove the legacy session bearer`

- **ADR:** `docs/adr/0001-auth.md` (§2, §3.1, §10)
- **Chain item:** #18
- **Needs:** #16 (built-in IdP usable end to end), #12 (truck-bound device credentials replaced device-minted legacy sessions)
- **Compatibility:** **Pre-GA breaking** (removes legacy session-as-bearer authentication and `/v1/auth/*` routes)
- **State machines doc update:** Yes (`docs/STATE_MACHINES.md` — remove legacy session-as-bearer states; keep IdP `/idp` session states)

## Goal

Complete the transition to OAuth 2.1 / OIDC JWTs and truck-bound `olldv_` credentials by deleting `/v1/auth/sign-in`, `/v1/auth/unlock`, forwarded `/v1/auth/*`, and core session-as-bearer credential resolution.

## Scope Lock

### In scope
- Delete `/v1/auth/sign-in`, `/v1/auth/unlock`, forwarded `/v1/auth/*` routes, and legacy session-as-bearer resolution from the core credential resolver (`src/core/auth/`).
- Ensure core credential resolution handles strictly:
  1. `Bearer olldv_…` (truck-bound device credential)
  2. `Bearer <compact JWS>` (`IssuerVerifier` for the single configured issuer)
  3. Anything else / absent → `anonymous` (401 with `WWW-Authenticate`).
- Remove leftover legacy sign-in / role-narrowing session code and obsolete tests; add regression tests verifying `/v1/auth/sign-in` and `/v1/auth/unlock` return 404 and legacy session tokens return 401 `invalid_token`.
- Update `docs/STATE_MACHINES.md`, `AGENTS.md` (clean up any remaining legacy sign-in/API-key phrasing), `README.md`, `src/llms.txt`, and regenerate `openapi.json`.

### Out of scope
- Built-in IdP `/idp` session cookies (those belong to the authorization server under `src/idp/` and remain).
- Multi-IdP testcontainers CI matrix and operator docs (#19).
- Optional token introspection (#20) or backlog provisioning hook (#21).

## Acceptance Criteria
- Legacy `/v1/auth/sign-in`, `/v1/auth/unlock`, and forwarded `/v1/auth/*` routes are removed (404); legacy session cookies/tokens sent as Bearer to `/v1/*` return 401 `invalid_token`.
- Core credential resolver contains zero session-table or role-expansion paths.
- `docs/STATE_MACHINES.md`, `openapi.json`, and `src/llms.txt` updated with zero drift.
- `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build` pass.
