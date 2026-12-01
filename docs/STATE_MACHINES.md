# State machines

Every stateful thing in olliefms-server, with its states, invariants, and transitions. Some machines are explicit (a column or a flag that names the state). Others are implicit (the state is a combination of rows, timestamps, and in-memory flags). The last section lists invalid states and transitions the code could actually reach, with evidence and their status.

Keep this file current. A change that adds a state, a transition, or a guard to any machine below updates its table in the same PR.

Baseline: `main` at c4cc30c (v3.0.0-alpha.2). Line references are to that commit unless they say otherwise.

## Contents

1. [User status](#1-user-status)
2. [Session](#2-session)
3. [Device session](#3-device-session)
4. [Credential provenance and the revoke cascade](#4-credential-provenance-and-the-revoke-cascade)
5. [Sign-in and unlock failure limiter](#5-sign-in-and-unlock-failure-limiter)
6. [API key](#6-api-key)
7. [Idempotency key](#7-idempotency-key)
8. [Event journal](#8-event-journal)
9. [Events listener connection](#9-events-listener-connection)
10. [SSE stream](#10-sse-stream)
11. [Boot](#11-boot)
12. [Admin CLI, admin API and their audit](#12-admin-cli-admin-api-and-their-audit)
13. [Principal](#13-principal)
14. [Credential resolution](#14-credential-resolution)
15. [Findings](#15-findings)

Notation: `→` is a transition, `[guard]` is a condition checked before it, and *terminal* means no transition leaves the state.

---

## 1. User status

Implicit. `user.status` is free text with default `active` (`src/db/schema/auth.ts`). It is set at creation (`src/auth/users.ts`), by the admin CLI (`src/cli/commands/user.ts`, section 12), or directly in the database. No HTTP API changes it.

| State | Meaning |
| --- | --- |
| Active | `status = 'active'` |
| Inactive | any other value; the CLI writes `disabled` |

A user is one half of a built-in **account**; the other half is its principal (section 13), which has its own status. The account is **active** only when both are active (`src/auth/account.ts`). Every credential below needs an active account, so either status alone cuts it off. The CLI shows an account as active or not, and shows both statuses when the two values differ.

| From (user, principal) | Event | To | Effect |
| --- | --- | --- | --- |
| (none) | `createUserAccount` (CLI `create-owner`, `user add`) | Active, active | One transaction writes the user and the principal. |
| any | CLI `user disable` [not the last active owner] | `disabled`, disabled | In one transaction: both statuses written, every session deleted and every device session revoked with its cascade (section 4). API keys stay and stop resolving. |
| account not active | CLI `user enable` | Active, active | In one transaction: both statuses written, every session deleted and every device session revoked with its cascade (section 4), as for `user disable`, so a session or device session committed after the disable is removed. Restores nothing. API keys, and passkeys no device created, stay and work again. This also re-enables an account only one half of which was disabled. |
| Active, active | CLI `user enable` | unchanged | Nothing is removed. |
| Active, any | user status changed in the database | Inactive, same | Nothing is deleted. Every credential below stops resolving. |
| Inactive, any | user status changed back in the database | Active, same | Credentials that were not deleted or revoked work again only if the principal is active too. |
| any, active or disabled | principal disable or enable, CLI or API (section 13) | same, as set | The user is not written. A built-in account is signed out on disable, and on enabling a disabled principal. |
| any, active or disabled | `setStatus` (section 13) | same, as set | Nothing is deleted. |

Migration `0018` gave every existing user a principal that is active only when the user's status was `active`. So for a user who was not active at the upgrade, changing `user.status` back in the database is not enough; `user enable` restores both.

Invariants, enforced at each use, not at the transition:

- An account that is not active resolves to the anonymous principal for sessions (`resolvePrincipal`, `src/auth/principal.ts`) and API keys.
- Unlock answers 401 without charging the limiter (`src/auth/deviceSessions.ts`, both pre-checks).
- Password sign-in verifies the password, keeps the charge, and answers 401 (`signInHandler`; `throttleForwardedSignIn` deletes the forwarded session).
- Passkey authentication deletes the minted session and answers 401 (`refuseInactivePasskeyAuthentication`, `src/app.ts`).
- No API key is created for it (404, as for no user).
- Open SSE streams end at the next heartbeat (`streamPrincipalLive`).

A user's **entitlement** is the scopes of their role bundles plus the catalog names in `extra_scopes`, computed per request (`entitledScopes`, `src/auth/roles.ts`). A role name the server does not know grants nothing. A user whose entitlement is empty, no roles included, is still an authenticated principal: scoped routes answer 403, not 401. In the server, role names are read only in `src/auth/`; policies, route guards and field masks read scopes. The admin CLI also takes them as input and stores them. No public route creates a user or changes `roles`: sign-up is not forwarded and is disabled. The admin CLI does both (section 12).

Owner protection (`src/auth/ownerProtection.ts`). An owner is a user whose roles include `owner`; an active owner also has an active account, both statuses. An owner whose principal alone is disabled is not active, so it does not cover for another owner.

- **U1.** No CLI command or API route takes away the last active owner in built-in mode. `create-owner`, `user add --role owner`, `user disable`, `user role set|remove`, `user role add` when it names `owner`, and in built-in mode the `principal` commands and the principal disable and enable routes (section 13) take the transaction lock `OWNER_LOCK` before any user row. `user disable`, `user role set|remove`, `principal relink|unlink|disable` and the disable route refuse a change that would leave no active owner. A change to anyone else is allowed when no owner is active.
- **U2.** `create-owner` creates a user only when no user, active or not, holds `owner`, checked under `OWNER_LOCK`. Concurrent runs create one.
- **U3.** Break-glass: `user enable`, `user role add|set` and `user add --role owner` may grant or restore the role while other owners exist. A `role add … owner` and a `create-owner` run one after the other: a `create-owner` that comes second creates nothing, and a `role add` that comes second adds another owner. `user enable` does not take the lock, as it neither grants nor removes the role.
- **U4.** Over HTTP, creating an API key for a user who holds `owner`, active or not, or deleting that user's API key, device session or passkey, needs `system:admin`, held by that name, as well as `users:write`, unless the caller is a user session on its own account (`assertCanChangeUserCredentials`, `src/policy/users.ts`). The refusal is 403 `insufficient_scope` naming `system:admin`, whether or not the credential named exists. Reads need only what they did. The two delete routes read the role from the user row in the transaction of the delete, read committed, with the row locked `for share` before any device lock, so a grant or removal of the role in progress is waited for. Creation reads it before better-auth's insert, without a lock: a role granted between the two leaves a key whose stored scopes the caller held.
- Every transaction that takes the lock runs at read committed, whatever the database's default, so what it reads after the lock is current.
- A change made directly in the database is not guarded, and neither is `setStatus`: it knows nothing about roles. A caller that can disable an owner through it has to take `OWNER_LOCK` and check first. `user disable` does (U1) before it writes either status, and `setPrincipalStatus` (`src/auth/principalStatus.ts`) does for principals.

## 2. Session

Implicit. A `session` row plus its `scopes`, `device_session_id`, `expires_at`, and the owner's account status (both the user's and the principal's, section 1). Created by better-auth (password sign-in, forwarded sign-in, passkey authentication) or by unlock (`createSessionIssuer`, device path). `scopes` is NULL for a session that was not narrowed, otherwise the non-empty list the narrowing asked for (a check constraint refuses an empty array; the column has no default).

States:

| State | Row | Resolves to |
| --- | --- | --- |
| Full | `scopes IS NULL`, `device_session_id IS NULL` | user principal with the user's whole current entitlement (section 1) |
| Scoped | `scopes IS NOT NULL` | user principal with the listed scopes the current entitlement covers, possibly none, `scopedDown = true` |
| Device-bound | `device_session_id` set, device not revoked | user principal; credential routes refused |
| Orphaned | `device_session_id` set, device revoked or missing | anonymous |
| Dormant | owner's user or principal not active | anonymous |
| Expired | `expires_at <= now` | anonymous (better-auth) |
| Deleted | no row | anonymous; *terminal* |

| From | Event | Guard | To |
| --- | --- | --- | --- |
| (none) | `POST /v1/auth/sign-in` | password ok, account active (user and principal); `scopes` absent, or non-empty with every one covered by the entitlement | Full (absent) or Scoped. An empty or uncovered list is a 403 that undoes the limiter charge and writes no row; any other body field, `roles` included, is a 400 |
| (none) | forwarded `sign-in/username` / `sign-in/email` | password ok, account active | Full |
| (none) | `passkey/verify-authentication` | account active | Full |
| (none) | `POST /v1/auth/unlock` | PIN ok, device not revoked, account active | Device-bound (scopes = device scopes, NULL included) |
| any of the above | sign-in under a device-unlocked caller | signing-in user owns the device | Device-bound (ownership stamp, `databaseHooks.session.create.before`) |
| Device-bound | device or an ancestor revoked | | Deleted (the cascade deletes the row) |
| any | `sign-out` | | Deleted |
| any | CLI `user disable`, `user enable`, `user password set`, `user passkey reset`, `user sessions revoke` | | Deleted (every session of the user) |
| any | principal disable (CLI or API), or enable of a disabled one | a built-in principal | Deleted (every session of its user) |
| Full, Scoped, Device-bound | owner's user or principal made inactive | | Dormant |
| Scoped | the entitlement stops covering a listed scope | | Scoped, without that scope at resolution; the row is unchanged, and the scope returns if the entitlement does |
| any | migration `0014` (roles columns replaced by scopes) | `roles IS NOT NULL`, or bound to a device the migration revokes (section 3) | Deleted |
| any live | time passes `expires_at` | | Expired |

Invariants:

- **S1.** A session never resolves to more than the user is currently entitled to: effective scopes are the entitlement, or for a Scoped session the entries of `session.scopes` the entitlement covers, computed per request. `covers` (`src/core/auth/scopes.ts`) lets a held `X` cover `X:self`, never the reverse.
- **S2.** A session row never carries more scopes than its sign-in requested. The narrowed scopes are written on the INSERT. Before #16 (F7) the narrowing was written by a follow-up UPDATE.
- **S3.** A device-bound session never outlives its device: the session is inserted while holding the device row lock and after re-checking `revoked_at` (unlock), and revoke deletes sessions in the same transaction that sets `revoked_at`.
- **S4.** Credential management (enrol, API-key create and delete, passkey routes, credential delete) needs a Full session: not scoped, not device-bound, not an API key (`canManageCredentials`, `src/policy/credentials.ts`).
- **S5.** `scopedDown` is read from the column (`scopes IS NOT NULL`), never inferred from the effective set. A session narrowed to the whole entitlement stays Scoped.

Known gap: a revocation does not stop a request already past its checks. A password sign-in that verified the old password while `user password set` ran can insert its session after that commits, and that session is live. One that overlapped `user disable`, or a principal disabled by `setStatus`, leaves a Dormant session, which `user enable`, or enabling the disabled principal, deletes. A full session's request that overlapped a revocation can likewise enrol a device, register a passkey or create an API key afterwards. `user sessions revoke` run later, `user enable` of a disabled user, or enabling a disabled principal, removes the sessions and devices, with what those devices created. A passkey no device created stays until `user passkey reset`, and such an API key until it is deleted over HTTP. A request still running when either enable commits is not covered. The same holds for an admin request already past authentication when its caller is disabled: it completes.

## 3. Device session

Explicit columns, implicit state: `device_sessions.revoked_at`, `pin_failures`, `locked_until`, plus the limiter row `dev:<id>` (section 5). Code: `src/auth/deviceSessions.ts`.

`device_sessions.scopes` is set at enrolment and not changed afterwards: NULL (not narrowed) or a non-empty list, held by a check constraint. Unlock copies it onto the session it creates. Enrolment writes NULL for a Full session, which is the only session the credential guard admits (S4); a narrowed enroller with no scopes is refused rather than written as NULL.

Constants: lock for 15 minutes after failures 5, 10, and 15. Revoke at 20 failures.

States (`n = pin_failures`):

| State | Condition |
| --- | --- |
| Active(n) | not revoked, `locked_until` null or past, `0 ≤ n < 20` |
| Locked(n) | not revoked, `locked_until > now`, `n ∈ {5, 10, 15}` |
| Backoff | limiter row `dev:<id>` has `next_allowed_at > now` (orthogonal to Active and Locked) |
| Exhausted | not revoked, `n ≥ 20` (only between the 20th charge and its revoke) |
| Revoked | `revoked_at` set; *terminal* (rows are never deleted) |

Unlock runs as: pre-check without locks → prune limiter → transaction 1 (lock row, charge) → bcrypt compare outside any transaction → transaction 2 (revoke if exhausted) or transaction 3 (lock row, reset, insert session).

| From | Event | Guard | To | Side effects |
| --- | --- | --- | --- | --- |
| (none) | `POST /v1/auth/device-sessions` | Full session; parent device (if any) not revoked, locked | Active(0) | secret returned once, PIN bcrypt-hashed |
| any | unlock | unknown id, wrong secret, or revoked | same | dummy bcrypt, 401, no charge |
| Locked | unlock | | same | 423, no charge |
| any non-revoked | unlock | owner's user or principal not active | same | 401, no charge |
| Exhausted | unlock | | Revoked | cascade (section 4), 401 |
| Active, Locked expired | unlock | Backoff | same | 429, no charge |
| Active(n) | unlock, charged, wrong PIN | `n+1 ∈ {5,10,15}` | Locked(n+1) | `locked_until = now + 15 min` |
| Active(19) | unlock, charged, wrong PIN | | Revoked | transaction 2 re-locks, re-checks `n ≥ 20`, cascades |
| Active(n) | unlock, charged, wrong PIN | otherwise | Active(n+1) | |
| Active(n) | unlock, charged, correct PIN | not revoked, owner's user and principal active (re-checked under the device lock) | Active(0) | `last_unlock_at`, limiter row deleted, device-bound session inserted |
| any | `DELETE /v1/users/{id}/credentials/{credId}` | Full session; the user's own, or `users:write`, and for an owner's also U4 (section 1) | Revoked | cascade |
| any | an ancestor device revoked | | Revoked | cascade |
| any non-revoked | CLI `user disable`, `user enable`, `user password set`, `user passkey reset`, `user sessions revoke` | | Revoked | cascade, for every device of the user (`revokeUserCredentials`, `src/auth/revokeUser.ts`) |
| any non-revoked | principal disable (CLI or API), or enable of a disabled one | a built-in principal | Revoked | the same cascade, for every device of its user |
| any non-revoked | migration `0014` | `roles IS NOT NULL`, or minted by such a device at any depth | Revoked | cascade (section 4) |

Invariants:

- **D1.** Revoked is terminal and every transition into it runs the cascade in the same transaction, migration `0014` included.
- **D2.** A failure is charged before the PIN compare, so a crash after the charge keeps the failure, and a burst loses the admit check before anyone hashes.
- **D3.** A correct PIN also charges first, then resets. A correct PIN that lands on failure 5, 10, or 15 sets the lock and clears it in transaction 3.
- **D4.** A new session commits only while transaction 3 holds the device row lock and sees `revoked_at IS NULL`.

## 4. Credential provenance and the revoke cascade

Implicit tree. Device sessions, sessions, API keys, and passkeys record the device that minted them (`minted_by_device_session_id`, `session.device_session_id`). There are no foreign keys, because devices are revoked and never deleted.

`revokeDeviceTree` (`src/auth/deviceSessions.ts`):

1. Collect the root and its descendants breadth-first.
2. Lock every collected device row in id order.
3. Re-read children of the locked set and repeat until no new child appears, so a child committed before the locks is not missed.
4. Set `revoked_at` on all of them, then delete their sessions, API keys, and passkeys.

The admin CLI revokes every device of a user through `revokeUserCredentials`: it locks the user's row (`for no key update`, so an unlock can still insert its session), locks the live device rows in id order, runs the cascade on each, repeats until no live device is left, then deletes the user's remaining sessions. It reports how many devices, sessions, API keys and passkeys that removed. `user passkey reset` also deletes the named passkey, or all of the user's, after taking the device locks. API keys and passkeys that no device created are otherwise left alone.

Migration `0014` applies step 4 in SQL, with a recursive query for step 1, to every device with `roles IS NOT NULL` (already revoked ones too) and its descendants.

Invariants:

- **P1.** After a revoke commits, no session, API key, or passkey minted by any device in the subtree exists.
- **P2.** Enrol locks the parent row and refuses a revoked parent, so a child cannot be committed under a parent whose revoke has already locked it.
- **P3.** Locks are taken in id order, and unlock takes the device lock before the cascade does, so unlock and revoke do not deadlock (`test/integration/auth.revoke-during-unlock.test.ts`).

## 5. Sign-in and unlock failure limiter

Explicit row per key in `auth_failure`: `name:<username>`, `mail:<email>`, or `dev:<device id>` (`src/auth/accountLimit.ts`). After `n` failures the next attempt waits `min(900, 2^(n-1))` seconds.

| State | Condition |
| --- | --- |
| Absent | no row |
| Waiting(n) | `next_allowed_at > now` |
| Ready(n) | `next_allowed_at ≤ now` |
| Prunable | `next_allowed_at < now - 24 h` |

| From | Event | To | Notes |
| --- | --- | --- | --- |
| Absent | `chargeFailure` | Waiting(1) | single statement |
| Ready(n) | `chargeFailure` | Waiting(n+1) | |
| Waiting(n) | `chargeFailure` | Waiting(n) | returns `ok: false`, caller answers 429 without hashing |
| Waiting(n+1) | `undoCharge` (a non-401 outcome) | the prior row, or Absent | compare-and-set on `failures`, so it never undoes someone else's charge |
| any | `resetFailures` (success) | Absent | |
| Prunable | `pruneExpiredFailures` | Absent | at most 32 rows per call, `skip locked` |

Invariants:

- **L1.** At most one charge per wait window per key. The charge is one statement that locks the row (`for update`) and re-checks `next_allowed_at`.
- **L2.** Real and unknown identifiers share key shapes, so a key does not reveal whether an account exists.
- **L3.** A disabled account keeps its charge and looks like a wrong password.

Known and tracked: ADV-10, failed sign-ins letting someone lock a real user out of their account (#7).

## 6. API key

Implicit: `apikey` row (`enabled`, `expires_at`, `metadata.scopes`) plus the owner's account status (user and principal, section 1). Code: `src/auth/apiKeys.ts`, `resolvePrincipal`.

| State | Condition |
| --- | --- |
| Usable | row exists, enabled, not expired, owner's user and principal active |
| Disabled | `enabled = false` (better-auth; no route sets it) |
| Expired | `expires_at ≤ now` |
| Dormant | owner's user or principal not active |
| Deleted | no row; *terminal* |

| From | Event | Guard | To |
| --- | --- | --- | --- |
| (none) | `POST /v1/users/{id}/api-keys` | Full session; the user's own, or `users:write`, and for a user holding `owner` also U4 (section 1); owner's user and principal active; every requested scope covered by both the owner's entitlement and the caller's scopes. With none requested, the owner scopes the caller covers | Usable |
| any | `DELETE /v1/users/{id}/api-keys/{keyId}` | Full session; the user's own, or `users:write`, and for a user holding `owner` also U4 (section 1) | Deleted |
| any | minting device revoked, including by the admin CLI | | Deleted (cascade) |
| Usable | time passes `expires_at` | | Expired |
| Usable | owner's user or principal made inactive | | Dormant |

Invariants:

- **K1.** A key's scopes at use are the entries of `metadata.scopes` that the owner's current entitlement covers (`principalFromApiKey`).
- **K2.** A key cannot mint or delete credentials (S4).

ADV-5 (#13) was that a key carried its owner's roles, so role-based field masks could show it more than its minter could see. A principal no longer carries roles and field masks read scopes, which creation bounds by the minter.

## 7. Idempotency key

Explicit row in `idempotency_keys`, primary key `(key, principal_id)`. Code: `src/http/idempotency.ts`, used by every registered action (`src/actions/registry.ts`) and by principal disable and enable (`src/auth/principalAdmin.ts`, section 13), which run theirs at read committed.

### Before #14 (c4cc30c)

```
Absent --reserve (commit status 0)--> InProgress --action tx commits--> [response recorded] --> Completed
InProgress --action throws--> Absent (delete)
InProgress --recording the response throws--> Absent (delete)   <-- F1: the action already committed
InProgress --process dies--> InProgress for 24 h                  <-- F2: nothing deletes it
Completed (older than 24 h) --same key--> InProgress (reclaimed)
```

### Since #14

One transaction holds the reservation, the action, and the recorded response. A reserved row is visible only to its own transaction until it commits as Completed.

| State | Visible to others | Condition |
| --- | --- | --- |
| Absent | yes | no row |
| Reserved | no | inserted in the running action's transaction |
| Completed | yes | committed with the response status, the body, and the caller's `principal_fingerprint` |
| Stale | yes | Completed, `created_at` older than 24 h |
| Legacy in-progress | yes | `status = 0` committed by an older server |

| From | Event | Guard | To | Response |
| --- | --- | --- | --- | --- |
| Absent | request with key | | Reserved | runs the action |
| Reserved | action and response commit | | Completed | action result |
| Reserved | action throws, or commit fails | | Absent | the error |
| Reserved (another request's) | request with the same key | other ends within 5 s | waits on the insert, then reads the outcome | |
| Reserved (another request's) | request with the same key | still running after 5 s | unchanged | 409 `idempotency-in-progress` (`lock_timeout`, so a waiter holds a pool connection for at most 5 s) |
| (row seen on insert, gone on read) | same key | | inserts again, up to 3 times | runs the action |
| Completed | same key, same method and path | the caller may see the response (I5) | Completed | replays the stored response |
| Completed | same key, same method and path | the caller may not (I5) | Completed, unchanged | 422 `idempotency-mismatch`; the action does not run |
| Completed | same key, different method or path | | Completed | 422 `idempotency-mismatch` |
| Stale | same key | | Reserved (the row is reused under lock) | runs the action and records this caller |
| Legacy in-progress | same key | not stale | unchanged | 409 `idempotency-in-progress` |

Invariants:

- **I1.** An action with a key commits at most once per key per 24 hours. Its writes and its stored response commit together.
- **I2.** No committed row claims a request is running, so a crash cannot strand a key.
- **I3.** Keys are scoped per principal (`principal:<principal id>`), whatever credential it presents: its sessions, its API keys and its access tokens share one row per key, so a retry after a token refresh does not run again, and I5 decides whether another credential of the same principal may see the recorded response. A device is `device:<id>`. Before the external issuer verifier the scope was per credential kind (`user:<principal id>`, `apikey:<principal id>`). Rows written then no longer match: a retry of such a request within its 24 hours runs again.
- **I4.** A request waits at most `keyWaitMs` (5 s) for another request with the same key. The timeout covers only the key row; the action runs under the session's own `lock_timeout`.
- **I5.** A stored response was masked and reach-checked for the caller that ran the action, and a replay does neither again. `principal_fingerprint` records that caller's effective scopes (sorted) and `driverProfileId`. The response is replayed only to a caller that holds every recorded scope by that exact name and has the same `driverProfileId`, no link matching only no link. A caller that has gained scopes still gets it, as first recorded. A row with no fingerprint (written before the column, migration `0015`) is never replayed.

Not implemented yet: pruning old keys (spec §14, the maintenance job). Rows stay until the same key is reused after 24 hours.

## 8. Event journal

`events` is append-only: triggers reject UPDATE, DELETE, and TRUNCATE (migrations 0006, 0007). An AFTER INSERT trigger sends `pg_notify('olliefms_events', id)`, which Postgres delivers at commit (migration 0004). `writeEvent` (`src/events/journal.ts`) is the only writer.

Per row: Uncommitted → Committed (*terminal*), or Uncommitted → rolled back (the id becomes a permanent gap).

Invariants:

- **E1.** Committed rows never change.
- **E2.** Ids become visible in increasing order. A reader that has seen id `x` never later sees a committed id `< x`, which makes `id > cursor` a lossless resume (`Last-Event-ID`, `since`, list cursors).
  - Before #15, a bigserial drawn at insert let two writers commit out of id order (F3).
  - Since #15, `writeEvent` takes `pg_advisory_xact_lock(EVENTS_WRITE_LOCK)` before the insert. Event-writing transactions therefore commit in id order.
  - Cost: event-writing transactions serialize from their first `writeEvent` until commit, so write the event last in an action. Throughput, the unenforced write-last rule, and a lock-free alternative are on #19.
- **E3.** An event is written only when a handler calls `writeEvent`. Sign-in, unlock, credential revoke, API-key create and delete, and the admin CLI write no events.
- **E4.** An event's visibility is decided per entity kind (`registerEventVisibility`). An unregistered kind is visible to no one. Production registers none yet (tracked on #7).
- **E5.** For a session, `actor_id` is the principal id (`actor_kind = 'user'`). For an API key, `actor_id` is the key id and `on_behalf_of_user_id` is the principal id; the column keeps its name within API major 1. For an access token (external mode), `actor_id` is the principal id, `actor_kind` is its label for that request (`service` when `sub` equals the client id, otherwise `user`), and `on_behalf_of_user_id` is null. None has a foreign key. A built-in principal has its user's id, so older rows name the same principal.

## 9. Events listener connection

In memory, one per process (`src/events/listener.ts`). It holds a dedicated pool client running `LISTEN olliefms_events`.

| State | Condition |
| --- | --- |
| Connecting | `connect()` in flight |
| Listening | `client` set, handlers attached |
| Backoff | `reconnectTimer` set; delay doubles from 1 s to 30 s |
| Stopped | `stopped = true`; *terminal* |

`missedNotifications` (since #15) is set whenever LISTEN was not active: a failed connect, a failed LISTEN, or a connection error.

| From | Event | To | Effect |
| --- | --- | --- | --- |
| Connecting | connect and LISTEN succeed | Listening | backoff reset. Since #15, if `missedNotifications` is set, `onGap()` runs and the flag clears. |
| Connecting | connect or LISTEN fails | Backoff | flag set |
| Listening | client `error` (terminated, network) | Backoff | client released and destroyed, flag set |
| Backoff | timer fires | Connecting | |
| any | `stop()` | Stopped | UNLISTEN, release |

Invariants:

- **N1.** At most one active LISTEN client per listener. Stale error handlers from replaced clients are ignored.
- **N2.** Since #15, every period without LISTEN ends with `onGap()`. The bus also signals a gap when it cannot load a notified row. Before #15 both cases dropped events silently (F4).
- **N3.** The bus hands events to subscribers in id order. NOTIFYs arrive in commit order, E2 makes that id order, and the bus loads and delivers one notification at a time. A gap is queued behind loads already in flight, so it reaches subscribers before any later event. Before, each NOTIFY loaded its row concurrently, so a stream could write a later id first and resume past the earlier one (F8).

## 10. SSE stream

In memory, one per `GET /v1/events/stream` (`src/events/stream.ts`).

Flags: `buffering`, `stop`, `bufferOverflow`, `sentVisible`, `closeAndResume`, plus the `delivered` id set (capped at 1000) and the heartbeat timer.

| State | Meaning |
| --- | --- |
| Subscribed | subscribed to the bus before any read; live rows are buffered (cap 500) |
| Replaying | paging `id > cursor` in pages of 500, yielding and re-checking the principal between pages |
| Draining | replay finished short; buffered rows are written in arrival order, minus ids already delivered |
| Live | rows are written as the bus delivers them; a heartbeat re-checks the principal every 25 s |
| Ended | unsubscribed, timer cleared; *terminal* |

Opening a stream needs `events:read` (401 anonymous, 403 `insufficient_scope` without it, both before a stream is opened, with the challenges of section 14), as does `GET /v1/events`. Events are filtered with the principal the stream opened with, so the re-check also re-resolves that credential's current scopes (the user's roles and extra scopes with `session.scopes`, or the key's metadata with its owner), requiring the owner's user and principal both active, and ends the stream if any opening scope is no longer held by that exact name. Gained scopes are not picked up until the client reconnects.

On an access token (external mode, section 14) the stream also ends at the token's `exp`, with no leeway. A request whose token is already at or past `exp`, accepted elsewhere only by the clock leeway, is answered 401 `invalid_token` (`token expired`) before a stream is opened, HEAD included. One timer runs at a time: the next heartbeat, or `exp` when that comes first, never a delay over 2³¹−1 ms; the next timer is armed before a check runs, so a slow check delays neither. The heartbeat re-checks only that the principal row is still the one the token mapped to, `active`, and not a device; the token's scopes cannot change, so they are not re-read. The between-page check of a replay also stops at `exp`, and a live event that arrives after `exp` is not written, so `Last-Event-ID` stays before it and a reconnect with a new token replays it.

| From | Event | To |
| --- | --- | --- |
| (none) | request (not HEAD) | Subscribed → Replaying (when a cursor is given) or Draining |
| (none) | request with an access token at or past `exp` | (none): 401 `invalid_token` |
| Replaying | empty or short page | Draining (or Ended if the buffer overflowed) |
| Replaying | full page that sent a visible id | Ended (client resumes from that id) |
| Replaying | full page of hidden rows | Replaying (next page) |
| Draining | buffer written | Live |
| any | client abort | Ended |
| any | heartbeat or between-page check: principal not live (session gone or expired, device revoked, key gone, disabled or expired, user or principal not active) | Ended |
| any | an access token's `exp` passes (its own timer, no leeway) | Ended |
| any | heartbeat or between-page check: a scope the stream opened with is no longer held, or the key's metadata does not parse | Ended |
| any | bus gap (since #15) | Ended (client resumes with `Last-Event-ID`) |

Invariants:

- **T1.** No live frame is written after the buffer overflowed, so `Last-Event-ID` never moves past a row the stream dropped.
- **T2.** Each event id is written at most once per stream.
- **T3.** A stream never stays Live after missing events it cannot redeliver. Since #15, a bus gap ends it. A stream opened without a cursor that has not written a frame gives its client nothing to resume from, so it still loses the gap's events (#19).
- **T4.** A stream ends within one heartbeat of its principal losing access: through a credential, user status, principal status, or any scope it opened with. No query is added per event.
- **T5.** A stream opened with an access token never writes a frame after the token's `exp`.

Known and tracked on #12: heartbeat checks can overlap when the database is slow, and paging through hidden rows has no cap per request.

## 11. Boot

`src/boot.ts`, `src/index.ts`. Order: migrate → seed `install_id` → create auth → await LISTEN → build app → bind HTTP.

| Step | Concurrency rule |
| --- | --- |
| Migrate | Since #16, a session advisory lock (`MIGRATION_LOCK`) on one connection, with drizzle's migrator on that same connection. Before #16, two instances could both apply a pending migration and one boot failed (F5). |
| `install_id` | Since #16, insert-if-absent, then read. Before #16, a get-then-upsert let concurrent boots replace a stored id (F6). |
| LISTEN | A failed first connect continues into Backoff, so the server serves without live events until LISTEN succeeds. Since #15 that ends with a gap signal. |

Invariants:

- **B1.** Migrations run one instance at a time.
- **B2.** `install_id` is written once and never replaced.
- **B3.** Boot never contacts the identity provider. In external mode its discovery document and keys are fetched when the first token arrives (section 14).
- **B4.** In external mode with `OIDC_BOOTSTRAP_SUBJECT` set, boot reads whether a user or service principal exists after seeding `install_id`, and logs that the setting is ignored when one does. It is a read; it writes nothing and never logs the subject.

Migration `0018` creates the `principal` table, copies every user into it (section 13), and then adds the key from `user.id` to `principal.id`. It locks `user` against writes from the copy until it commits, and changes no user, session, device or API key. A server or CLI from before it, run against the migrated database, can no longer create a user, and its `user disable` and `user enable` write the user's status only.

The admin CLI does not boot: it seeds nothing and starts no listener. Before any command it compares the migration journal with `drizzle.__drizzle_migrations` (`src/cli/migrations.ts`) and exits 5 when a migration is pending, or when the database records one newer than the build. `--migrate` applies pending ones with `runMigrations`, under the same lock (B1).

---

## 12. Admin CLI, admin API and their audit

`olliefms` (`src/cli/`) changes users and their credentials from the host. Whoever can run it is the actor: there is no sign-in. `admin_audit` (`src/db/schema/adminAudit.ts`) records each mutating command: command, target, the OS user the process ran as, `ok` or `refused`, and a detail object.

The admin API's principal disable and enable routes (section 13) record to the same table, with `os_user` `(api)`, the caller's principal id in `actor_principal_id` (migration `0019`; NULL for the CLI and the server), and command `principal disable` or `principal enable`.

A command that changes a user locks the user row and then the principal row, both `for no key update`, and holds them to commit. Any transaction that writes both takes them in that order. `user disable` and `user enable` write both statuses in that transaction.

The `principal` commands (section 13) take, in built-in mode, the owner lock, then the user rows of every built-in pair the change touches (the principal's own and, for a relink to the built-in issuer, the target's), in id order, then the principal rows, in id order. They read whether an active owner exists before and after the change and refuse (`last-owner`) a change that takes the last one away. In external mode they take no owner lock and have no such guard, because roles live at the provider; `disable`, `relink` and `unlink` warn instead. `principal disable` and `enable` share `setPrincipalStatus` with the API: they write the principal's status, never the user's, sign a built-in account out (section 13), and refuse (`device-principal`) a device principal, as `relink` and `unlink` do. They then lock the account's device rows, after the principal row. `principal relink --map` writes one row per principal, all in one transaction, or one `refused` row per principal after it rolled back. `previousStatus` in the audit detail is the account's status as the CLI shows it. A user with no builtin principal, which only a change made in the database can produce, is shown as not active, and `disable` and `enable` fail without changing anything.

Per row: Uncommitted → Committed (*terminal* in ordinary use, A1), or Uncommitted → rolled back.

| Command outcome | Row |
| --- | --- |
| Change made, or nothing needed changing (`create-owner --if-none`) | `ok`, in the same transaction as the change |
| Refused, or the target not found | `refused` with `detail.refusal`, in its own transaction after the change rolled back |
| Usage error, or any other failure | none, and nothing changed |
| `create-owner` or any `user …` command while `OIDC_ISSUER` is set | none: exit 4 `managed_by_idp` before the arguments are checked or the database is opened |
| Read command, `oidc verify` and `oidc check` included | none |
| The server links a principal by verified email (section 13) | `ok`, command `provisioning link`, OS user `(server)`, in the transaction of the link |
| API disable or enable done, a call that changes nothing included | `ok`, in the transaction of the change |
| API disable or enable refused after `users:write` was checked: not found, device, self, owner without `system:admin`, last owner, relinked meanwhile, or an `Idempotency-Key` mismatch or still in progress | `refused`, `detail.refusal` the problem type, in its own transaction after any change rolled back |
| API response replayed under an `Idempotency-Key` | none |
| API call refused earlier (no credential, no `users:write`, body over the limit), or any other failure | none, and nothing changed |
| `GET /v1/principals` and `GET /v1/principals/{id}` | none |

Invariants:

- **A1.** Triggers refuse UPDATE, DELETE, and TRUNCATE from ordinary use (migration `0017`). The table owner (the role that ran the migrations) or a superuser can still disable or drop them, so the table is not tamper-proof.
- **A2.** A change and its row commit together or not at all.
- **A3.** `detail` holds only the fields listed per command in `src/cli/audit.ts`; an API row holds the principal id, `previousStatus`, the revocation counts (`revoked`), `refusal`, the kind of credential that acted (`credentialKind`: `user` for a session, `apikey` or `token`) and, for an API key, its id (`apiKeyId`). No password, hash, token or email address is recorded; a word containing `@` in free text such as `--reason` is replaced. Free text is otherwise stored as typed, up to 500 characters.
- **A4.** `target` is the user id. For a user that was not found it is the typed reference only if that is a UUID, otherwise null, so a secret typed in the wrong place is not stored. A refused `create-owner` or `user add` records the requested username. For a `principal` command, an API call and `provisioning link`, `target` is the principal id (null for a refused `principal add`, and for an API call naming something that is not an id), and a subject that contains `@` is recorded as `[address]`.

---

## 13. Principal

Explicit: `principal.status` (`src/db/schema/principal.ts`). One row per identity, keyed by `(issuer, subject)`. Code: `src/core/auth/directory.ts`.

A built-in account's principal has `issuer = 'builtin'`, `subject` = the user id as text, and the user's id as its own id. `builtin` is a stored sentinel, not a URL: migration `0018` needed no configuration to write it, a change of public URL orphans nobody, and no OIDC `iss`, which is a URL, can collide with it. It is never sent to a client or printed. Other principals will have ids of their own, so code finds an account's principal by `(issuer, subject)` and never assumes the two ids are equal.

A principal has two independent parts: its **status** and its **link**, the `(issuer, subject)` pair a credential is matched by.

| Status | Condition |
| --- | --- |
| Active | `status = 'active'` |
| Disabled | `status = 'disabled'` |

| Link | Condition | Matches |
| --- | --- | --- |
| Built-in | `issuer = 'builtin'`, `subject` a user id | that user's sessions and API keys, in built-in mode |
| Current | `issuer` = `OIDC_ISSUER` | that issuer's tokens with that `sub`, in external mode |
| Orphaned | any other issuer URL, or `builtin` in external mode | nothing |
| Unlinked | `issuer = 'unlinked'`, `subject` = the principal's id | nothing, and never linked by email |
| Device | `issuer = 'device'` | reserved for device principals (#12); no token; never linked, relinked, unlinked, disabled or enabled |

The CLI shows the built-in issuer as its URL (`PUBLIC_BASE_URL` + `/idp`) and never prints `builtin`. `principal list --orphaned` lists every principal whose issuer is neither the configured one (stored form) nor `device`, so unlinked ones too.

| From | Event | To | Effect |
| --- | --- | --- | --- |
| (none) | migration `0018`, user status `active` | Active, Built-in | one per existing user |
| (none) | migration `0018`, any other user status | Disabled, Built-in | |
| (none) | `createUserAccount` (CLI `create-owner`, `user add`) | Active, Built-in | in the transaction that creates the user |
| (none) | CLI `principal add --issuer I --subject S` | Active, the link named | refused (4) when the pair exists. Holds the bootstrap lock shared |
| (none) | bootstrap: a verified token, `sub` = `OIDC_BOOTSTRAP_SUBJECT` exactly, [no user or service principal exists] | Active, Current | any mode, no scope needed. Count and insert under the exclusive bootstrap lock, in one transaction. Kind `service` when `sub` = client id, else `user` |
| (none) | provisioning `create`, or `link-verified-email` with no match: a verified token with at least one catalog scope | Active, Current | `insert … on conflict (issuer, subject) do nothing`, then the row holding the pair is read back. Holds the bootstrap lock shared |
| Built-in, Orphaned | provisioning `link-verified-email`: a person's token whose verified email equals this row's (section 13, R9), [exactly one such row] | Current, status unchanged | compare-and-set on the old pair; `issuer`, `subject` and the display fields replaced; one `provisioning link` audit row; no event. A lost race starts resolution over (at most 4 tries) |
| any but Device | CLI `principal relink <principal> --issuer I --subject S`, or `--map FILE` | the link named | compare-and-set on the old pair; refused (4) when another principal holds the new pair. Keeps the id. Owner-guarded in built-in mode (section 12) |
| any but Device | CLI `principal unlink` | Unlinked | `subject` becomes the principal's id. Owner-guarded in built-in mode |
| any | CLI `user disable` | Disabled | with the user's status and the sign-out (section 1) |
| any | CLI `user enable` | Active | with the user's status (section 1) |
| any but Device | CLI `principal disable`, or `POST /v1/principals/{id}/disable` [not the last active owner in built-in mode; over HTTP also not the caller's own, and an owner only with `system:admin`] | Disabled | the principal's status; the user's is not written. A built-in account's sessions and device sessions are removed, whether or not the status changed. Streams end at the next heartbeat |
| any but Device | CLI `principal enable`, or `POST /v1/principals/{id}/enable` [over HTTP an owner only with `system:admin`] | Active | the principal's status. A built-in account that was disabled is signed out first; an active one keeps its sessions. It also needs its user active. Nothing at an identity provider changes |
| Active | `setStatus(id, 'disabled')` | Disabled | Nothing is deleted. Its credentials stop resolving at once. Not owner-guarded (section 1) |
| Disabled | `setStatus(id, 'active')` | Active | Credentials that were not deleted or revoked work again, if the user is active too |

There is no deleted state.

**Changing the status** (`setPrincipalStatus`, `src/auth/principalStatus.ts`, for the CLI and the API) runs in one read committed transaction and locks, in this order: `OWNER_LOCK` (built-in mode), the user row of a built-in principal, the principal row, then that user's devices. An owner, for this, is a built-in principal whose user holds the `owner` role, active or not, read from the locked row; only built-in mode knows one. A principal relinked between the first read and its lock is not changed (409 `conflict`; the CLI asks to run it again).

The API (`src/auth/principalAdmin.ts`) needs `users:write`, an API key included, and answers in this order: 404 `not-found`; 409 `device-principal`; 409 `cannot_disable_self`; 403 `insufficient_scope` naming `system:admin` for an owner the caller may not change; 409 `last_owner`. With an external issuer there is no owner guard: the server cannot know who holds `system:admin`. A change that changes nothing is 200. It accepts `Idempotency-Key` (section 7), matched on the path with the principal id in lower case, so a retry that changes the id's case replays. It writes no event.

**Resolving an unmapped subject** (`Provisioner`, `src/core/auth/provisioning.ts`), external mode only, for a token that passed every verifier check, on a route that is declared and not public:

1. Bootstrap, as above. When it does not apply (a user or service principal exists), go on.
2. `off`: 403 `principal_not_provisioned`, nothing written.
3. No catalog scope: 403 `principal_not_provisioned`, nothing written (bootstrap excepted).
4. `link-verified-email`, a token whose `sub` is not its client id: the candidate address is the token's `email` when `email_verified === true`, else, with `OIDC_USERINFO=auto`, userinfo's on the same terms. userinfo unavailable (timeout, network, 5xx, here or at discovery): 503 `dependency_unavailable`, nothing written. userinfo answers 401 or 403: 403 `principal_not_provisioned` (a fixed detail saying the provider refused to describe the user), nothing written, so a better token can still link. No verified address from it otherwise (any other 4xx, a `sub` mismatch, another unusable answer, no endpoint): create. More than one linkable row: 403 `principal_ambiguous`, nothing written, principal ids logged. Exactly one: link.
5. Otherwise create.

Whatever row comes back then gets the same checks as a mapped one: a device row or a pair that is not `(OIDC_ISSUER, sub)` is 403 `principal_not_provisioned`, a disabled row 403 `principal_disabled`.

Invariants:

- **R1.** `(issuer, subject)` is unique. `kind` is `user`, `service` or `device`, and `status` is `active` or `disabled`, all held by constraints.
- **R2.** Every user has a built-in principal. Migration `0018` and `createUserAccount`, the only paths that create a user, write it. The key from `user.id` to `principal.id` is deferred to commit, so a user without a principal of its id cannot be committed. A user whose `(builtin, id)` row is missing, which takes a change in the database, resolves to nobody.
- **R3.** Principals are never deleted. No code deletes one, and the database refuses to delete one a user references.
- **R4.** Email is never a key and is not unique. It is NULL, and unverified, unless it is a real address: a placeholder in the `.invalid` domain is never copied (`src/core/auth/email.ts`).
- **R5.** The stored sentinel `builtin` is never emitted. `/v1/me` shows null for a built-in account's issuer (`shownIssuer`); the CLI, and the principal routes in built-in mode, show the built-in issuer's URL in its place.
- **R6.** A principal has no roles. `kind`, and the `label` a resolved principal carries, are for audit and filtering and grant nothing.
- **R7.** `display_name` (the username, else the name, else the id), `username`, `name` and `email` are copied when the account is created. For an issuer's principal, the label is `preferred_username`, else `name`, else `sub`, from the token's claims, else from userinfo, copied at creation and at link time only (a link with neither keeps the row's label). Nothing syncs them afterwards.
- **R8.** Bootstrap creates a principal only while no principal of kind `user` or `service` exists, any issuer or status. It counts under the exclusive bootstrap lock; every other write that creates or links a principal while an issuer is trusted holds that lock shared, so the count cannot miss a row being written.
- **R9.** A link needs a verified address on both sides: the token's (or userinfo's) `email_verified === true`, and the row's `email_verified = true`, `kind = 'user'`, its email equal after trimming and lowercasing ASCII letters on both sides (`translate`, never `lower()`, whose Unicode case mapping folds distinct addresses together; a candidate with any character outside printable ASCII never links; no other folding; `.invalid` never), and its issuer neither `OIDC_ISSUER`, `device` nor `unlinked`. A token whose `sub` equals its client id is never linked. Linking never changes `status`.
- **R10.** Provisioning runs only after the token passed every check, only on a declared route that is not public, and never for a device. userinfo is called only by it, for a subject with no principal: never under `off`, never with `OIDC_USERINFO=off`, never for a client-credentials token, never for permissions (roles and scope in its answer are ignored), and with the token's own `sub` checked against its answer. One call runs at a time per subject and token (keyed by a hash of the token): one token's answer is never used for another. Its endpoint, from discovery, is kept for five minutes; a failed discovery, or an endpoint that may not be used, for 10 seconds. A refusal (401 or 403) matters only where linking needs the address; a lookup for display ignores it.
- **R11.** Unlinked and device principals are never linked by provisioning, and device principals are never relinked, unlinked, disabled or enabled by the CLI or the API.
- **R12.** No built-in session or device session that exists when a disabled principal is enabled through `setPrincipalStatus` survives it. API keys, and passkeys no device created, do.

`last_seen_at` is not written yet. The principal routes show it, so it is null for now; they show a built-in account's issuer as null in external mode.

## 14. Credential resolution

`resolvePrincipal` (`src/auth/principal.ts`) turns a request into one principal. Its `kind` is the credential presented; `principalId` is who it is, and is what events (section 8), idempotency keys (section 7), `/v1/me` and the driver profile lookup use. `userId` is the account, for the routes about that account; an access token has none.

The server runs in exactly one mode, fixed at boot by `OIDC_ISSUER` (`src/config.ts`).

### Built-in mode (`OIDC_ISSUER` unset)

| Presented | Needs | Resolves to |
| --- | --- | --- |
| `Authorization: Bearer` with a compact JWS (three dot-separated parts) | | refused: 401 `invalid_token` (`error_description="wrong issuer"`) on any route that needs a caller, the `/v1/auth/*` routes included. It is never handed to better-auth, whose own bearer values (a session token, or a token and its signature) never have three parts. The other public routes ignore it |
| `Authorization: Bearer olld_…` | a usable key (section 6) and an active account | `apikey` principal |
| any other session bearer or cookie | a live session (section 2), its device not revoked, and an active account | `user` principal |
| none, or anything that fails, including an error while resolving | | `anonymous`: protected routes answer 401 `unauthenticated`, `WWW-Authenticate: Bearer` |

An **active account** is the user's `status = 'active'` and the status `active` on the principal found by `(builtin, user id)` (`src/auth/account.ts`). The same condition guards device unlock, the three password sign-in routes, passkey authentication, `get-session` and the passkey routes, API-key creation for an owner, and the SSE re-check (section 10). A disabled principal answers as an inactive user does: 401, or 403 on the credential routes that tell a signed-in but inactive user so.

### Challenges

The problem-to-response mapper (`src/http/problems.ts`) is the one place `WWW-Authenticate` is made, from the problem type: `unauthenticated`, `invalid_token` and `insufficient_scope` get a `Bearer` challenge, and no other type does. In external mode it carries `resource_metadata="<API_RESOURCE>/.well-known/oauth-protected-resource"`; built-in mode serves no such document yet and leaves the parameter out. Every value is a fixed string, a catalog scope name with the prefix, or built from `API_RESOURCE`, never from the request.

A signed-in caller without a needed scope gets 403 `insufficient_scope` with `requiredScope` (and `alsoAccepted` where the route declares other scopes that admit it): the `requireScope` guard, action routes included, and the `users:read` and `users:write` checks on another user's resources (and on a caller's own for an API key). A wrong password or device secret is 401 `unauthorized`, with no challenge: it is not a bearer credential. A refusal that no scope would lift is 403 `forbidden`.

A CORS preflight (`CORS_ORIGINS` set) is answered before credential resolution, whatever its origin.

### External mode (`OIDC_ISSUER` set)

Only an access token from that one issuer authenticates. better-auth may be constructed but is never consulted: no session, cookie or API key is read, and the sign-in, `/v1/auth/*`, device-session, credential and API-key routes are not mounted (404, also for a credential route's declared path). The `auth.api-keys` and `auth.device-sessions` capabilities are not listed.

| Presented | Resolves to | A route that needs a caller answers |
| --- | --- | --- |
| no `Authorization` header (a cookie is ignored) | `anonymous` | 401 `unauthenticated`, `WWW-Authenticate: Bearer resource_metadata="…"`, no `error` |
| a header that is not `Bearer <value>`, or a value the verifier refuses | `anonymous` with a refusal | 401 `invalid_token`, `WWW-Authenticate: Bearer error="invalid_token", error_description="<fixed reason>", resource_metadata="…"` |
| a token judged while no usable key set exists | `anonymous` with a refusal | 503 `dependency_unavailable` with `Retry-After` |
| a good token, no principal `(OIDC_ISSUER, sub)`, and provisioning (section 13) refuses or does not apply (an undeclared route), or that row is a device | `anonymous` with a refusal | 403 `principal_not_provisioned`, no challenge |
| a good token, no principal, and its verified email matches more than one principal under `link-verified-email` | `anonymous` with a refusal | 403 `principal_ambiguous` |
| a good token, no principal, linking needs userinfo and it answers 401 or 403 | `anonymous` with a refusal | 403 `principal_not_provisioned`, its `detail` saying the provider refused to describe the user, no challenge |
| a good token, no principal, linking needs userinfo and it does not answer | `anonymous` with a refusal | 503 `dependency_unavailable` with `Retry-After: 10` |
| a good token, principal `disabled` | `anonymous` with a refusal | 403 `principal_disabled` |
| a good token, principal `active` | `token` principal | |
| any error while resolving | `anonymous` with a refusal | 500 |

A public route (declared `public`: `/v1/system/health`, `/v1/system/version`, `/openapi.json`, `/llms.txt`, `/.well-known/oauth-protected-resource`) is `anonymous` whatever was presented: its credential is not judged, so nothing is fetched, provisioned or refused. Another method on such a path is not public. The refusal never quotes the token.

The `token` principal carries the principal id, the issuer and subject, the client id (`client_id`, else `azp`), the display name from the row, the token's effective scopes, and its `exp`. Its `label` is `service` when `sub` equals the client id, otherwise `user`, computed per request: the row's `kind` is not rewritten and `last_seen_at` is not written. There is no principal cache, so a disable is seen on the next request.

**The verifier** (`IssuerVerifier`, `src/core/auth/issuer.ts`), in order: a bearer over 8 KiB; not three base64url parts; `iss` (read unverified) not exactly `OIDC_ISSUER`; `alg` outside `OIDC_ALGORITHMS`; no `kid` (string, at most 256 characters). None of these fetches anything. Then the key, the signature and the claims (`jose` `jwtVerify` with explicit algorithms, issuer, audiences, required `exp`, `sub`, `aud`, `iss`, and the clock tolerance for `exp` and `nbf`; an `iat` further ahead than the tolerance is refused too); `typ` (`id+jwt` and `logout+jwt` always refused; `at+jwt` required with `OIDC_REQUIRE_AT_JWT`); `sub` a non-empty string; the client (`client_id`, else `azp`; neither, or both differing, is refused); at least one well-formed scope claim (`scope` string, `scp` string or array of strings, or `OIDC_SCOPE_CLAIM` in either shape); the client allow-list. Effective scopes are the union of those claims, split on spaces, keeping only names with the prefix, stripped once, and only catalog names. Any unexpected error is a refusal.

**Issuer keys** (`RemoteJwks`), per process, in memory:

| State | Condition |
| --- | --- |
| Empty | nothing fetched yet (boot fetches nothing) |
| Fresh | the set was fetched under 5 minutes ago |
| Stale | 5 to 10 minutes old: a lookup starts a refetch, does not wait for it, and uses this set |
| Expired | 10 minutes old or more: unusable |
| Backing off | a fetch failed under 10 s ago: no new fetch is tried |

| From | Event | To |
| --- | --- | --- |
| Empty, Expired | a token reaches the key lookup, not backing off | one fetch for everyone waiting (discovery first, unless `OIDC_JWKS_URI` is set or it was already found) |
| Stale | a token reaches the key lookup, not backing off | the same one fetch, with nobody waiting on it for a `kid` the set holds |
| (fetch) | succeeds with at least one usable key | Fresh |
| (fetch) | fails: not 200, a redirect (never followed), over 10 s, over 256 KiB, not JSON, over 100 keys, no usable key, or discovery's `issuer` or `jwks_uri` wrong (a `jwks_uri` must be https when the issuer is) | Backing off; the last set stays until Expired; a discovered `jwks_uri` is forgotten |
| Fresh, Stale | a `kid` the set does not hold | wait for the fetch already running, else one refetch, started at most once every 30 s across all kids; otherwise 401 |
| any | a lookup finds no usable set | 503 `dependency_unavailable` |

A usable key is RSA, EC or OKP, has a `kid`, has `use` absent or `sig`, and carries no private member. A token's key must match its `kid` and fit its `alg` (and the key's own `alg`, when it names one). Header `jwk`, `jku`, `x5u` and `x5c` are never used.

## 15. Findings

Each finding was confirmed by a test that failed before its fix and passes after: F1–F8 on c4cc30c, F9 on #14's first version. Ranked by impact once Phase 1b registers actions; current production reachability is given separately.

| # | Finding | Machine | Impact | Reachable in production today | Issue | Status |
| --- | --- | --- | --- | --- | --- | --- |
| F1 | Recording an action's response after the action committed: if the record fails, the key is deleted and a retry runs the action again | Idempotency key | High: double-applied writes from outbox retries | No (production registers no actions) | #14 | Fixed |
| F3 | Event ids commit out of id order, so a cursor at the higher id skips the lower one forever | Event journal | High: silent, permanent loss for resuming clients and list readers | No (no events are written yet) | #15 | Fixed |
| F8 | The bus loads notified rows concurrently, so live frames go out of id order and a failed load's gap can follow a later frame; either lets a resuming client skip an event | Listener, SSE stream | High once events flow: the same silent loss as F3, through live delivery | No (no events are written yet) | #15 (found in review of #17) | Fixed |
| F4 | LISTEN reconnect or a failed row fetch drops NOTIFYs, and open streams stay Live without them | Listener, SSE stream | Medium-high: silent loss until the client happens to reconnect | The deaf state, yes (database restart or failover); nothing to lose yet | #15 | Fixed |
| F2 | A committed `status = 0` reservation is stranded by a crash and answers 409 for 24 h; a mid-run retry also gets 409 | Idempotency key | Medium: the outbox cannot complete for a day | No | #14 | Fixed |
| F9 | Since #14, a duplicate request waits with no limit on the key row, holding a pool connection | Idempotency key | Medium: retries of a slow action can exhaust the pool of 10 | No | #14 (found in review of #17) | Fixed |
| F5 | Concurrent boots both apply a pending migration; one fails | Boot | Low-medium: failed boot, recovers on restart | Yes, with two instances | #16 | Fixed |
| F6 | Concurrent boots replace `install_id` after another instance read it | Boot | Low: nothing consumes it yet | Yes, with two instances | #16 | Fixed |
| F7 | Scoped sign-in inserts a full-role session, then narrows it; a failed UPDATE leaves the full-role row | Session | Low: the token is never returned | Yes, on a database fault | #16 | Fixed |

### Evidence

| # | Code at c4cc30c | Regression test |
| --- | --- | --- |
| F1 | `src/http/idempotency.ts` `finalize`: the `catch` deletes the key after `run()` has committed its own transaction in `src/actions/registry.ts` | `test/integration/idempotency.atomic.test.ts`: "does not run the action again when recording its response fails" (expected 1 run, got 2) |
| F2 | `src/http/idempotency.ts` `replayOrRun`: the `status = 0` insert commits before `run()` | same file: "answers a retry that arrives mid-run with the first response, not a 409" (got 409) |
| F3 | `src/events/journal.ts` `writeEvent`: a plain insert into a `bigserial` table | `test/integration/events.delivery-gaps.test.ts`: "never commits an id below one a reader has already seen" (skipped id 1) |
| F4 | `src/events/listener.ts` reconnect path; `src/events/bus.ts` `catch` that only logs | same file: "ends an open stream once the listener is back…" (stream stayed open, event never delivered) |
| F5 | `src/db/migrate.ts`; drizzle `PgDialect.migrate` takes no lock | `test/integration/boot.concurrent.test.ts`: "both finish migrating an empty database" (one rejected) |
| F6 | `src/boot.ts`: `if (!getSetting) setSetting` with an upserting `setSetting` | same file: "never replaces an install_id once one is stored" (7 distinct ids from 16 seeders) |
| F7 | `src/auth/signIn.ts` `signInHandler`: `createSession` then `update(session).set({ roles })`; the same in `createSessionIssuer` | `test/integration/auth.signin-roles-atomic.test.ts` (a `roles: null` row remained); since the move to scopes, `test/integration/auth.signin-scopes-atomic.test.ts` |
| F8 | `src/events/bus.ts`: each NOTIFY's `findFirst` runs concurrently | `test/integration/events.delivery-gaps.test.ts`: "does not deliver a later event while an earlier one is still loading" (got `[4, 3]`) and "reports a failed load before delivering anything after it" (later event delivered, no gap first) |
| F9 | `src/http/idempotency.ts` after #14: the key insert waits on the other transaction with no `lock_timeout` | `test/integration/idempotency.atomic.test.ts`: "answers 409 when the first request outlasts the key wait…" |

### Checked and not defects

- **Unlock with a correct PIN clears a lock set by a concurrent wrong PIN.** Both attempts were admitted before the lock existed, and the limiter allows only one charge per wait window, so this needs the two charges in separate windows. That is the intended outcome of a correct PIN (D3).
- **Deleting an already revoked device answers 204.** It re-runs an idempotent cascade. The credential list hides revoked devices.
- **A device's `passkey_id` can point to a deleted passkey.** Nothing reads it for authorization; unlock takes only a PIN.
- **Concurrent stale idempotency reclaims.** Before #14, a conditional UPDATE on `created_at` let only one reclaim win. Since #14, the row lock does the same.

### Known and tracked elsewhere

- ADV-10: the sign-in limiter can lock a user out of their account; the live write queue is unbounded for a slow reader; event visibility is not registered in production (all on #7).
- SSE heartbeat overlap, hidden-page cap, and the `referenceId::uuid` cast (#12).
- The global events write lock (throughput, the unenforced write-last rule) and streams with no cursor across a gap (#19).
