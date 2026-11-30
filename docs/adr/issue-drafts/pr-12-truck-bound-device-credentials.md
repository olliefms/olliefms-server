# Plan (#12): `refactor(auth): truck-bound device credentials`

- **ADR:** `docs/adr/0001-auth.md` (§2, §3.1, §4.5, §5.2)
- **Chain item:** #12
- **Needs:** #8 (**must land before #18**, replacing device-minted legacy sessions)
- **Compatibility:** **Pre-GA breaking** (replaces driver-bound PIN device sessions with truck-bound secret-only device credentials)
- **State machines doc update:** **Yes** (`docs/STATE_MACHINES.md`)

## Goal

Replace driver-bound PIN device sessions with core-local, truck-bound `olldv_` device credentials that unlock with a 256-bit secret alone (no PIN, no lockout), enforce `devices:write` (owner/fleet only) for enrolment and management, preserve revoke-ends-streams guarantees, and add `device` CLI commands.

## Scope Lock

### In scope
- Add Drizzle schema and migration for truck-bound device credentials:
  - Each enrolled device creates a `device` `principal` (`issuer = 'device'`, `subject = <deviceId>`, `status = 'active'`) bound to one `truck_id` (stored as a plain identifier until R20 adds the trucks table, foreign key, enrolment validation, and roster table).
  - Hashed 256-bit device secret (shown once on enrol/rotate, never stored in plaintext, never returned in lists or logs) and hashed opaque `olldv_` bearer credential rows with `expires_at = now + DEVICE_CREDENTIAL_MINUTES` (default 60).
- Implement credential resolution for `Bearer olldv_…` in `src/core/auth/`:
  - Hashed lookup on every request (immediate revocation on device revoke, device principal disable, or truck disable once R20 exists).
  - Scopes = enrolled truck-device bundle (`me:read`, `trips:read:self`, `stops:read:self`, `stops:write:self`, `check-calls:read:self`, `check-calls:write:self`, `positions:write:self`, `blobs:read:self`, `blobs:write:self`) ⊆ enroller's token scopes (plain scope covers `:self`).
- Implement routes:
  - `POST /v1/devices` (enrol for a truck; requires issuer-token principal with `devices:write` — owner or fleet only; dispatcher and driver tokens refused 403; device cannot enrol another device).
  - `GET /v1/devices` and `GET /v1/devices/{id}` (`devices:read`; never returns secret).
  - `POST /v1/devices/{id}/unlock` (device secret only — **no PIN field**, no lockout state, no auto-revoke on wrong secret; returns 60-min `olldv_` bearer for silent renewal).
  - `POST /v1/devices/{id}/rotate-secret` (`devices:write`; invalidates old secret, shows new secret once).
  - `POST /v1/devices/{id}/revoke` or `DELETE /v1/devices/{id}` (`devices:write`; cascades to active `olldv_` bearers and ends open SSE streams immediately).
- Update `GET /v1/me` so a `device` principal receives its `truckId` (and empty/null roster placeholder until R20 wires the roster table).
- Remove device PIN, PIN length, 5/10/15/20-failure PIN lockouts, `dev:<id>` PIN counter, `devices:write:self`, and old device-session enrolment/unlock code.
- Add core CLI commands under `src/core/cli/`:
  - `olliefms device list [--truck T]`
  - `olliefms device revoke <id>` (ends open streams; audited in `admin_audit`, no events; no PIN or enrol CLI commands).
- Preserve revoke-ends-streams regression coverage (from #11/#17) and add `olldv_` expiry termination on open SSE streams.
- Update `docs/STATE_MACHINES.md` (replace old device-session and PIN-lockout state machines with truck-bound device credential state machine) and regenerate `openapi.json` and `docs/scopes.md`.

### Out of scope
- Trucks table, `truck_id` foreign key, truck-existence check at enrolment, and the seated roster table (R20).
- Action attribution columns (`actor`, `truckId`, `onBehalfOf` snapshot, `unattributed` empty-roster flag) on trips/stops/check calls/positions/documents (R22, R23, R24).
- Tablet UI states (client concern).
- Deleting `/v1/auth/sign-in` and forwarded `/v1/auth/*` (#18).

## Acceptance Criteria
- Tests cover ADR-0001 §9 *Device credentials* cases: `devices:write` required (owner/fleet allowed, dispatcher/driver 403), scopes ⊆ enroller's token, device cannot enrol or hold `assets:write`, secret-only unlock (no PIN field, no lockout state), secret shown once and never logged/listed, revoke and principal-disable end access and open SSE streams immediately, `olldv_` expiry ends SSE streams, `device list`/`device revoke` CLI audited.
- `docs/STATE_MACHINES.md`, `openapi.json`, and `docs/scopes.md` updated with zero drift.
- `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build` pass.
