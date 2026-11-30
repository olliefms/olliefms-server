# Plan (#2): `refactor(auth): concrete scope catalog`

- **ADR:** `docs/adr/0001-auth.md` (§4)
- **Chain item:** #2
- **Needs:** none (first functional change)
- **Compatibility:** Internal / additive (local runtime behaviour unchanged; owner = 81 scopes (catalog minus hos:*, loads:read:self, positions:write); fleet_manager = owner minus system:admin)
- **State machines doc update:** No

## Goal

Establish a single, concrete, wildcard-free scope catalog (`src/core/auth/scopes.ts`) covering all 86 planned scopes, exact-match `hasScope`, `OIDC_SCOPE_PREFIX` wire conversion helpers, and automated catalog/bundle/route-walk tests, plus generated `docs/scopes.md`.

## Scope Lock

### In scope
- Add `src/core/auth/scopes.ts` exporting the complete 86-scope catalog from ADR-0001 §4.2, each with `name`, one-line `description`, `reach`, and metadata (`reserved: <PR>` for unbuilt routes including `loads:read:self`, `backlog: true` for `hos:read`/`hos:write`/`hos:read:self`, and service-account-only marker for `positions:write`).
- Replace wildcard matching in `hasScope` with exact match (`scopes.has(required)`). Remove runtime `*` and `resource:*` expansion; allow authoring shorthand only at module load/build time when constructing concrete bundle arrays in `roles.ts`.
- Implement `OIDC_SCOPE_PREFIX` configuration parsing and validation (default `olliefms:`; must be empty or match `^[a-z0-9][a-z0-9._-]*:$`, else boot error) plus `toWire` / `fromWire` helpers.
- Omit `apikeys:write:self`, `devices:write:self`, and `loads:settle` from the catalog (existing `/v1/users/{id}/api-keys` routes use `users:read`/`users:write` until #11 removes them; do not break existing API-key routes or tests in this PR).
- Ensure `loads:read:self` is present in the catalog marked `reserved` and held by no bundle; `hos:*` entries marked `backlog` and held by no bundle.
- Add unit tests asserting:
  - Every catalog name matches `^[a-z0-9][a-z0-9:._-]*$`.
  - Every default-prefixed name matches `^[a-z0-9][a-z0-9:._-]*$`.
  - `toWire` / `fromWire` prefix rules (prefixed accepted, unprefixed ignored when prefix is non-empty, empty prefix accepts plain names, invalid prefix fails boot).
  - Every role bundle references only catalog scopes and expands to concrete lists with no `*`.
  - Dispatcher bundle holds no `:self` scope; driver bundle holds no plain domain scope (excluding `notifications:*` and `me:*` once expanded in #3, or asserted after #3).
  - Route-walk test verifying every protected operation uses catalog scopes and every non-backlog catalog scope is either used or marked `reserved`.
- Add generator script and commit generated `docs/scopes.md` with a CI drift check matching `openapi.json`.

### Out of scope
- Switching policies or field masks off role checks (#3).
- Changing `/v1/auth/sign-in` body or driver bundle transitions (#3).
- Publishing `x-required-scopes` in `openapi.json` or adding `GET /v1/me` (#4).
- Adding the `olliefms` CLI (#4a) or removing API keys (#11).

## Acceptance Criteria
- All 86 catalog scopes exist with descriptions and metadata in `src/core/auth/scopes.ts`, and `docs/scopes.md` matches with zero drift.
- `hasScope` performs exact matching only; `*` and `resource:*` never match at runtime.
- Regex, prefix, bundle, and route-walk tests pass.
- `npm run lint`, `npm run typecheck`, `npm test`, `npm run openapi`, and `npm run build` pass.
