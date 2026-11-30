# Plan (#3): `refactor(policy): authorize on scopes, not roles`

- **ADR:** `docs/adr/0001-auth.md` (§2, §4.1–§4.3)
- **Chain item:** #3
- **Needs:** #2
- **Compatibility:** **Pre-GA breaking** (sign-in narrowing accepts `scopes` instead of `roles`)
- **State machines doc update:** Yes (session states: sessions carry scopes, not roles; a user who loses every role is still an authenticated principal and is no longer signed out; scoped routes answer 403)

## Goal

Stop authorization policies and field masks from reading role names. Expand legacy session roles to concrete scopes once at session resolution, add the `:self` reach helper and the write-side stop field rule helper, and move the driver bundle to concrete `:self` scopes.

## Scope Lock

### In scope
- Refactor all policies (`src/policy/**`) and field masks to read `principal.scopes` exclusively — never `roles`:
  - `rates:read` governs revenue-side rate/pricing field unmasking.
  - `pay:read` governs driver-side pay field unmasking.
- Ensure a principal with empty `roles` (but valid scopes) is no longer treated as `anonymous` (`principalFromUser` / session resolution).
- Removing a user's roles no longer signs them out or makes the session anonymous: the principal stays authenticated with its remaining entitlement (possibly empty, giving 403 on scoped routes).
- Add the `:self` reach helper in `src/policy/` implementing ADR-0001 §4.3:
  - Plain scope → `all`; `:self` scope only → `own` (resolving via driver profile or truck for a device); neither → deny with 403 naming the plain scope and listing the `:self` alternative.
  - List filtering vs single-record 404 semantics for `:self`.
- Add the write-side stop field policy helper in `src/policy/`:
  - Under `stops:write:self` (without `stops:write`), allow **only** ETA, actual arrival, and actual departure.
  - Any payload carrying another field (planned time, label, order) or attempting to add/remove a stop refuses the **entire** request with 403 naming `stops:write` (never silently strips fields).
  - Unit tests covering every allowed/forbidden field combination (route enforcement follows in R22).
- Legacy session path expands the user's roles to concrete scopes **once at session resolve**, so nothing downstream sees role names.
- Update `POST /v1/auth/sign-in` narrowing to accept `scopes` instead of `roles`, **preserving upstream #16's guarantee that narrowed scopes are written on the session `INSERT` and never via a follow-up `UPDATE`**.
- Replace `notifications:*` and `me:*` wildcards in bundles with explicit concrete scopes (`notifications:read`, `notifications:write`, `me:read`, `me:write`).
- Move the driver bundle from plain `trips:read` and `stops:write` to `:self` forms, adding `stops:read:self` and keeping no load scope.

### Out of scope
- Publishing `x-required-scopes` in OpenAPI or adding `GET /v1/me` (#4).
- Adding the `principal` table (#6) or extracting `src/idp/` (#13).
- Building domain routes for loads, trips, or stops (R21, R22).

## Acceptance Criteria
- No policy file under `src/policy/` imports or inspects role names.
- Scoped sign-in narrows by `scopes` atomically on session `INSERT` (regression test updated from #16).
- Unit/integration tests cover: Reach (`all` vs `own` vs denied), Authority (roles never grant beyond scopes), field masks (`rates:read`, `pay:read`), and the write-side stop field helper (allowed trio vs whole-request 403 naming `stops:write`).
- `openapi.json` and `docs/scopes.md` regenerated with zero drift; `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build` pass.
