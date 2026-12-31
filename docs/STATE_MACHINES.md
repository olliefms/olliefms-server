# State machines

Every stateful thing in olliefms-server, with its states, invariants, and transitions. Some machines are explicit (a column or a flag that names the state). Others are implicit (the state is a combination of rows, timestamps, and in-memory flags). The last section lists invalid states and transitions the code could actually reach, with evidence and their status.

Keep this file current. A change that adds a state, a transition, or a guard to any machine below updates its table in the same PR.

Baseline: `main` at c4cc30c (v3.0.0-alpha.2). Line references are to that commit unless they say otherwise.

## Contents

1. [User status](#1-user-status)
2. [Session](#2-session)
3. [Device](#3-device)
4. [Device credential](#4-device-credential)
5. [Sign-in failure limiter](#5-sign-in-failure-limiter)
6. [Idempotency key](#6-idempotency-key)
7. [Event journal](#7-event-journal)
8. [Events listener connection](#8-events-listener-connection)
9. [SSE stream](#9-sse-stream)
10. [Boot](#10-boot)
11. [Admin CLI, admin API and their audit](#11-admin-cli-admin-api-and-their-audit)
12. [Principal](#12-principal)
13. [Credential resolution](#13-credential-resolution)
14. [Built-in authorization server](#14-built-in-authorization-server)
15. [Findings](#15-findings)
16. [Account link](#16-account-link)
17. [Notification](#17-notification)
18. [Terminal](#18-terminal)
19. [Facility](#19-facility)
20. [Facility geocode](#20-facility-geocode)
21. [Job](#21-job)
22. [Driver](#22-driver)
23. [Truck and trailer](#23-truck-and-trailer)
24. [Seat and hitch](#24-seat-and-hitch)
25. [Customer](#25-customer)
26. [Load](#26-load)
27. [Trip](#27-trip)
28. [Invoice](#28-invoice)
29. [Check call](#29-check-call)
30. [Position and geofence](#30-position-and-geofence)
31. [Document](#31-document)
32. [Webhook and delivery](#32-webhook-and-delivery)
33. [Expense](#33-expense)

Notation: `→` is a transition, `[guard]` is a condition checked before it, and *terminal* means no transition leaves the state.

---

## 1. User status

Implicit. `user.status` is free text with default `active` (`src/db/schema/auth.ts`). It is set at creation (`src/idp/users.ts`), by the admin CLI (`src/idp/cli/user.ts`, section 11), by the admin API's `POST /v1/idp/users/{id}/disable|enable` (`src/idp/admin/users.ts`, the same operation, `src/idp/accountOps.ts`), or directly in the database. That operation is the IdP-to-core status hook: in the account's transaction it writes the user's status, then the principal's (`setStatus`), then signs the user out, so the next request with any of the user's tokens is refused.

| State | Meaning |
| --- | --- |
| Active | `status = 'active'` |
| Inactive | any other value; the CLI writes `disabled` |

A user is one half of a built-in **account**; the other half is its principal (section 12), which has its own status. The account is **active** only when both are active (`src/idp/account.ts`). Every credential below needs an active account, so either status alone cuts it off. The CLI shows an account as active or not, and shows both statuses when the two values differ.

| From (user, principal) | Event | To | Effect |
| --- | --- | --- | --- |
| (none) | `createUserAccount` (CLI `create-owner`, `user add`, `POST /v1/idp/users`, `IDP_BOOTSTRAP_OWNER_*` at boot) | Active, active | One transaction writes the user and the principal. |
| any | CLI `user disable` or `POST /v1/idp/users/{id}/disable` [not the last active owner; over HTTP not the caller itself, and the dominance rule (section 11)] | `disabled`, disabled | In one transaction: both statuses written, every session and refresh token deleted, and every consent to a client (section 14). |
| account not active | CLI `user enable` or `POST /v1/idp/users/{id}/enable` | Active, active | In one transaction: both statuses written and every session and refresh token deleted, as for `user disable`, so a session committed after the disable is removed. Restores nothing. Passkeys stay and work again. This also re-enables an account only one half of which was disabled. |
| Active, active | CLI `user enable` or the API's enable | unchanged | Nothing is removed. |
| Active, any | user status changed in the database | Inactive, same | Nothing is deleted. Every credential below stops resolving. |
| Inactive, any | user status changed back in the database | Active, same | Credentials that were not deleted or revoked work again only if the principal is active too. |
| any, active or disabled | principal disable or enable, CLI or API (section 12) | same, as set | The user is not written. A built-in account is signed out on disable, and on enabling a disabled principal. |
| any, active or disabled | `setStatus` (section 12) | same, as set | Nothing is deleted. |

Migration `0018` gave every existing user a principal that is active only when the user's status was `active`. So for a user who was not active at the upgrade, changing `user.status` back in the database is not enough; `user enable` restores both.

Invariants, enforced at each use, not at the transition:

- A disabled principal refuses every access token that resolves to it, 403 `principal_disabled` on the next request (`resolveBuiltinToken`, `src/core/auth/principal.ts`). The resource server reads the principal's status, not the user's: every disable path writes both.
- The authorization server issues no code, token or refresh for an account that is not active (user and principal, section 14), and the IdP sign-in page answers it as a wrong password, with one password operation.
- Writes that administer accounts or create something durable refuse a caller whose account is not active (U6).
- Open SSE streams of a disabled principal end at the next heartbeat (`streamPrincipalLive`).

A truck device (section 3) is not a credential of the account that enrolled it. Disabling that account, or any change to it, leaves the device working.

A user's **entitlement** is the scopes of their role bundles plus the catalog names in `extra_scopes`, computed per request (`entitledScopes`, `src/idp/roles.ts`). A role name the server does not know grants nothing. A user whose entitlement is empty, no roles included, is still an authenticated principal: scoped routes answer 403, not 401. In the server, role names are read only in `src/idp/`; policies, route guards and field masks read scopes. The admin CLI also takes them as input and stores them. No public route creates a user or changes `roles`: sign-up is not forwarded and is disabled. The admin CLI does both, and so does the admin API (`/v1/idp/users`, `users:write` and the dominance rule, section 11).

Owner protection (`src/idp/ownerProtection.ts`). An owner is a user whose roles include `owner`; an active owner also has an active account, both statuses. An owner whose principal alone is disabled is not active, so it does not cover for another owner.

- **U1.** No CLI command or API route takes away the last active owner in built-in mode. `create-owner`, `user add --role owner`, `user disable`, `user role set|remove`, `user role add` when it names `owner`, the bootstrap owner (section 10), `POST /v1/idp/users` with `owner`, `POST /v1/idp/users/{id}/disable`, `PUT /v1/idp/users/{id}/roles`, and in built-in mode the `principal` commands and the principal disable and enable routes (section 12) take the transaction lock `OWNER_LOCK` before any user row. The API's disable and roles routes refuse (409 `last_owner`) a change that would leave no active owner. `user disable`, `user role set|remove`, `principal relink|unlink|disable` and the disable route refuse a change that would leave no active owner. A change to anyone else is allowed when no owner is active.
- **U2.** `create-owner` creates a user only when no user, active or not, holds `owner`, checked under `OWNER_LOCK`. Concurrent runs create one.
- **U3.** Break-glass: `user enable`, `user role add|set` and `user add --role owner` may grant or restore the role while other owners exist. A `role add … owner` and a `create-owner` run one after the other: a `create-owner` that comes second creates nothing, and a `role add` that comes second adds another owner. `user enable` does not take the lock, as it neither grants nor removes the role.
- **U5.** Over HTTP (`/v1/idp/users`), every change to a user needs `users:write` and the caller's scopes to cover every scope the user holds before and after the change (a new user: after only), plain covering `:self`, judged from the locked rows (`assertCanChangeAccount`, `src/policy/accounts.ts`); granting or removing `owner` also needs `system:admin` by name. So an owner's account needs `system:admin`, nobody grants what they do not hold, and HTTP cannot create the first owner while none is active. A caller may change its own account under the same rule but not disable it.
- **U4.** Over HTTP, deleting another user's passkey needs `users:write` and the caller's scopes to cover every scope the user holds (as U5), and for a user who holds `owner`, active or not, `system:admin` by that name; the user's own account included (`assertCanChangeUserCredentials`, `src/policy/users.ts`; the own-session exemption went with #18). The refusal is 403 `insufficient_scope` naming `system:admin` or the first scope missing, whether or not the credential named exists. Reads need only what they did. The delete route reads the roles and extra scopes from the user row in the transaction of the delete, read committed, with the row locked `for share`, so a change of them in progress is waited for.
- **U6.** The caller of an account write is judged on its authority now (`src/core/auth/authority.ts`): in built-in mode, first in the write's read-committed transaction, its scopes are cut down to what its own account is entitled to now, and the account must be active (else 403 `principal_disabled`). `BuiltinAccounts.entitlement` (`src/idp/authority.ts`) takes `OWNER_LOCK`, then share locks the caller's user row and then its principal row, so no change of the caller's roles, extra scopes or status commits under the write. This covers every `/v1/idp/*` write and the `system:admin` reads, principal disable and enable, the credential delete, and device enrol, rotate and revoke. So an access token minted before a demotion cannot change accounts with what was taken away, and its `Idempotency-Key` replays are judged against the cut-down scopes (section 6). Within `IDP_ACCESS_TOKEN_TTL`, ordinary data routes and the `users:read` reads still trust the token's scopes. External mode: the external issuer's token is the authority.
- Every transaction that takes the lock runs at read committed, whatever the database's default, so what it reads after the lock is current.
- A change made directly in the database is not guarded, and neither is `setStatus`: it knows nothing about roles. A caller that can disable an owner through it has to take `OWNER_LOCK` and check first. `user disable` does (U1) before it writes either status, and `setPrincipalStatus` (`src/core/auth/principalStatus.ts`) does for principals.

## 2. Session

Implicit. A `session` row plus its `kind`, `expires_at`, and the owner's account status (both the user's and the principal's, section 1). Since migration `0029` the only sessions are the authorization server's own (`kind = 'idp'`, made by its sign-in at `/idp/sign-in`): a check constraint allows no other value and the column has no default, so a row written by anything else (the account store, `src/idp/accountStore.ts`, included) is refused. Its states, events and invariants are in section 14 "IdP session". This section keeps what holds of every session.

| From | Event | Guard | To |
| --- | --- | --- | --- |
| any | CLI `user disable`, `user enable`, `user password set`, `user passkey reset`, `user sessions revoke`, or the API's equivalents (`POST /v1/idp/users/{id}/sign-out` for the last) | | Deleted (every session of the user, and every refresh token the authorization server issued them, section 14) |
| any | principal disable (CLI or API), or enable of a disabled one | a built-in principal | Deleted (every session of its user) |
| any | migration `0014` (roles columns replaced by scopes) | `roles IS NOT NULL`, or bound to a device session the migration revoked | Deleted |
| any | migration `0021` (device sessions removed) | bound to a device session (`device_session_id` set), revoked or not | Deleted, before the column is dropped |
| any | migration `0029` (legacy session bearer removed) | `kind <> 'idp'` | Deleted, after the access and refresh tokens anchored to it |

Invariants:

- **S1–S5.** Retired with the legacy session bearer (#18): no session resolves to a principal, is narrowed, or manages credentials. A person's `/v1` credential is an access token (section 13).
- **S6.** No session other than an IdP session stands behind an authorization at the built-in authorization server (section 14, G2, I1): the database admits no other kind, and the readers still check `kind = 'idp'`.
- **S7.** No session is a `/v1` credential, in either mode. Sent as a bearer, a session token is a malformed token (401 `invalid_token`); `/v1` never reads a cookie; every `/v1/auth` path is 404 before anything is read (section 13).
- **S8.** What `idp.users.get` and `user show` count (`liveSignIns`, `src/idp/idpSession.ts`): `sessions`, those inside both limits of section 14; `signIns`, those plus each refresh token that is unused, unrevoked, unexpired and able to renew (it holds `offline_access`, or its session is not idle past its limit) and whose session is gone or past a limit. A grant whose session still stands is not counted twice.

Known gap: a revocation does not stop a request already past its checks. A sign-in that verified the old password while `user password set` ran can insert its session after that commits, and that session is live. `user sessions revoke` run later, `user enable` of a disabled user, or enabling a disabled principal, removes the sessions. A request still running when either enable commits is not covered. The same holds for an admin request already past authentication when its caller is disabled: it completes, and that includes a device enrolment. Revoking sessions does not revoke access tokens already issued: they last until they expire (section 13).

## 3. Device

Explicit: `device.revoked_at`, plus the status of the device's principal (section 12). Code: `src/core/auth/devices.ts`, routes in `src/core/http/devices.ts`, CLI in `src/core/cli/device.ts`. Rows are never deleted.

A device belongs to one truck (`truck_id`, a foreign key since migration 0034), not to a person. Its principal has the device's id, kind `device`, issuer `device`, subject the id as text, and the device's name as its display name; both rows are written in one transaction. No scopes are stored: they are worked out on every request from the settings of its truck and company (`src/core/auth/deviceScopes.ts`; until migration 0088 they were fixed at enrolment). `secret_hash` is the SHA-256 of a 256-bit secret, shown once in the enrol or rotate response and never stored, logged, audited or replayed. There is no PIN, no failure counter and no lockout.

| State | Condition |
| --- | --- |
| Active | `revoked_at` null, principal `active` |
| Disabled | `revoked_at` null, principal `disabled` |
| Revoked | `revoked_at` set (the principal is disabled with it); *terminal* |

| From | Event | Guard | To | Side effects |
| --- | --- | --- | --- | --- |
| (none) | `POST /v1/devices` | `devices:write`; a session or an access token, never a device; the caller covers every scope of the bundle (a plain scope covers its `:self` form; else 403 `insufficient_scope` naming the first missing); no `Idempotency-Key` (400) | Active | principal and device rows, secret returned once, `admin_audit` row `device enrol` |
| (none) | `POST /v1/devices/pair` with a code for a new device (section 54) | the code is waiting; its maker may still pair | Active | as enrolment, `enrolled_by` the maker; audit row `device pair` |
| Active | `POST /v1/devices/pair` with a code for this device (section 54) | the same; not revoked or disabled | same | as rotate; audit row `device pair` |
| Active, Disabled | `POST /v1/devices/{id}/rotate-secret` | `devices:write`, not a device, no `Idempotency-Key` | same | new secret returned once; `secret_rotated_at`; every credential deleted (section 4); audit row |
| Revoked | rotate | | same | 409 `device-revoked`, refused audit row |
| Active, Disabled | `POST /v1/devices/{id}/revoke` or CLI `device revoke` | `devices:write`, not a device (API) | Revoked | `revoked_at` set, every credential deleted, principal disabled, all in one transaction; audit row |
| Revoked | revoke | | same | `revoked_at` kept; any credential deleted again |
| Active | principal disable (API or CLI, section 12) | | Disabled | every credential deleted |
| Disabled | principal enable | | Active | every credential deleted again; the device unlocks with its secret |
| Revoked | principal enable | | same | 409 `device-revoked` (CLI exit 4) |
| Active | principal disabled by `setStatus` | | Disabled | nothing deleted; credentials stop resolving while it lasts |

Locks: the principal row, then the device row, both `for no key update`, by revoke, rotate and principal disable or enable. Unlock (section 4) holds the principal row `for share` and the device row `for no key update`, so a revoke, disable or rotation waits for an unlock in flight, and an unlock that comes second sees what they wrote.

Invariants:

- **D1.** Revoked is terminal. Every transition into it sets `revoked_at` once, deletes every credential and disables the principal in one transaction.
- **D2.** A device holds `me:read`, `positions:write:self` and the scopes of the features its truck's settings, else its company's, else the default, switch on; never one outside `TRUCK_DEVICE_SCOPES`, whatever is stored. A change counts from its next request and ends a stream that opened with a scope it lost within a heartbeat. A device can never enrol, pair, rotate or revoke a device, or change these settings, whatever it holds (the routes check the caller's kind as well as its scope).
- **D3.** No device secret, bearer or pairing code is stored, logged, put in an audit row or recorded for an idempotent replay: enrol and rotate refuse an `Idempotency-Key`, and only hashes are written.
- **D4.** A device is never a person's credential. Disabling or changing the account that enrolled it leaves it alone. Routes about accounts, credentials and principals refuse it whatever it holds.

## 4. Device credential

Explicit row in `device_credential`: one `olldv_` bearer from one unlock. Only `token_hash` (SHA-256) is stored, unique. Code: `src/core/auth/devices.ts`.

| State | Condition |
| --- | --- |
| Live | row present, `expires_at > now`, device not revoked, principal `active` |
| Suspended | row present and unexpired, principal disabled by `setStatus` (no code path that disables also leaves the row) |
| Expired | `expires_at <= now`; deleted at the device's next unlock |
| Deleted | no row; *terminal* |

| From | Event | Guard | To |
| --- | --- | --- | --- |
| (none) | `POST /v1/devices/{id}/unlock` | the secret matches (one constant-time compare on every path, an unknown id included); under the locks of section 3: device not revoked, principal active, secret still the stored one | Live, `expires_at = now + DEVICE_CREDENTIAL_MINUTES` (default 60, 1 to 1440, a boot error otherwise); `last_unlock_at`; the device's expired credentials deleted |
| (none) | unlock | anything else: unknown id, malformed id, wrong secret, revoked, disabled | (none): one 401 `unauthorized` for all, with no challenge and no limiter row |
| Live | time passes `expires_at` | | Expired |
| any | revoke, rotate, principal disable or enable of a disabled one | | Deleted |
| Live | principal disabled by `setStatus` | | Suspended |

Unlock is public and ignores any `Authorization` header; its body is `{secret}` and nothing else, capped at 64 KiB like the other public auth routes. Its response, and enrol's and rotate's, carry `Cache-Control: no-store`.

Invariants:

- **C1.** A bearer is hashed before any lookup and resolved on every request (section 13), so a revoke, rotation or disable is seen by the next one. There is no cache.
- **C2.** An unlock racing a revoke, rotation or disable leaves no bearer that outlives it: either the unlock commits first and the other deletes its row, or it waits and then refuses.
- **C3.** An open stream on a device bearer ends at `expires_at` and within one heartbeat of the credential, device or principal stopping being live (section 9).

## 5. Sign-in failure limiter

Explicit row per key in `auth_failure` (`src/idp/accountLimit.ts`, `src/idp/LIMITER.md`). The identifier is `name:<username>` (the `mail:<email>` rows of the removed `/v1/auth/sign-in/email` were deleted by migration `0029`). With a usable client address (`src/core/http/clientAddress.ts`) a password attempt is counted in two rows: the failure row `<identifier> net:<network>` (its /24, or its /56 for IPv6), and the identifier's pace row `pace:<identifier>`, unless the network is known: a row of `auth_known_network` under the failure row's key, written by a password success from that network within the last 90 days, makes the attempt skip the pace row entirely. Without one (no socket, or loopback) it is counted in the failure row `<identifier>` alone, as before #15. Device unlock writes no row: its secret is 256 random bits. Migration `0021` deleted the `dev:<device session id>` rows of the removed PIN limiter. After `n` failures the next attempt from that network waits `min(900, 2^(n-1))` seconds; a pace row admits one attempt per 2 seconds from all networks together. Passkey sign-in reads and writes no row.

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
| Waiting(n+1) | `undoSignIn` (an outcome after the charge that is neither a success nor a wrong-password 401, or an error) | pace: the prior row, or Absent. Failure row with a network: kept on a 4xx, the prior row on a 5xx or an error. Failure row without a network: the prior row | compare-and-set on `failures` and the exact `next_allowed_at`, so it never undoes someone else's charge |
| any | `resetFailures` (success) | Absent | the failure row the attempt was counted in, and the identifier's pace row |
| Prunable | `pruneExpiredFailures` | Absent | at most 32 rows per call, `skip locked` |
| pace Absent or Ready | an admitted attempt (`chargeSignIn`) from a network that is not known | pace Waiting (2 s) | after the failure row admitted it; a pace that refuses puts the failure row back (`undoCharge`); the attempt is held and charged again while the wait ends within 2.5 s (`admitSignIn`), else answers 429 |
| pace any | an attempt from a known network | unchanged | the pace is neither checked nor taken |
| known Absent or any | a password success with a network | known (now) | `auth_known_network` row for `<identifier> net:<network>` and the user; pruned (32 per write, `skip locked`) and ignored after 90 days |
| known any | `revokeUserCredentials` (password set, disable, session revoke), or a change of the user's username or email by any path (trigger, migration `0026`) | Absent | every row of the user; `user unlock` keeps them |
| any (every row of a user's username, every network, and its pace row) | `olliefms user unlock <user>` | Absent | audited (`rowsCleared`) |

Invariants:

- **L1.** At most one charge per wait window per key. The charge is one statement that locks the row (`for update`) and re-checks `next_allowed_at`.
- **L2.** Real and unknown identifiers share key shapes, so a key does not reveal whether an account exists.
- **L3.** A disabled account keeps its charge and looks like a wrong password.
- **L4.** Failures from one client network never delay an attempt from another network beyond the 2-second pace, and the pace never locks: an attempt refused by it changes no row. An attempt refused by its own network's wait never touches the pace row. An attempt that is neither a success nor a wrong password never keeps the pace; a refused (4xx) one keeps only its own network's charge, so a network sending them backs off and, once waiting, never touches the pace. A known network never waits for the pace.
- **L5.** `X-Forwarded-For` is read only from a socket peer in `TRUSTED_PROXIES` (`gateway` there is the container network's IPv4 gateway, resolved once at boot) that also sends `TRUSTED_PROXY_SECRET`, when one is set, in `X-OllieFMS-Proxy-Secret`; from any other peer it changes no key. A hop may carry a port; IPv4 written as IPv6 (mapped or compatible, dotted or hex) is that IPv4 address. Wrong proxy trust is reported, once per process: a loopback or private-range peer that is not trusted sending the header, a trusted peer sending it without the secret, and a trusted peer sending a hop that is not an address.

ADV-10 (#7, failed sign-ins locking a real user out): addressed by L4, the passkey path that never consults the limiter, and `user unlock`. A distributed attacker with many networks can still keep the pace row busy for networks that are not known (it slows, never locks; LIMITER.md states the budget); the per-network limiter below bounds each network's volume.

### Per-network limiter

In memory, per process: a token bucket per (class, client network) in `src/core/http/limiter.ts`, applied by `mountRateLimits` (`src/app.ts`) to the routes the core and the built-in module declare (`docs/design/rate-limiter.md` has the table). No row.

| From | Event | To | Effect |
| --- | --- | --- | --- |
| (no bucket) | a request of the class from the network | Bucket (burst − 1) | refused with 429 only when empty; a missing bucket starts full |
| Bucket | time passes | Bucket | refills at the class's rate, never above its burst; elapsed time is floored at 0 (monotonic clock) |
| Bucket (≥ 1 token) | a request that spends | Bucket (− 1) | the request goes on to the handler |
| Bucket (< 1 token) | a request that spends | Bucket | 429 with `Retry-After` and `Cache-Control: no-store`, before any body is read; the handler never runs |
| token-failure bucket | a token or revoke answer of 400 or 401 with `invalid_client` or `invalid_grant` | (− 1, floor 0) | the next request is refused while it is empty (checked with `peek`, which spends nothing) |
| Bucket | least recently used when the map holds 50 000 | (no bucket) | evicted; it comes back full |
| any | restart | (no bucket) | every bucket is gone |

Invariants:

- **R1.** A request spends at most one token in its class and at most one in `token-failure`; a refused request spends nothing more, and the limiter's own 429 is never a failure.
- **R2.** A per-network 429 changes no database row: it comes before the handler, so no `auth_failure`, pace or `auth_known_network` row is created, charged, reset or undone, and no device credential is issued.
- **R3.** `RATE_LIMIT=off` mounts nothing.
- **R4.** At most 50 000 buckets across every class; `peek` makes no bucket and does not move the eviction order.
- **R5.** Every request with no usable client network (no socket, loopback) shares one bucket per class. A page post whose Origin is not the issuer's spends nothing; a token, revoke or unlock request with an Origin that is neither the server's nor listed in `CORS_ORIGINS` is refused by its handler before any work and spends nothing; an authorize page request that is another site's subresource or frame (Fetch Metadata) is refused with the forbidden page and spends nothing.

## 6. Idempotency key

Explicit row in `idempotency_keys`, primary key `(key, principal_id)`. Code: `src/http/idempotency.ts`, used by every registered action (`src/actions/registry.ts`) and by principal disable and enable (`src/core/http/principals.ts`, section 12), which run theirs at read committed.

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
- **I3.** Keys are scoped per principal (`principal:<principal id>`), whatever credential it presents: its sessions, its access tokens and a device's bearers share one row per key, so a retry after a token refresh or a new unlock does not run again, and I5 decides whether another credential of the same principal may see the recorded response. Before the external issuer verifier the scope was per credential kind (`user:<principal id>`, `apikey:<principal id>`). Rows written then no longer match: a retry of such a request within its 24 hours runs again.
- **I4.** A request waits at most `keyWaitMs` (5 s) for another request with the same key. The timeout covers only the key row; the action runs under the session's own `lock_timeout`.
- **I5.** A stored response was masked and reach-checked for the caller that ran the action, and a replay does neither again. `principal_fingerprint` records that caller's effective scopes (sorted), `driverProfileId` and, for a device, `truckId`. The response is replayed only to a caller that holds every recorded scope by that exact name and has the same `driverProfileId` and `truckId`, no link matching only no link. A device is judged by its `truckId` alone: its scopes follow its company's settings, the route's scope is checked first, and a tablet repeating a write that counted must hear so though another feature was switched off since. A row written before `truckId` was recorded counts as no truck. A caller that has gained scopes still gets it, as first recorded. A row with no fingerprint (written before the column, migration `0015`) is never replayed. On the account routes that judge their caller's authority now (section 1, U6), the caller's effective scopes are that cut-down set, judged before the key is read: a response recorded before the caller lost a scope is not replayed to it (422), and a caller that no longer holds the route's scope is refused (403) before any replay.

Not implemented yet: pruning old keys (spec §14, the maintenance job). Rows stay until the same key is reused after 24 hours.

## 7. Event journal

`events` is append-only: triggers reject UPDATE, DELETE, and TRUNCATE (migrations 0006, 0007). An AFTER INSERT trigger sends `pg_notify('olliefms_events', id)`, which Postgres delivers at commit (migration 0004). `writeEvent` (`src/events/journal.ts`) is the only writer. Since #19, `writeEvent` in a transaction queues the row, and the transaction inserts it as its last statements, just before COMMIT (a `beforeCommit` hook, `src/db/commit.ts`); given the pool, it writes at once in a transaction of its own.

Per row: Queued (in memory, no id) → Uncommitted (inserted at commit) → Committed (*terminal*), or Queued → dropped when the transaction rolls back before commit (no id is drawn), or Uncommitted → rolled back (the id becomes a permanent gap).

Invariants:

- **E1.** Committed rows never change.
- **E2.** Ids become visible in increasing order. A reader that has seen id `x` never later sees a committed id `< x`, which makes `id > cursor` a lossless resume (`Last-Event-ID`, `since`, list cursors). `GET /v1/events?order=newest` pages the other way, and its first row's id is where a stream can be resumed from. Rows the caller may not see are left out after the page is read, so a short or empty page with a `nextCursor` is not the end.
  - `related=true` pages the events of one trip or load and of the records filed under it when the request is made (`src/events/related.ts`). It is a history to show, not a feed to resume: a document linked later brings its older events, below a cursor already passed.
  - Before #15, a bigserial drawn at insert let two writers commit out of id order (F3).
  - Since #15, `writeEvent` takes `pg_advisory_xact_lock(EVENTS_WRITE_LOCK)` before the insert. Event-writing transactions therefore commit in id order.
  - Since #19, the lock is taken at commit, not at `writeEvent`: a transaction's queued events and notifications are inserted, in the order queued, after its own work, under one lock taken just before them (`writeInIdOrder`). Writers serialize only over those inserts and the COMMIT. A writer holding the lock waits on nothing but its commit, so the lock is never part of a deadlock, and `writeEvent` may be called anywhere in a transaction. Before, the lock was held from the first `writeEvent` until commit, and an action that wrote its event before taking a row lock could deadlock with one that did the reverse.
  - A nested transaction (savepoint) refuses `writeEvent` and `createNotification`: rolling back the savepoint could not take the queued row back.
  - Decided on #19: the global lock stays (ordering by a post-commit sequencer, or a transaction-id visibility horizon, were the alternatives). The horizon needs cursors ordered by transaction id, not event id: a lower event id can belong to a transaction with a higher id that commits later. High-volume telemetry (vehicle positions) is not written to the journal.
- **E3.** An event is written only when a handler calls `writeEvent`. Sign-in, device enrol, unlock, rotate and revoke, credential revoke and the admin CLI write no events.
- **E4.** An event's visibility is decided per entity kind (`registerEventVisibility`). An unregistered kind is visible to no one. Production registers none yet (tracked on #7).
- **E5.** For an access token (either mode), `actor_id` is the principal id and `actor_kind` is its label for that request (`service` when `sub` equals the client id, otherwise `user`). For a device, `actor_kind` is `device` and `actor_id` its principal id (the device id); who sat in the truck is for the domain row that accepts the device's action to record. None of these sets `on_behalf_of_user_id`. Rows written by a legacy session (before #18) have `actor_kind = 'user'` and the principal id, as a token's do. `apikey` is a legacy `actor_kind`: rows written before API keys were removed keep it, with the key id in `actor_id` and the principal id in `on_behalf_of_user_id` (the column keeps its name within API major 1). Nothing writes that kind now, and those rows are served as written (E1). Neither id column has a foreign key. A built-in principal has its user's id, so older rows name the same principal. Since migration `0084`, `client_id` is the OAuth client whose access token acted (its address for a `metadata` client); null for a device, the system and older rows.
- **E6.** An event stores ids, never names. `actorName` and `clientName` are read with it (`src/events/names.ts`, `src/idp/clientNames.ts`), so they are today's names, and `clientName` is null once a client is removed, or with an external identity provider. A name a program chose for itself never stands alone: it is followed by the host of the program's address, or by `(unverified)`. A device, and a caller without `trips:read` who has a driver profile or any `:self` scope, gets both names only on its own events, so a driver's token narrowed to fewer scopes shows no more. The stream keeps a program's name for a minute, and sends an event without it if it cannot be read (`liveEventReader`).
- **E8.** An `<kind>.updated` event's payload carries `changed` (the names of the fields that changed), and `before` and `after` (each name's old and new value, in the record's API shape), built by `changePayload` from the view the kind's policy registers with `registerChangeView` (src/events/changes.ts); a store that writes an update event for a kind with no registered view throws. `GET /v1/events` serves `before` and `after` cut down to the names whose fields the caller's mask for that record shows (`presentEventPayload`), so a value hidden on the record is hidden in its events; `changed` is served whole. Stream frames carry no payload. Rows written before this rule have `changed` only, and are served as written (E1).

## 8. Events listener connection

In memory, one per process (`src/events/listener.ts`). It holds a dedicated pool client listening on two channels, `olliefms_events` and `olliefms_notifications` (since B1), started by one query. One connection means one state below for both: a period without LISTEN is a gap on both channels, and `onGap()` reaches the subscribers of both buses.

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
  - Since B1, a period without LISTEN is a gap on both buses (events and notifications), but a row that fails to load is a gap only on its own bus: a failed notification load ends notification subscribers and no events stream, and the reverse.
- **N3.** The bus hands events to subscribers in id order (and notifications likewise: one queue serves both channels, and section 17's lock makes notification commit order id order). NOTIFYs arrive in commit order, E2 makes that id order, and the bus loads and delivers one notification at a time. A gap is queued behind loads already in flight, so it reaches subscribers before any later event. Before, each NOTIFY loaded its row concurrently, so a stream could write a later id first and resume past the earlier one (F8).

## 9. SSE stream

In memory, one per `GET /v1/events/stream` (`src/events/stream.ts`) and one per `GET /v1/notifications/stream` (`src/notifications/routes.ts`). Since B1 both run the same lifecycle, `serveStream` (`src/events/sse.ts`); they differ only in the rows read after a cursor, which of them the caller may see, and the frame. Everything in this section holds for both. The notifications stream needs `notifications:read` instead of `events:read`, sees only the caller's own rows (live and replayed, section 17), and writes `event: notification` frames.

Flags: `buffering`, `stop`, `bufferOverflow`, `lastVisible`, `closeAndResume`, plus the `delivered` id set (capped at 1000) and the heartbeat timer.

| State | Meaning |
| --- | --- |
| Subscribed | subscribed to the bus before any read; live rows are buffered (cap 500) |
| Replaying | paging `id > cursor` in pages of 500, yielding and re-checking the principal between pages |
| Draining | replay finished short; buffered rows are written in arrival order, minus ids already delivered |
| Live | rows are written as the bus delivers them; a heartbeat re-checks the principal every 25 s |
| Ended | unsubscribed, timer cleared; *terminal* |

A truck device has a stream of its own, `GET /v1/me/changes/stream` (`src/me/changes.ts`), with this section's lifecycle and none of its rows: it sends the versions of what the tablet shows when it opens and whenever one differs, and ignores where `Last-Event-ID` points. It is one per device on each instance (`single`, `src/events/sse.ts`): a new one ends the last before the limit is counted. A bus gap makes it look again within 5 seconds instead of ending it. The rest of this section is about the events stream.

Opening a stream needs `events:read` (401 anonymous, 403 `insufficient_scope` without it, both before a stream is opened, with the challenges of section 13), as does `GET /v1/events`. The truck-device bundle holds no `events:read`, so a device gets 403. Events are filtered with the principal the stream opened with. Every caller is an access token or a device bearer (section 13), whose scopes cannot change, so the re-check reads none: a demotion reaches a stream when its token expires and the client reconnects with a new one (at most one access-token lifetime; disabling the principal ends it at the next heartbeat). Gained scopes are not picked up until the client reconnects.

On an access token (either mode, section 13) the stream ends at the token's `exp`, with no leeway; on a device bearer (either mode) at its `expires_at`, the same way, and its heartbeat re-checks that the same credential row still resolves: not deleted (revoke, rotation, disable), not expired, the device not revoked, the principal active. It still has to hold every scope the stream opened with, since its company can switch a feature off (section 3). A request whose token is already at or past `exp`, accepted elsewhere only by the clock leeway, is answered 401 `invalid_token` (`token expired`) before a stream is opened, HEAD included. One timer runs at a time: the next heartbeat, or `exp` when that comes first, never a delay over 2³¹−1 ms; the next timer is armed before a check runs, so a slow check delays neither. The heartbeat re-checks only that the principal row is still the one the token mapped to, `active`, and not a device; the token's scopes cannot change, so they are not re-read. The between-page check of a replay also stops at `exp`, and a live event that arrives after `exp` is not written, so `Last-Event-ID` stays before it and a reconnect with a new token replays it.

| From | Event | To |
| --- | --- | --- |
| (none) | request (not HEAD) | Subscribed → Replaying (from the cursor, or from the source's highest id with an id-only start frame when none is given) |
| (none) | request with an access token at or past `exp` | (none): 401 `invalid_token` |
| Replaying | empty or short page | Draining (or Ended if the buffer overflowed) |
| Replaying | full page that sent a visible id | Ended (client resumes after the page's last row, given in an id-only frame when the caller cannot see that row) |
| Replaying | full page of hidden rows | Replaying (next page) |
| Draining | buffer written | Live |
| any | client abort | Ended |
| any | heartbeat or between-page check: principal not live (a token's principal row no longer the one it mapped to, or not active; a device's credential deleted or expired, device revoked, principal not active) | Ended |
| any | an access token's `exp`, or a device bearer's `expires_at`, passes (its own timer, no leeway) | Ended |
| any | bus gap (since #15) | Ended (client resumes with `Last-Event-ID`) |

Invariants:

- **T1.** No live frame is written after the buffer overflowed, so `Last-Event-ID` never moves past a row the stream dropped.
- **T2.** Each event id is written at most once per stream.
- **T3.** A stream never stays Live after missing events it cannot redeliver. Since #15, a bus gap ends it. Since #19, a stream opened without a cursor reads the highest id its source has (after subscribing), replays after it, and sends it as an id-only frame (`id: N`, no data) before replaying. Live rows already buffered at or below that id are written just before the frame, and one arriving later is not written, so the ids a stream sends only go up. Its client therefore always has a `Last-Event-ID` to resume from. The id may be a row the caller cannot see; it reveals only how far ids have reached, as a list cursor already does. Before #19 such a stream lost the gap's events. A `since` or `Last-Event-ID` of 0 now replays from the start; before, 0 meant no replay.
- **T4.** A stream ends within one heartbeat of its principal losing access through its credential or its principal's status, and at its token's `exp` at the latest. A change of scopes is not seen before `exp` (since #18; a legacy session's stream used to end on one). No query is added per event.

Known and tracked on #12: heartbeat checks can overlap when the database is slow, and paging through hidden rows has no cap per request.

## 10. Boot

`src/boot.ts`, `src/index.ts`. Order: migrate → seed `install_id` → create auth and, in built-in mode, check the authorization server's signing key, then create the first owner from `IDP_BOOTSTRAP_OWNER_*` when set and the IdP has no users at all, then apply `IDP_CLIENTS_FILE` when set (section 14), then with `IDP_DCR=on` narrow every dynamic client's scopes to the OpenID Connect scopes and `IDP_DCR_SCOPES` (section 14, Dynamic registration) → await LISTEN → start the job runner unless `JOBS=off` (section 21) → build app → bind HTTP.

| Step | Concurrency rule |
| --- | --- |
| Migrate | Since #16, a session advisory lock (`MIGRATION_LOCK`) on one connection, with drizzle's migrator on that same connection. Before #16, two instances could both apply a pending migration and one boot failed (F5). |
| `install_id` | Since #16, insert-if-absent, then read. Before #16, a get-then-upsert let concurrent boots replace a stored id (F6). |
| LISTEN | A failed first connect continues into Backoff, so the server serves without live events until LISTEN succeeds. Since #15 that ends with a gap signal. |

Invariants:

- **B1.** Migrations run one instance at a time.
- **B2.** `install_id` is written once and never replaced.
- **B3.** Boot never contacts the identity provider. In external mode its discovery document and keys are fetched when the first token arrives (section 13). In built-in mode boot reads (and on first boot creates) the authorization server's signing key, and fails when that key cannot sign as configured (section 14, K2), then creates the bootstrap owner (B6), then applies `IDP_CLIENTS_FILE`, failing when the file does not parse (section 14, Client).
- **B5.** In built-in mode the module reads `IDP_LOGO_FILE` (a PNG, JPEG or WebP of at most 256 KiB, typed by its bytes) when it is created, and a bad file fails boot. Boot warns when `AUTH_LOCAL_SIGNIN=false` leaves an active owner with no passkey. The core (`limitWarnings`, after the module is loaded) warns when `TRUSTED_PROXIES` is empty in built-in mode or with `RATE_LIMIT=on`, when an entry has prefix 0, and says so when `RATE_LIMIT=off`. Config fails boot when `IDP_ISSUER`'s host is not `RP_ID` or a subdomain of it.
- **B6.** In built-in mode with `IDP_BOOTSTRAP_OWNER_USERNAME` and `IDP_BOOTSTRAP_OWNER_PASSWORD_FILE` set (both or neither, else config fails), boot reads whether any user exists. With one, it logs that the settings are ignored and never opens the file. With none, it reads the file (at most 4 KiB, UTF-8, one trailing newline dropped) and checks the username and the password's length, failing boot on a problem with a message that names the setting and never the value; then, in one read-committed transaction under the owner lock, it reads again and creates the owner only if there is still no user, with an `admin_audit` row `bootstrap owner` (OS user `(server)`). Two instances booting together create one owner. It logs the owner's username and id and that the file should be deleted, never the password.
- **B4.** In external mode with `OIDC_BOOTSTRAP_SUBJECT` set, boot reads whether a user or service principal exists after seeding `install_id`, and logs that the setting is ignored when one does. It is a read; it writes nothing and never logs the subject.

Migration `0018` creates the `principal` table, copies every user into it (section 12), and then adds the key from `user.id` to `principal.id`. It locks `user` against writes from the copy until it commits, and changes no user, session, device or API key. A server or CLI from before it, run against the migrated database, can no longer create a user, and its `user disable` and `user enable` write the user's status only.

Migration `0020` drops the `apikey` table, its rows and indexes. Every API key stops resolving, and there is no way back. It leaves `events` and `admin_audit` as they are (E5, A3). A server from before it, run against the migrated database, can no longer revoke a device or resolve an API key, so stop those first; an older CLI refuses to run (exit 5).

Migration `0029` removes the legacy session bearer's data (#18). Under an exclusive lock on `session`, `oauth_access_token`, `oauth_refresh_token`, `auth_failure` and `auth_known_network`, it deletes the access tokens anchored to a legacy session or to a refresh token that is, then those refresh tokens (deleting the session alone would set their `session_id` to NULL, and a refresh with no session is allowed, so they would work again), then every session whose `kind` is not `idp`, then the `mail:` limiter rows (`mail:<e>`, `mail:<e> net:<n>`, `pace:mail:<e>`) and known networks. It drops `session.scopes` and its two checks, and constrains `kind` to `idp`. IdP sessions, their refresh tokens and consents, passwords, passkeys and the `name:` rows stay. Stop servers from before it first: a legacy session one writes afterwards fails the check. An open stream on a legacy session lives on the old server, so it ends when that server stops; the client reconnects with a token and `Last-Event-ID`. An `offline_access` grant made in a legacy session that was already signed out before the upgrade has `session_id` NULL and cannot be told from an orphaned IdP grant, so it survives: run `user sessions revoke` for affected users.

Migration `0024` adds `session.kind` (section 2): every existing row becomes `legacy`, then the default is dropped, so a session written without a kind fails; two checks allow only `legacy` and `idp`, and never a narrowed `idp` session. A server from before it cannot write a session against the migrated database (its insert names no kind), so stop it first. An IdP browser session made by #14's test path (a legacy session under the IdP cookie) is no longer accepted at `/idp`: the browser signs in again.

Migration `0025` adds `auth_known_network` (section 5) and makes `passkey.credential_id` unique: it first deletes every later row of a duplicated credential id, keeping the oldest (by `created_at`, a missing one counting as newest, then `id`). A legacy passkey registration of a credential id already registered, to anyone, is refused 400 `PASSKEY_ALREADY_REGISTERED` (the plugin's `afterVerification` check, or the index for a registration racing past it). Migration `0026` adds a trigger on `user` that deletes a user's `auth_known_network` rows when the username or email changes.

Migration `0023` adds the authorization server's empty tables (section 14): `oauth_client`, `oauth_resource`, `oauth_client_resource`, `oauth_refresh_token`, `oauth_access_token`, `oauth_consent`, `oauth_client_assertion` and `jwks`. It changes no existing row.

Migration `0021` removes device sessions. Under an exclusive lock on `device_sessions`, `session`, `passkey` and `auth_failure`, so a server still running cannot commit a device-bound row in between, it deletes every session a device session unlocked, every passkey one registered and every `dev:` limiter row, then drops `session.device_session_id`, `passkey.minted_by_device_session_id` and the `device_sessions` table. No credential a device session made survives it. Migration `0022` adds the empty `device` and `device_credential` tables. A server from before them, run against the migrated database, can no longer sign in or resolve a session (its queries name the dropped columns), so stop it first.

The admin CLI does not boot: it seeds nothing and starts no listener. Before any command it compares the migration journal with `drizzle.__drizzle_migrations` (`src/cli/migrations.ts`) and exits 5 when a migration is pending, or when the database records one newer than the build. `--migrate` applies pending ones with `runMigrations`, under the same lock (B1).

---

## 11. Admin CLI, admin API and their audit

`olliefms` (`src/cli/`) changes users and their credentials from the host. Whoever can run it is the actor: there is no sign-in. `admin_audit` (`src/db/schema/adminAudit.ts`) records each mutating command: command, target, the OS user the process ran as, `ok` or `refused`, and a detail object.

The admin API's principal disable and enable routes (section 12) record to the same table, with `os_user` `(api)`, the caller's principal id in `actor_principal_id` (migration `0019`; NULL for the CLI and the server), the client whose token it used in `actor_client_id` (migration `0084`; NULL also for a device), and command `principal disable` or `principal enable`. So do the device routes (section 3): `device enrol`, `device rotate-secret` and `device revoke`, `target` the device id. The CLI's `device revoke` records `device revoke` with the OS user; `device list` records nothing.

A command that changes a user locks the user row and then the principal row, both `for no key update`, and holds them to commit. Any transaction that writes both takes them in that order. `user disable` and `user enable` write both statuses in that transaction.

The `principal` commands (section 12) take, in built-in mode, the owner lock, then the user rows of every built-in pair the change touches (the principal's own and, for a relink to the built-in issuer, the target's), in id order, then the principal rows, in id order. They read whether an active owner exists before and after the change and refuse (`last-owner`) a change that takes the last one away. In external mode they take no owner lock and have no such guard, because roles live at the provider; `disable`, `relink` and `unlink` warn instead. `principal disable` and `enable` share `setPrincipalStatus` with the API: they write the principal's status, never the user's, and sign a built-in account out (section 12). For a device's principal they lock the device row after the principal row, delete its credentials (section 4), and refuse (`device-revoked`) to enable a revoked device's. `relink` and `unlink` refuse (`device-principal`) a device principal. `principal relink --map` writes one row per principal, all in one transaction, or one `refused` row per principal after it rolled back. `previousStatus` in the audit detail is the account's status as the CLI shows it. A user with no builtin principal, which only a change made in the database can produce, is shown as not active, and `disable` and `enable` fail without changing anything.

Per row: Uncommitted → Committed (*terminal* in ordinary use, A1), or Uncommitted → rolled back.

| Command outcome | Row |
| --- | --- |
| Change made, or nothing needed changing (`create-owner --if-none`) | `ok`, in the same transaction as the change |
| Refused, or the target not found | `refused` with `detail.refusal`, in its own transaction after the change rolled back |
| Usage error, or any other failure | none, and nothing changed |
| `idp key rotate` | `ok`, `target` the new key's id, `detail` the new `kid`, its `alg` and the retired kids, in the transaction that makes the key (section 14). Never key material |
| `idp client add`, `remove`, `disable`, `enable`, `rotate-secret` | `ok`, `target` the client id, in the transaction of the change; `detail` the client id and, per command, its name, method, redirect URIs, scopes and first-party flag, or the refresh tokens and unspent codes (`codes`) removed, or `changed`. Never a secret or its hash. A client that was not found: `refused`, `target` null. `rotate-secret` of a public client: `refused` (`public-client`) |
| `idp service-account create`, `disable`, `enable`, `rotate-secret`, `delete` (CLI, or `/v1/idp/clients` on a service account) | `ok`, `target` the client id, in the transaction of the change; `detail` per command: name, client id, principal id, scopes, `allowPrivileged`, `authMethod`, `descriptionSet`; or `changed` and `principalBefore` (the principal's status before); never the secret, its hash or the description. Not a service account: `refused`, `target` null (exit 3 `service-account-not-found`). A refused scope (`unavailable-scope`, `privileged-scope`), a caller that does not cover the account (HTTP, `insufficient_scope`), or a principal gone (`service-principal-missing`): `refused` |
| `IDP_CIMD=on` gives metadata clients the scopes of `IDP_CIMD_SCOPES`, at boot or when a tenant is made ready (section 14) | one `ok` row `idp cimd scopes`, OS user `(server)`, `target` null, `detail.clients` the number changed, only when any changed |
| A metadata client is first seen (section 14) | none: the `oauth_client` row is the record |
| `IDP_DCR=on` narrows dynamic clients at boot (section 14) | one `ok` row `idp dcr narrow`, OS user `(server)`, `target` null, `detail.clients` the number changed, only when any changed |
| A dynamic client registers itself (section 14) | none: the `oauth_client` row (`kind`, `created_at`) is the record, and one log line |
| `IDP_CLIENTS_FILE` applied at boot | one `ok` row per client created or changed, command `idp client seed`, OS user `(server)`, `target` the client id, `detail` the client id, its name, and `created` or the list of fields `changed` (`secret` among them when it changed). Nothing for a client already as the file says |
| `create-owner`, any `user …` or `idp …` command while `OIDC_ISSUER` is set | none: exit 4 `managed_by_idp` before the arguments are checked or the database is opened |
| Read command, `oidc verify` and `oidc check` included | none |
| `IDP_BOOTSTRAP_OWNER_*` creates the first owner at boot (section 10, B6) | `ok`, command `bootstrap owner`, OS user `(server)`, `target` the new user id, `detail` the username, user id, roles and `created`, in the transaction that creates the owner. Nothing when users exist |
| The server links a principal by verified email (section 12) | `ok`, command `provisioning link`, OS user `(server)`, in the transaction of the link |
| API disable or enable done, a call that changes nothing included | `ok`, in the transaction of the change |
| API disable or enable refused after `users:write` was checked: not found, a revoked device's principal, self, owner without `system:admin`, last owner, relinked meanwhile, or an `Idempotency-Key` mismatch or still in progress | `refused`, `detail.refusal` the problem type, in its own transaction after any change rolled back |
| API device enrol, pairing code made or cancelled, pair, rotate, revoke or tablet settings change done | `ok`, in the transaction of the change |
| API device call refused after `devices:write` was checked: the caller is a device, an enroller missing a bundle scope, not found, revoked (rotate), or an `Idempotency-Key` mismatch or still in progress (revoke) | `refused`, `detail.refusal` the problem type, in its own transaction |
| Admin API user change (`/v1/idp/users`) done | `ok`, command as the CLI's (`user add`, `user disable`, `user enable`, `user role set`, `user password set`, `user sessions revoke`, `user password reset-link`) or the API's own (`user scope set`, `user passkey enrol-link`), `os_user` `(api)`, the caller's principal, `credentialKind`, in the transaction of the change |
| Admin API client change (`/v1/idp/clients`) done | `ok`, the CLI's `idp client …` command, `os_user` `(api)`, the caller's principal, `credentialKind` |
| Admin API user or client change refused after its scope was checked: not found, dominance (`insufficient_scope`), self, last owner, taken, reserved or ungrantable, local sign-in off, account inactive, public client, or an `Idempotency-Key` mismatch or still in progress | `refused`, `detail.refusal` the problem type, in its own transaction |
| A one-time link redeemed (section 16) | `ok`, command `user link redeem`, `os_user` `(server)`, `actor_principal_id` the user's own principal, `detail` the user, purpose, link id and what was signed out or the passkey id |
| API response replayed under an `Idempotency-Key` | none |
| API call refused earlier (no credential, no `users:write`, body over the limit), or any other failure | none, and nothing changed |
| `GET /v1/principals` and `GET /v1/principals/{id}` | none |

Invariants:

- **A1.** Triggers refuse UPDATE, DELETE, and TRUNCATE from ordinary use (migration `0017`). The table owner (the role that ran the migrations) or a superuser can still disable or drop them, so the table is not tamper-proof.
- **A2.** A change and its row commit together or not at all.
- **A3.** `detail` holds only the fields listed per command in `src/cli/audit.ts`; an API row holds the principal id, `previousStatus`, the revocation counts (`revoked`: `sessions` and `refreshTokens` for a built-in account, and `consents` on a disable; `deviceCredentials` for a device), `refusal` and the kind of credential that acted (`credentialKind`: `user` for a session or `token`). A device row holds the device and truck ids, `changed`, `credentialsDeleted`, `refusal` and `credentialKind`; never a secret or a hash. Rows written before API keys were removed are unchanged: `credentialKind` may be `apikey`, with the key's id in `apiKeyId`, and revocation details may count API keys; rows written before device sessions were removed may count `deviceSessions` and `passkeys`. No password, hash, token or email address is recorded; a word containing `@` in free text such as `--reason` is replaced. Free text is otherwise stored as typed, up to 500 characters.
- **A4.** `target` is the user id. For a user that was not found it is the typed reference only if that is a UUID, otherwise null, so a secret typed in the wrong place is not stored. A refused `create-owner` or `user add` records the requested username. For a `principal` command, an API call and `provisioning link`, `target` is the principal id (null for a refused `principal add`, and for an API call naming something that is not an id), and a subject that contains `@` is recorded as `[address]`.

---

## 12. Principal

Explicit: `principal.status` (`src/db/schema/principal.ts`). One row per identity, keyed by `(issuer, subject)`. Code: `src/core/auth/directory.ts`.

A built-in account's principal has `issuer = 'builtin'`, `subject` = the user id as text, and the user's id as its own id. `builtin` is a stored sentinel, not a URL: migration `0018` needed no configuration to write it, a change of public URL orphans nobody, and no OIDC `iss`, which is a URL, can collide with it. It is never sent to a client or printed. Other principals will have ids of their own, so code finds an account's principal by `(issuer, subject)` and never assumes the two ids are equal.

A principal has two independent parts: its **status** and its **link**, the `(issuer, subject)` pair a credential is matched by.

| Status | Condition |
| --- | --- |
| Active | `status = 'active'` |
| Disabled | `status = 'disabled'` |

| Link | Condition | Matches |
| --- | --- | --- |
| Built-in | `issuer = 'builtin'`, `subject` a user id | that user's sessions, in built-in mode |
| Built-in service | `issuer = 'builtin'`, `subject` a client id (never a UUID), kind `service` | that service account's `client_credentials` tokens, in built-in mode |
| Current | `issuer` = `OIDC_ISSUER` | that issuer's tokens with that `sub`, in external mode |
| Orphaned | any other issuer URL, or `builtin` in external mode | nothing |
| Unlinked | `issuer = 'unlinked'`, `subject` = the principal's id | nothing, and never linked by email |
| Device | `issuer = 'device'`, `subject` the device id | that device's `olldv_` bearers (section 4), in either mode; no token; never linked, relinked or unlinked |

The CLI shows the built-in issuer as its URL (`PUBLIC_BASE_URL` + `/idp`) and never prints `builtin`. `principal list --orphaned` lists every principal whose issuer is neither the configured one (stored form) nor `device`, so unlinked ones too.

| From | Event | To | Effect |
| --- | --- | --- | --- |
| (none) | migration `0018`, user status `active` | Active, Built-in | one per existing user |
| (none) | migration `0018`, any other user status | Disabled, Built-in | |
| (none) | `createUserAccount` (CLI `create-owner`, `user add`) | Active, Built-in | in the transaction that creates the user |
| (none) | `POST /v1/devices` (section 3) | Active, Device | kind `device`, in the transaction that creates the device |
| (none) | `idp service-account create`, or `POST /v1/idp/clients` with `kind: "service"` (section 14) | Active, Built-in service | kind `service`, `subject` the client id, an id of its own, in the transaction that registers the client (`createServicePrincipal`) |
| Built-in service | `idp service-account delete`, or `DELETE /v1/idp/clients/{id}` of a service account | Disabled, Unlinked | in the transaction that removes the client (`retireServicePrincipal`); its tokens resolve to nobody (401) and `principal enable` cannot revive them |
| Device | device revoke (section 3) | Disabled | with `revoked_at` and the credentials deleted |
| (none) | CLI `principal add --issuer I --subject S` | Active, the link named | refused (4) when the pair exists. Holds the bootstrap lock shared |
| (none) | bootstrap: a verified token, `sub` = `OIDC_BOOTSTRAP_SUBJECT` exactly, [no user or service principal exists] | Active, Current | any mode, no scope needed. Count and insert under the exclusive bootstrap lock, in one transaction. Kind `service` when `sub` = client id, else `user` |
| (none) | provisioning `create`, or `link-verified-email` with no match: a verified token with at least one catalog scope | Active, Current | `insert … on conflict (issuer, subject) do nothing`, then the row holding the pair is read back. Holds the bootstrap lock shared |
| Built-in, Orphaned | provisioning `link-verified-email`: a person's token whose verified email equals this row's (section 12, R9), [exactly one such row] | Current, status unchanged | compare-and-set on the old pair; `issuer`, `subject` and the display fields replaced; one `provisioning link` audit row; no event. A lost race starts resolution over (at most 4 tries) |
| any but Device | CLI `principal relink <principal> --issuer I --subject S`, or `--map FILE` | the link named | compare-and-set on the old pair; refused (4) when another principal holds the new pair. Keeps the id. Owner-guarded in built-in mode (section 11) |
| any but Device | CLI `principal unlink` | Unlinked | `subject` becomes the principal's id. Owner-guarded in built-in mode |
| any | CLI `user disable` | Disabled | with the user's status and the sign-out (section 1) |
| any | CLI `user enable` | Active | with the user's status (section 1) |
| any | CLI `principal disable`, or `POST /v1/principals/{id}/disable` [not the last active owner in built-in mode; over HTTP also not the caller's own, and an owner only with `system:admin`] | Disabled | the principal's status; the user's is not written. A built-in account's sessions, refresh tokens and consents (section 14), or a device's credentials, are removed, whether or not the status changed. Streams end at the next heartbeat |
| any | CLI `principal enable`, or `POST /v1/principals/{id}/enable` [over HTTP an owner only with `system:admin`; a device's only while the device is not revoked, else 409 `device-revoked`; in built-in mode a built-in account's only while its user is active, else 409 `user-disabled` (CLI exit 4), since a token is judged by the principal alone and enabling it would bring back the user's unexpired tokens: `user enable` enables both] | Active | the principal's status. A built-in account that was disabled is signed out first, and a disabled device's credentials are deleted again; an active one keeps them. Nothing at an identity provider changes |
| Active | `setStatus(id, 'disabled')` | Disabled | Nothing is deleted. Its credentials stop resolving at once. Not owner-guarded (section 1) |
| Disabled | `setStatus(id, 'active')` | Active | Credentials that were not deleted or revoked work again, if the user is active too |

There is no deleted state.

**Changing the status** (`setPrincipalStatus`, `src/core/auth/principalStatus.ts`, for the CLI and the API) runs in one read committed transaction and locks, in this order: `OWNER_LOCK` (built-in mode), the user row of a built-in principal, the principal row, then a device principal's device row. An owner, for this, is a built-in principal whose user holds the `owner` role, active or not, read from the locked row; only built-in mode knows one. The owner lock and the owner and last-active-owner answers come from the built-in identity provider (`OwnerGuard`, `src/idp/ownerProtection.ts`); the user-row lock and the sign-out are the core's own (`src/core/auth/builtinAccount.ts`), so they happen in either mode. A principal relinked between the first read and its lock is not changed (409 `conflict`; the CLI asks to run it again).

The API (`src/core/http/principals.ts`) needs `users:write` and a person or service (a device is 403 `forbidden` whatever it holds). In built-in mode the caller is first judged on its authority now (section 1, U6: 403 `principal_disabled` or `insufficient_scope`). It then answers in this order: 404 `not-found`; 409 `cannot_disable_self`; 403 `insufficient_scope` naming `system:admin` for an owner the caller may not change, or naming the first scope of a built-in account's entitlement (from its locked user row, `OwnerGuard.standing`) the caller does not cover (the dominance rule, section 1, U5); 409 `device-revoked`; 409 `last_owner`. With an external issuer there is neither owner guard nor dominance: the server cannot know who holds `system:admin` or what an external account holds. A change that changes nothing is 200. It accepts `Idempotency-Key` (section 6), matched on the path with the principal id in lower case, so a retry that changes the id's case replays. It writes no event.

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
- **R7.** `display_name` (the name, else the username, else the id), `username`, `name` and `email` are copied when the account is created. For an issuer's principal, the label is `name`, else `preferred_username`, else `sub`, from the token's claims, else from userinfo, copied at creation and at link time only (a link with neither keeps the row's label). Nothing syncs them afterwards.
- **R8.** Bootstrap creates a principal only while no principal of kind `user` or `service` exists, any issuer or status. It counts under the exclusive bootstrap lock; every other write that creates or links a principal while an issuer is trusted holds that lock shared, so the count cannot miss a row being written.
- **R9.** A link needs a verified address on both sides: the token's (or userinfo's) `email_verified === true`, and the row's `email_verified = true`, `kind = 'user'`, its email equal after trimming and lowercasing ASCII letters on both sides (`translate`, never `lower()`, whose Unicode case mapping folds distinct addresses together; a candidate with any character outside printable ASCII never links; no other folding; `.invalid` never), and its issuer neither `OIDC_ISSUER`, `device` nor `unlinked`. A token whose `sub` equals its client id is never linked. Linking never changes `status`.
- **R10.** Provisioning runs only after the token passed every check, only on a declared route that is not public, and never for a device. userinfo is called only by it, for a subject with no principal: never under `off`, never with `OIDC_USERINFO=off`, never for a client-credentials token, never for permissions (roles and scope in its answer are ignored), and with the token's own `sub` checked against its answer. One call runs at a time per subject and token (keyed by a hash of the token): one token's answer is never used for another. Its endpoint, from discovery, is kept for five minutes; a failed discovery, or an endpoint that may not be used, for 10 seconds. A refusal (401 or 403) matters only where linking needs the address; a lookup for display ignores it.
- **R11.** Unlinked and device principals are never linked by provisioning, and device principals are never relinked or unlinked by the CLI. A revoked device's principal is never enabled.
- **R12.** No built-in session, and no device credential, that exists when a disabled principal is enabled through `setPrincipalStatus` survives it. Passkeys do.

- **R13.** `last_seen_at` is when a credential of the principal was last accepted by `resolvePrincipal`, whatever the route then answers, in either mode and for every kind. Only `noteSeen` (`src/core/auth/directory.ts`) writes it, outside any request transaction, and only when the stored value is null or over five minutes old. It takes the row `for no key update skip locked`, so a request never waits for it, and leaves `updated_at` alone; a failure is logged and refuses nothing. It decides nothing: no access check reads it. Null means not since the server began recording it.

The principal routes show a built-in account's issuer as null in external mode.

## 13. Credential resolution

`resolvePrincipal` (`src/core/auth/principal.ts`) turns a request into one principal. Its `kind` is the credential presented; `principalId` is who it is, and is what events (section 7), idempotency keys (section 6), `/v1/me` and the driver profile lookup use. `userId` is the account, for the routes about that account; an access token and a device have none.

In either mode, `Authorization: Bearer olldv_…` is a device's bearer and is resolved first, before the JWS branch: it is hashed, looked up with its device and principal (section 4), and becomes a `device` principal (`principalId` and `deviceId` the device's id, `truckId`, the scopes its settings give it, the credential's id and `expiresAt`). Anything that does not resolve is 401 `invalid_token` (`error_description="invalid token"`) on a route that needs a caller; it never reaches an issuer's verifier. A device passes `requireScope` by those scopes: one a switched-off feature would give is 403 `tablet-feature-off`, naming the features, and every scope outside the truck bundle is 403 `insufficient_scope`; routes about accounts, credentials and principals refuse it with 403 `forbidden` whatever it holds. `/v1/me` answers it with kind `device`, issuer null, driver profile null, `truck: {id, unitNumber}`, `tablet` (its settings) and `roster`, the drivers seated in that truck now, by name (section 24).

The server runs in exactly one mode, fixed at boot by `OIDC_ISSUER` (`src/config.ts`).

### Built-in mode (`OIDC_ISSUER` unset)

| Presented | Needs | Resolves to |
| --- | --- | --- |
| `Authorization: Bearer olldv_…` | a device (above) | |
| `Authorization: Bearer <anything else>` | the built-in issuer's verifier (below) passes it, and the principal `(builtin, sub)` exists, is not a device and is active | `token` principal. Otherwise refused, as an external issuer's token is (section "External mode" below): 401 `invalid_token` with its fixed reason (a session token, an `olld_` value of the removed API keys, or anything that is not a JWS, is `malformed token`), 503 `dependency_unavailable` when no key set could be read, 403 `principal_not_provisioned` for a subject with no principal (nothing is ever provisioned), 403 `principal_disabled`. Public routes ignore a refusal |
| a header that is not `Bearer <value>` | | refused: 401 `invalid_token` (`malformed token`) |
| no `Authorization` header (a cookie is never read) | | `anonymous`: protected routes answer 401 `unauthenticated`, `WWW-Authenticate: Bearer resource_metadata="…"`, no `error` |
| any error while resolving | | `anonymous` with a refusal: 500 |

No session is a `/v1` credential (section 2, S7). Every method on `/v1/auth` and `/v1/auth/*`, in both modes, is answered 404 `not-found` naming the protected-resource metadata, before the body limits and the resolver (`src/core/http/retired.ts`): nothing is read, resolved, charged or provisioned. A public route, as in external mode, is not resolved at all.

**The built-in issuer's verifier** is `IssuerVerifier` with: issuer `IDP_ISSUER` exactly; audience `API_RESOURCE` (never `<API_RESOURCE>/mcp`, which the issuer reads as `API_RESOURCE`); any client; algorithms `RS256` and `ES256`; `typ: at+jwt` required; 60 s leeway; no extra scope claim. Its keys (`LocalJwks`, `src/core/auth/issuer.ts`) are the authorization server's published keys, read in process from its table through `BuiltinAccounts.issuer.loadKeys`, never fetched: read on first use and again after a minute, and again for a `kid` the set does not hold, at most every 5 s across all kids. A failed read keeps the last set; with none, 503. The `token` principal stores the `builtin` marker as its issuer (the stream re-check matches the row by it) and `/v1/me` shows `IDP_ISSUER` in its place. Its scopes are the token's, prefix-stripped and restricted to the catalog, exactly as for an external issuer: the account's roles add nothing.

An **active account** is the user's `status = 'active'` and the status `active` on the principal found by `(builtin, user id)` (`src/idp/account.ts`). It guards the IdP sign-in page, every code and token the authorization server issues (section 14), and the caller of a write that administers accounts or creates something durable (section 1, U6). A token's request reads the principal's status alone (403 `principal_disabled`); so a built-in account's principal is never enabled while its user is not active (section 12, 409 `user-disabled`), and every disable writes the principal's status. Only a change made directly in the database can leave the user disabled under an active principal, and a token issued before it then works on data routes until it expires.

### Challenges

The problem-to-response mapper (`src/http/problems.ts`) is the one place `WWW-Authenticate` is made, from the problem type: `unauthenticated`, `invalid_token` and `insufficient_scope` get a `Bearer` challenge, and no other type does. In both modes it carries `resource_metadata="<API_RESOURCE>/.well-known/oauth-protected-resource"`, on every `/v1` route. That document names `OIDC_ISSUER`, or in built-in mode `IDP_ISSUER`, as the authorization server. Every value is a fixed string, a catalog scope name with the prefix, or built from `API_RESOURCE`, never from the request.

A signed-in caller without a needed scope gets 403 `insufficient_scope` with `requiredScope` (and `alsoAccepted` where the route declares other scopes that admit it): the `requireScope` guard, action routes included, and the `users:read` and `users:write` checks on another user's resources. A wrong password or device secret is 401 `unauthorized`, with no challenge: it is not a bearer credential. An unusable `olldv_` bearer is. A refusal that no scope would lift is 403 `forbidden`.

A CORS preflight (`CORS_ORIGINS` set) is answered before credential resolution, whatever its origin.

### External mode (`OIDC_ISSUER` set)

Only an access token from that one issuer, or a device's `olldv_` bearer (above), authenticates. better-auth is never loaded: no session or cookie is read, the credential and admin routes are not mounted (404, also for a declared path), and `/v1/auth` is 404 as in built-in mode. The device routes are mounted in both modes, and `auth.device-credentials` is listed in both.

| Presented | Resolves to | A route that needs a caller answers |
| --- | --- | --- |
| no `Authorization` header (a cookie is ignored) | `anonymous` | 401 `unauthenticated`, `WWW-Authenticate: Bearer resource_metadata="…"`, no `error` |
| `Bearer olldv_…` | a device (above), or `anonymous` with 401 `invalid_token` | |
| a header that is not `Bearer <value>`, or a value the verifier refuses | `anonymous` with a refusal | 401 `invalid_token`, `WWW-Authenticate: Bearer error="invalid_token", error_description="<fixed reason>", resource_metadata="…"` |
| a token judged while no usable key set exists | `anonymous` with a refusal | 503 `dependency_unavailable` with `Retry-After` |
| a good token, no principal `(OIDC_ISSUER, sub)`, and provisioning (section 12) refuses or does not apply (an undeclared route), or that row is a device | `anonymous` with a refusal | 403 `principal_not_provisioned`, no challenge |
| a good token, no principal, and its verified email matches more than one principal under `link-verified-email` | `anonymous` with a refusal | 403 `principal_ambiguous` |
| a good token, no principal, linking needs userinfo and it answers 401 or 403 | `anonymous` with a refusal | 403 `principal_not_provisioned`, its `detail` saying the provider refused to describe the user, no challenge |
| a good token, no principal, linking needs userinfo and it does not answer | `anonymous` with a refusal | 503 `dependency_unavailable` with `Retry-After: 10` |
| a good token, principal `disabled` | `anonymous` with a refusal | 403 `principal_disabled` |
| a good token, principal `active` | `token` principal | |
| any error while resolving | `anonymous` with a refusal | 500 |

A public route (declared `public`: `/v1/system/health`, `/v1/system/version`, `/openapi.json`, `/llms.txt`, `/.well-known/oauth-protected-resource` and its `/mcp` form) is `anonymous` whatever was presented: its credential is not judged, so nothing is fetched, provisioned or refused. Another method on such a path is not public. The refusal never quotes the token.

The `token` principal carries the principal id, the issuer and subject, the client id (`client_id`, else `azp`), the display name from the row, the token's effective scopes, and its `exp`. Its `label` is `service` when `sub` equals the client id, otherwise `user`, computed per request: the row's `kind` is not rewritten. `last_seen_at` is recorded (R13). There is no principal cache, so a disable is seen on the next request.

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

## 14. Built-in authorization server

Built-in mode only. `src/idp/authServer.ts`, `src/idp/grant.ts`, `src/idp/issuance.ts`, `src/idp/keys.ts`, `src/idp/oauthRoutes.ts`; tables in `src/db/schema/idp.ts` (migration `0023`). `@better-auth/oauth-provider` with better-auth's `jwt` plugin, pinned to the better-auth version, on a better-auth instance of its own (base path `/idp`, issuer `IDP_ISSUER`). Its sessions are the only sessions (section 2); the account store (`src/idp/accountStore.ts`) shares the user and account tables and is never mounted.

### Endpoints

| Path | State |
| --- | --- |
| `GET /idp/.well-known/openid-configuration`, `GET /.well-known/oauth-authorization-server/idp` | Open, public. One document from the plugin's metadata, reduced to an allow-list of members and with fixed values for what this server supports: `code` with S256 only, `query` mode, `client_secret_basic`, `client_secret_post` and `none`, the configured signing algorithm, prompts `none`, `login` and `consent`, no `claims`, `request` or `request_uri` parameter. Never introspection, `private_key_jwt`, DPoP or back-channel logout; `registration_endpoint` only with `IDP_DCR=on`, `client_id_metadata_document_supported` only with `IDP_CIMD=on`. `grant_types_supported` names `client_credentials` only while an enabled service account exists, read per request |
| `POST /idp/oauth2/register` | `IDP_DCR=on` only (else 404): dynamic registration (below). The register bucket first, then a 16 KiB body |
| `GET /idp/jwks` | Open, public. The published keys (below), public members only, from an in-process cache of at most 5 s that never outlives a key's publication and is dropped when this process issues a token signed by a key it does not hold |
| `GET /idp/oauth2/authorize`, `POST /idp/oauth2/token`, `GET`/`POST /idp/oauth2/userinfo`, `POST /idp/oauth2/revoke` | Open, forwarded to the plugin at exactly that path after the checks of the scope rule (below); no DPoP header is forwarded. `POST` bodies are capped at 64 KiB. Token responses are confirmed after the plugin writes (Revocation and issuance, below). Authorize first judges the browser's IdP session (IdP session, below): a session that is not an IdP session (none exists since migration `0029`) under the IdP cookie is a 400 page that clears the cookie; an expired one is forwarded as no session |
| `GET`/`POST /idp/oauth2/end-session`, `POST /idp/oauth2/end-session/confirm` | Sign-out (below) |
| `GET`/`POST /idp/sign-in`, `POST /idp/sign-in/passkey-options` | The sign-in page (password and passkey), `src/idp/pages.ts`. A POST needs `Origin` equal to the issuer's origin and the signed double-submit CSRF token; it calls the instance's own sign-in endpoints in process and answers 303 to the page they say, or off this server with a page that goes there |
| `GET`/`POST /idp/consent` | The consent page. It lists requested ∩ entitlement ∩ client and carries that list in the form. When the stored consent covers that list and the client asked for more than the list, the GET answers with a page that moves on to authorize for the list alone (never a redirect, which would still count as the sign-in form's), which the plugin judges as any request; the consent is not written. Not for a `metadata` client or a request with `prompt`. A POST needs `Origin` and a CSRF token bound to the session and the signed request; on Allow it assesses the rule again and passes the plugin `scope` = what the form carried ∩ the rule now (a tampered field only shrinks it; a field that leaves no API scope is `access_denied`), which the plugin stores in place of any earlier consent row's scopes and uses for the code. It calls the plugin's `/oauth2/consent` in process, then confirms (Revocation and issuance). A client whose request exceeds the user's entitlement is never fully consented to, so the plugin sends it to this page at each authorization (the GET narrows the request when nothing is new) and `prompt=none` gets `consent_required` |
| `GET /idp/denied` | The post-login page: a request signed by the plugin is answered `access_denied` at the client's registered redirect URI; anything else gets an error page |
| `GET /idp/error` | The error page: a fixed list of codes with fixed text and a logged reference; nothing from the request is shown |
| `GET /idp/assets/passkey.js`, `/idp/assets/idp.css`, `/idp/assets/logo`, `/idp/assets/mark.svg`, `/idp/assets/color/{rrggbb}.css` (`{rrggbb}-{rrggbb}.css` with a menu color) | The pages' one script, one stylesheet, the `IDP_LOGO_FILE` image (404 without one), OllieFMS's mark, and the stylesheet of a company's main color, written from the path alone |
| `POST /oauth2/consent`, `/sign-in/password`, `/sign-in/passkey/options`, `/sign-in/passkey` (instance paths) | Enabled in better-auth, never mounted: only the pages call them, in process |
| Every other path the instance registers (client and consent CRUD, introspection, registration, `/oauth2/continue`, the jwt plugin's `/token` and `/jwks`, better-auth's account routes) | Never mounted, and also in the instance's `disabledPaths` |

Every page: `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`, `Cache-Control: no-store`, `nosniff`, and `Referrer-Policy: same-origin` on a page with a form. No inline script, style or handler; all markup through one escaping `html` tag. A form's answer that leaves this server is a page that moves on by itself (`leavingPage`), not a redirect, which a browser would hold to `form-action` at every hop.

CORS (`CORS_ORIGINS`, no credentials) covers `/idp/.well-known/*`, `/idp/jwks`, token, revocation, userinfo and `/.well-known/*`; never authorize, consent or end-session, which are page navigations. None of these paths is under `/v1`: no credential resolution or credential guard runs there. better-auth's origin check applies to a `POST` that carries a cookie.

### Scope rule

Every authorization code and access token carries requested ∩ the user's entitlement now (section 1) ∩ the client's allowed scopes, with the prefix, and the OpenID Connect scopes requested (`openid`, `profile`, `email`, `offline_access`). `src/idp/grant.ts`.

| Where | What |
| --- | --- |
| Authorize route | For an enabled client and a redirect URI it registered: `resource` must be exactly `API_RESOURCE`, or its second name `<API_RESOURCE>/mcp`, which is rewritten to `API_RESOURCE` here and at the token route before the plugin sees it (else `invalid_target` to the client); scopes the client may not ask for, or the server does not offer, are dropped; none left of the API's is `access_denied`. `claims` and `dpop_jkt` are dropped. A repeated parameter (other than `resource`) is a page |
| `postLogin.shouldRedirect` | Before consent and before any code: an account that is not active, a session that is missing, expired, past its absolute lifetime or not an IdP session, or a request the entitlement covers no API scope of, goes to `/idp/denied` |
| `verification.create.before` | Every code the plugin stores, whatever path minted it (consent skipped, consent given, post-login dispatch): its stored scope is rewritten to the rule, or no code is stored (the plugin answers the client `server_error`): account, session and client as above, exactly `API_RESOURCE`, and the plugin's stored shape (any other shape is refused) |
| Token route | Without consuming anything: a code whose account or session is no longer usable is `invalid_grant`; a refresh is narrowed to the entitlement and client now (`scope` rewritten), and is `invalid_grant` when the account is not active, the client is gone or disabled, its session (if it still exists) is not an IdP session, or no API scope is left. `client_credentials` must name exactly `API_RESOURCE`, and its token is withheld (400 `unauthorized_client`) unless the principal `(builtin, client id)` is a service principal and active. A response whose `access_token` is not a JWS is withheld (500). Any 200 records the client's `last_used_at`, at most once a minute |
| `customAccessTokenClaims` | Every access token: scopes within the rule for an active account (a client-credentials token: catalog scopes only, no OpenID Connect scope), exactly `API_RESOURCE`, else `invalid_grant`. Adds `scp` (the scopes) and `nbf` |

Invariants:

- **G1.** No access token holds a scope the account's entitlement does not cover at the moment it is minted, or one its client may not ask for. A refresh carries the scopes still covered, so a demotion reaches the next token, within `IDP_ACCESS_TOKEN_TTL`. It never gains one: a scope added to a role or an account since needs a new sign-in.
- **G2.** No code or token is minted for a session that is not an IdP session (`kind = 'idp'`, never narrowed), for an expired or missing session (a code), or for an account that is not active.
- **G3.** Every access token is a JWT with `typ: at+jwt` and `aud` containing `API_RESOURCE`. `generateOpaqueAccessToken` throws.
- **G4.** No token, ID token, userinfo answer, discovery document or CLI output carries a placeholder address. ID tokens carry `name` and `preferred_username` with `profile`, and `email` with `email_verified` only for a real address with `email`; userinfo's placeholder `email` is removed by the route. No `roles` claim.
- **G5.** userinfo answers only for an active account (else 401).

### Signing key

Explicit: `jwks.expires_at`, with the grace period G = max(`IDP_ACCESS_TOKEN_TTL`, ID-token lifetime 900 s) + 60 s.

| State | Condition | Signs | Published, and trusted by the core |
| --- | --- | --- | --- |
| Signing | `expires_at` null or in the future, the newest such key | yes | yes |
| Retired | `expires_at` ≤ now < `expires_at` + G | no | yes |
| Gone | now ≥ `expires_at` + G | no | no (the row is kept) |

| From | Event | To |
| --- | --- | --- |
| (none) | first boot in built-in mode, or the plugin signs with no live key | Signing, made for `IDP_SIGNING_ALG` |
| Signing | `olliefms idp key rotate` | Retired, in the transaction that inserts the new Signing key for `IDP_SIGNING_ALG` and writes the `admin_audit` row (`kid`, `alg`, the retired kids) |
| Retired | G passes | Gone |

Invariants:

- **K1.** A key's `alg` is `RS256` or `ES256` (a table check); the plugin's own default (EdDSA) cannot be stored. A new RSA key has 3072 bits (`RSA_KEY_BITS`); a shorter one made before, or an ES256 one, keeps signing and boot warns of it.
- **K2.** Boot fails while the key the plugin would sign with has another `alg` than `IDP_SIGNING_ALG`, or cannot be decrypted with `AUTH_SECRET` (the private key is encrypted with it). `idp key rotate` makes a key that can; nothing is rotated automatically.
- **K3.** A token verifies only while its `kid` is published. The JWKS endpoint and the core's verifier read the same rows with the same rule; a running server sees a rotation made elsewhere within a minute, or at once on the first token naming the new `kid` (5 s throttle). The JWKS endpoint serves a key set at most 5 s old, never past a retired key's grace, and re-reads at once after this process issues a token whose `kid` it lacks, so a client handed a token can fetch its key.

### Client

Explicit: `oauth_client.disabled`. States Enabled and Disabled. Code: `src/idp/clients.ts`, `src/idp/clientsFile.ts`, `src/idp/cli/idp.ts`.

`oauth_client.kind` (migration `0028`) never changes: `interactive` (registered by an admin for the code flow), `service` (a service account, below), `dynamic` (a public client that registered itself, below), or `metadata` (a public client known by the address of its document, below; migration `0083`). Checks hold that exactly a `service` client has the `client_credentials` grant, that it is confidential (`client_secret_basic` or `client_secret_post`), that a `dynamic` or `metadata` client is public (`none`) and never skips consent, and that exactly a `metadata` client has `metadata_expires_at`. A client id is unique within its tenant. `last_used_at` is set when a token is issued to the client, by any grant, at most once a minute; a failure to write it is logged and never fails the issuance. Every client is linked to the one API resource, named by the server's address; at boot, and on a tenant's first request to a process, clients not yet linked to the present one are (`linkClients`, audited as `idp client link`), so a change of address refuses none of them. A refresh token from another address is refused with `invalid_grant`.

| From | Event | To | Effect |
| --- | --- | --- | --- |
| (none) | `olliefms idp client add` | Enabled | the client and its link to `API_RESOURCE`; a confidential client's secret printed once, its SHA-256 stored; audited |
| (none) | `IDP_CLIENTS_FILE` names a missing client (boot) | Enabled | as above, the secret read from its own file; `idp client seed` audit row |
| Enabled, Disabled | `IDP_CLIENTS_FILE` states other values (boot) | same | name, redirect URIs, auth method, scopes, first-party flag and secret brought to the file's; the disabled flag kept; audit row naming the fields. A change of auth method or redirect URIs also deletes its refresh tokens, consents and unspent codes (`dropped` in the audit row); a new secret alone keeps them |
| Enabled | `idp client disable` | Disabled | refused at authorize and token; its refresh tokens and unspent codes deleted (`codes` in the audit row); consents kept |
| Disabled | `idp client enable` | Enabled | its unspent codes deleted again, so a code minted while the disable committed is never spent after the enable; nothing restored; consents kept |
| any | `idp client rotate-secret` [confidential] | same | the new secret's hash replaces the old; the old secret is refused at once; grants stay |
| any | `idp client remove` | (none) | the client with its refresh tokens, access-token rows, unspent codes, consents and resource link |
| any | `idp client remove`, `disable`, `enable` or `rotate-secret` naming a service account | same | refused (exit 4, `service-account`; over HTTP the service-account routes apply): its principal changes with it |
| any | `IDP_CLIENTS_FILE` names a `service` or `dynamic` client | same | boot fails and the file changes nothing |

Every client but a service account uses the code grant with PKCE (`requirePKCE` stored true), may refresh with `offline_access`, has no client-credentials scopes, may end sessions it started (a `metadata` client may not), and authenticates at the token endpoint by exactly its registered method (another is `invalid_client` and consumes nothing). Redirect URIs match exactly, except that a native client's http loopback redirect may change its port. An access token already issued to a disabled or removed client runs out.

### Service account

`oauth_client` rows with `kind = 'service'` and their principal `(builtin, client id)` (section 12). Code: `src/idp/serviceAccounts.ts`, `src/idp/cli/serviceAccount.ts`, `src/idp/admin/clients.ts`. The client's status and the principal's are separate states; the commands move them together. Every change takes `OWNER_LOCK`, then the client row, then the principal row.

| From | Event | To | Effect |
| --- | --- | --- | --- |
| (none) | `idp service-account create`, or `POST /v1/idp/clients` `kind: "service"` [catalog scopes, not backlog or retired; `system:admin`, `users:write` and `instance:*` only with `--allow-privileged`; `instance:*` from the CLI and in the default tenant only (else exit 4, over HTTP 422 `operator-scope`); over HTTP the caller covers each scope but a service-account-only one] | client Enabled, principal Active | in one transaction; the secret shown once, its SHA-256 stored |
| any | `disable` | client Disabled, principal Disabled | new tokens `invalid_client`; tokens already issued 403 `principal_disabled`; streams end at the next heartbeat |
| any | `enable` | client Enabled, principal Active | whatever the principal's status was (`principalBefore` in the audit row) |
| any | `rotate-secret` | same | the old secret refused at once; tokens already issued run out |
| any | `delete` | (none); principal Disabled, Unlinked | the client removed; tokens already issued 403 `principal_not_provisioned`; a client whose principal is already gone is removed all the same |
| client Enabled, principal Active | `principal disable` (section 12) | principal Disabled | new tokens withheld (`unauthorized_client`), old ones refused |
| any | `disable`, `enable` with the principal unlinked or missing | same | refused (`service-principal-missing`) |
| principal Disabled, client Disabled or gone | `principal enable` (CLI or HTTP) | same | refused (exit 4 or 409 `service-client-disabled`): `service-account enable` enables both |
| any | over HTTP, `disable` or `delete` by the service account itself | same | refused 409 `cannot_disable_self` |

A principal status change on a service principal judges its caller against the client's registered scopes, except service-account-only ones (no person holds them). A service account's scopes are never `backlog`, `retired` or `heldByNone`. Over HTTP a first-party interactive client needs a caller covering every scope it may ask for (all a person can hold when unlisted). `last_used_at` is written with `FOR UPDATE SKIP LOCKED`, never waiting on a row lock. A service principal is entitled (`BuiltinAccounts.entitlement`) to its client's registered scopes while the client is an enabled service account and the principal is active; otherwise to nothing (403 `principal_disabled` on an admin write).

### Dynamic registration

`oauth_client` rows with `kind = 'dynamic'`, written by `POST /idp/oauth2/register` with `IDP_DCR=on` (`src/idp/dcr.ts`). Code: `src/idp/dcr.ts`, `src/core/http/limiter.ts`.

| From | Event | To | Effect |
| --- | --- | --- | --- |
| (none) | a registration [the register bucket has a token for the client network; body ≤ 16 KiB of valid metadata; a name not this server's or an admin's client's; fewer than 30 dynamic clients made in the last hour (else 429, `Retry-After: 3600`); fewer than 1000 dynamic clients (else 503)] | Enabled | public, PKCE, never first-party, scopes within the OpenID Connect scopes and `IDP_DCR_SCOPES`, linked to `API_RESOURCE`. Counted and written under `DCR_LOCK` in one read-committed transaction |
| Enabled, Disabled | a registration, while `last_used_at` is null and `created_at` is over 7 days ago, or `last_used_at` is over 90 days ago | (none) | up to 50 a registration, in that transaction, before the counts; its refresh tokens, consents and resource link go with it |
| Enabled, Disabled | a registration at the live cap, while `last_used_at` is null and `created_at` is over 24 hours ago | (none) | up to 50, then the cap is counted again; an anonymous registrant cannot keep it full with never-used clients |
| any | boot with `IDP_DCR=on`, or its tenant made ready | same | `scopes` narrowed to what is allowed now; one `idp dcr narrow` audit row when any changed |
| any | `idp client disable`, `enable`, `remove` (CLI or HTTP) | as for any client | the admin's cleanup |

Every redirect and post-logout URI of a dynamic client is on one host and port (the loopback names, any port, are one); the sign-in page's continuation is gated like authorize; authorize refuses, with a page, a dynamic row that is not. Until the signed-in user has a consent row for a dynamic client, authorize, the consent page's Deny, the denied page and end-session never send the browser to its addresses: errors (`prompt=none` included) are our error page, and end-session goes to its post-logout address only with its ID token as the hint and the session that token names. A dynamic client's URIs are never updated. Turning `IDP_DCR` off stops registration only. The register bucket is per process, 5 an hour with a burst of 2, keyed by client network; every request with no usable network shares one bucket; `RATE_LIMIT=off` removes it and leaves the database caps.

### Metadata client

`oauth_client` rows with `kind = 'metadata'` and an `https` address as `client_id`, with `IDP_CIMD=on`. Explicit: `disabled`. Implicit: Current while `metadata_expires_at` is in the future, else Expired. Code: `src/idp/clientMetadata.ts`, `src/http/publicDocument.ts`. Only the authorize route makes or refreshes one, before it looks the client up.

| From | Event | To | Effect |
| --- | --- | --- | --- |
| (none) | authorize [address well formed, its host allowed and not this server's; the document fetched and good; fewer than 60 made in the last hour and 1000 in all] | Current | public, PKCE, never first-party, no end-session, scopes `IDP_CIMD_SCOPES` or null; under `METADATA_LOCK` |
| Current | authorize | same | nothing is fetched |
| Expired | authorize, the document good | Current | name and redirect URIs brought to the document's, and its link to `API_RESOURCE` restored; `updated_at` stays unless the scopes changed. Grants stay |
| Expired for less than a day | authorize, no answer, 408, 429 or 5xx | same | used as it is |
| Expired | authorize, any other answer or a document refused | Expired since 1970 | our error page; the day of grace is over |
| Expired for longer | authorize, no answer | same | our error page |
| Disabled | authorize | same | our error page; nothing is fetched |
| any | authorize naming an address the document does not | same | our error page, decided here and never by the plugin, which reads the row again |
| any | authorize, code or refresh, when `IDP_CIMD` is off or its host is not allowed | same | error page; `invalid_grant` |
| Enabled | another is made, while it never got a token for 7 days (24 hours at the cap), or none for 90 days | (none) | up to 50; a disabled one never |
| any | boot, or its tenant made ready | same | `scopes` as `IDP_CIMD_SCOPES` says |

- **M1.** Its user is asked at every authorization (`consent` is added to `prompt`); `prompt=none` is an error page. No earlier consent sends anything to its addresses: only the user's Allow on the page that showed that address does. A denial, and every error, is our page.
- **M2.** The document is fetched from a public address on port 443, with no redirect, proxy, cookie or credential, at most 10 KiB in 5 s, at most 10 at once per process for programs that ever got a token and 10 for others, one per address; an address that failed is left alone for 10 s.

### Refresh family

Implicit: `oauth_refresh_token` rows of one (client, user) grant. A refresh token is issued only with `offline_access`, is stored as its SHA-256, and is not bound to the IdP session (signing out at the IdP does not revoke it).

| State | Condition |
| --- | --- |
| Live | `revoked` and `rotated_at` null, `expires_at` in the future (30 days from issue) |
| Rotated | `rotated_at` set: it was used once |
| Revoked | `revoked` set |
| Expired | `expires_at` passed |
| Deleted | no row |

| From | Event | To |
| --- | --- | --- |
| Live | used at the token endpoint by its client, authenticated by its registered method, [the scope rule leaves an API scope] | Rotated, and a new Live token in its place with the scopes still covered |
| Live | used while the account is not active, the client is disabled, or nothing of the API is covered | unchanged; `invalid_grant` |
| Rotated | used again | every token of that client and user deleted (replay) |
| Live | RFC 7009 revocation by its client | Revoked |
| any | the client's authentication method or redirect URIs changed by `IDP_CLIENTS_FILE` | Deleted, with the client's consents and unspent codes, in the seed's transaction |
| Live | time | Expired |
| any | the user's sign-out everywhere (`user disable`, `enable`, `password set`, `passkey reset`, `sessions revoke`, principal disable, and the API's equivalents), client disable or remove | Deleted, in the transaction of the change |

A refused client authentication (`invalid_client`) consumes nothing. Two concurrent uses of one Live token: the plugin rotates it with a compare-and-set on `revoked`, so one wins and the other gets `invalid_grant`. After a replay the family is deleted in two statements, not atomically (the plugin's own note); a token rotated in between still meets the scope rule at its next use. Consents (`oauth_consent`) are deleted on a disable of the user or principal, with their client, and by a seed change of its method or redirect URIs; a client's disable and enable keep them.

### Revocation and issuance

The plugin writes on its own connection, a statement at a time: a refresh marks the old row rotated and then inserts the new one; a code exchange inserts a refresh token for the code's session; a consent is stored before its code. A revocation committing between two of those statements would not see the row still to come. So (`src/idp/issuance.ts`):

| Side | What it holds |
| --- | --- |
| `revokeUserCredentials` (every user sign-out-everywhere above) | an update lock on the `user` row from before its first delete until commit; deletes sessions first, then access-token rows, refresh tokens, push subscriptions (after writing `signed_out_at` on the principal row), consents (on a disable) |
| A change that ends a client's grants (disable, remove, a seed change of auth method or redirect URIs) | an update lock on the `oauth_client` row until commit; every client change moves `updated_at` |
| Token route, after a 200 for `authorization_code` or `refresh_token` | a transaction that share-locks the user row and then the client row, and confirms: the refresh token presented still exists (refresh) or the code's session still exists (code), the account is active, the client exists, is enabled and has the `updated_at` read before the plugin ran. Otherwise the refresh token just issued (and access-token rows on it) is deleted and the response is `invalid_grant` |
| Consent page, after the plugin answers | share-locks the user row; an account that is not active loses every consent, and the answer is an `access_denied` page |

- **R1.** No refresh token, and no consent of a disabled account, outlives the revocation or client change meant to end it, whatever the interleaving: the confirmation runs wholly before the change (whose deletes then see the new row) or wholly after it (and finds what the grant stood on gone). A code exchange inserting for a session already being deleted waits for the revocation and fails its foreign key.
- **R2.** An access token or ID token minted in that window is withheld with the response. One handed out before the revocation began runs out (at most `IDP_ACCESS_TOKEN_TTL`), unless the principal is disabled.

### IdP session

A `session` row with `kind = 'idp'` (section 2), made only by the sign-in page through the instance's sign-in endpoints (`src/idp/signInPlugin.ts`), carried in the IdP cookie: `__Host-olliefms-idp.session_token` on HTTPS (`Secure`, `Path=/`, no `Domain`, `HttpOnly`, `SameSite=Lax`), `olliefms-idp.session_token` on plain http. The cookie's `Max-Age` is the 90-day cap from sign-in, so it outlives the row's idle extensions; the row enforces 30 days idle and 90 absolute. A username typed at the page is lowercased before the limiter key and the lookup. better-auth's own refresh and cookie cache are off on this instance; `src/idp/idpSession.ts` judges and extends it.

| State | Condition |
| --- | --- |
| Live | `kind = 'idp'`, `expires_at` > now, `created_at` > now − 90 days, account active |
| Inactive | Live but the user or principal is not active (authorize forwards it, and the post-login check denies; the consent page refuses it; sign-out is allowed) |
| Expired | `expires_at` ≤ now (30 days idle) or `created_at` ≤ now − 90 days |
| Deleted | no row |

| From | Event | Guard | To |
| --- | --- | --- | --- |
| (none) | password sign-in on the page | Origin, CSRF, `AUTH_LOCAL_SIGNIN`, the limiter admits, password ok, account active | Live; cookie set, the old cookie (if any) replaced, its session untouched |
| (none) | passkey sign-in on the page | Origin, CSRF, a challenge this server made and nobody answered (5 minutes, single use), the issuer's origin, `RP_ID`'s hash, user verification, a counter that does not go back (compare-and-set), account active | Live |
| Live | resolved (authorize, the pages) a day or more after it was last extended | | Live, `expires_at` = min(now + 30 days, `created_at` + 90 days) |
| Expired | resolved | | Deleted (the browser is asked to sign in again) |
| Live | sign-out (below) | the browser's own cookie names it | Deleted, cookie cleared |
| any | every sign-out-everywhere of section 2 | | Deleted |

- **I1.** Every path that stands on an IdP session (authorize, post-login, code narrowing, the code exchange, refresh narrowing, consent, sign-out) refuses a session whose `kind` is not `idp`.
- **I2.** No IdP session lives past 90 days from its sign-in, however often it is used.
- **I3.** A sign-in never adopts a session cookie the browser already carried (no fixation): it always makes a new session, and leaves the old one as it was.

### Sign-in at the company's own server

A `company_sign_in_attempt` row, one browser's way to the company's OpenID Connect provider and back. Explicit: `stage`. Implicit: of no use after ten minutes (`expires_at`). Code: `src/idp/companySignIn/attempts.ts`, `src/idp/pages.ts`; decisions in [design/company-sign-in.md](design/company-sign-in.md).

| From | Event | To | Effect |
| --- | --- | --- | --- |
| (none) | the button on the sign-in page [the company has a provider, on and answering] | `sent` | a page leads to the provider, with a state, a nonce and a PKCE challenge |
| `sent` | `GET /idp/sign-in/company/callback` with its state, in the browser that left | `spent` | before anything is asked of the provider; every refusal after this starts over |
| `spent` | the ID token is good, and its subject is connected, or its checked address is one unconnected account's that is no administrator's | `matched` | connected first in the second case, audited `user company sign-in connect` |
| `sent` | the provider answers `invalid_scope` [`apps_asked`] | `spent` | a new attempt that doesn't ask for the apps, and the provider again |
| `matched` | at once, in process | (none) | an IdP session, with the list of apps if one was sent; `last_sign_in_at` moves |
| `spent` | the ID token is good, and nobody is matched | `unknown` | the connecting page |
| `unknown` | a password or passkey sign-in on that page [neither side connected yet] | (none) | connected, and an IdP session, with the list |
| any | another issuer or client id, or the provider turned off | same | of no use: `config_id` no longer matches |

- **C1.** Every step names the state and the browser's CSRF cookie, both stored as SHA-256, so an answer opened in another browser does nothing.
- **C2.** While `company_sign_in.required`, an account without `system:admin` is refused its own password or passkey (403, said only once it proved right), and its IdP sessions, codes and refresh tokens stop working `recheck_days` after `company_identity.last_sign_in_at`. They work again after the next sign-in there. Access tokens already issued run out. `BuiltinAccounts.entitlement` is null meanwhile, so nothing is pushed or posted to them. Turning `required` off, raising `recheck_days` or removing the provider first ends the grants of everyone it keeps out (`detail.signedOut`).
- **C3.** An account with `system:admin` is let in only by a connection with `linked_by = 'sign-in'`; one made by an address goes to `unknown`, and signing in on that page upgrades it.
- **C4.** Whoever connects a person holds a share lock on `company_sign_in`; a change of it holds an update lock.
- **C5.** `company_session_apps` holds the apps the provider listed at one sign-in, by its session: never changed, and deleted with the session (cascade), with `apps_scope`, the issuer, the client or the provider, and by the daily `auth.company-apps-prune` once the session has run out. That job also deletes attempts past `expires_at`. `GET /v1/me/apps` finds the row by the access token's `sid`. Pinned by test/idp/company-sign-in.test.ts.

### Sign-out

RP-initiated logout (`src/idp/pages.ts`). Nothing is ended without the browser's own IdP session.

| Request | Answer |
| --- | --- |
| An `id_token_hint` that is not this issuer's ID token by signature, issuer and a single audience (an access token, tampered, another issuer), or a `client_id` that is not its audience | 400 page, nothing ended |
| A valid hint, unexpired, naming (`sid`, `sub`) the session the browser's own cookie carries | forwarded to the plugin, which ends that session; 303 to a registered `post_logout_redirect_uri` (with `state`), else a signed-out page |
| A valid hint that has expired, naming the browser's own session | the confirmation page (OpenID RP-Initiated Logout §4 accepts an expired hint) |
| A valid hint, expired or not, naming another session than the cookie's, or a session that still lives with no IdP cookie | 400 page, nothing ended |
| A valid hint, expired or not, whose session has ended, with no IdP session cookie sent | 303 to a registered `post_logout_redirect_uri` (with `state`), else a signed-out page; a dynamic client's address never, since nothing ties the hint to this browser |
| No hint, with an IdP session | the confirmation page |
| No hint, no IdP session cookie sent | 303 to a registered `post_logout_redirect_uri` of an enabled client allowed to end sessions, else a signed-out page; nothing to end |
| A session that is not an IdP session under the IdP cookie (none exists since migration `0029`) | 400 page, cookie cleared, nothing ended |

The confirmation page is ours; the plugin records what is being confirmed (the session, client and address) in its own signed cookie that lives 5 minutes. `POST /idp/oauth2/end-session/confirm` needs `Origin` and a CSRF token bound to the session; it is then forwarded, and the plugin ends the session only if it is the one its cookie recorded and the one the browser's cookie carries.

- **O1.** A sign-out ends at most the session the request's own IdP cookie carries, and only for an unexpired hint naming it or after that browser confirms.

---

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
| F7 | `src/idp/signIn.ts` `signInHandler`: `createSession` then `update(session).set({ roles })`; the same in `createSessionIssuer` | `test/integration/auth.signin-roles-atomic.test.ts` (a `roles: null` row remained); since the move to scopes, `test/integration/auth.signin-scopes-atomic.test.ts` |
| F8 | `src/events/bus.ts`: each NOTIFY's `findFirst` runs concurrently | `test/integration/events.delivery-gaps.test.ts`: "does not deliver a later event while an earlier one is still loading" (got `[4, 3]`) and "reports a failed load before delivering anything after it" (later event delivered, no gap first) |
| F9 | `src/http/idempotency.ts` after #14: the key insert waits on the other transaction with no `lock_timeout` | `test/integration/idempotency.atomic.test.ts`: "answers 409 when the first request outlasts the key wait…" |

### Checked and not defects

- **Revoking an already revoked device answers 200.** It keeps `revoked_at` and deletes any credential again.
- **Concurrent stale idempotency reclaims.** Before #14, a conditional UPDATE on `created_at` let only one reclaim win. Since #14, the row lock does the same.

### Known and tracked elsewhere

- ADV-10: the sign-in limiter can lock a user out of their account; the live write queue is unbounded for a slow reader; event visibility is not registered in production (all on #7).
- SSE heartbeat overlap and hidden-page cap (#12).
- The global events write lock (throughput, the unenforced write-last rule) and streams with no cursor across a gap (#19).

---

## 16. Account link

Explicit: `account_link` rows (`src/db/schema/auth.ts`, migration `0027`; `src/idp/links.ts`, pages in `src/idp/linkPages.ts`). At most one per user and purpose (`password-reset`, `passkey-enrol`). The token is 32 random bytes, shown once in the URL's fragment; only its SHA-256 is stored.

| From | Event | To | Effect |
| --- | --- | --- | --- |
| (none) | CLI `user password reset-link`, `user passkey reset --link`, or `POST /v1/idp/users/{id}/links` [account active; a reset needs `AUTH_LOCAL_SIGNIN`; over HTTP the dominance rule] | Live | upserted on (user, purpose) under the user's row lock; audited with the link id, purpose and expiry, never the token or URL. `passkey reset --link` and `resetPasskeys` delete the passkeys and sign out first |
| Live | another link of the same purpose issued | (none), and a new Live row | the old token stops working |
| Live | `POST /idp/account/reset` [Origin, CSRF, form shape, unexpired, account active, passwords match and in bounds] | (none) | in one read-committed transaction: user row locked, link deleted, password written, `revokeUserCredentials` (sessions, refresh tokens, known networks and the user's other link; consents stay), limiter rows cleared, `user link redeem` audit row (`(server)`, the user's principal). No session is made |
| Live | `POST /idp/account/enrol` [Origin, CSRF, form shape, a challenge from `/idp/account/enrol/options` for this link, unexpired, account active, the issuer's origin, user verification, a credential id not registered] | (none) | the challenge is spent first in its own statement; then user row locked, link deleted, passkey inserted as the passkey plugin writes it, audit row. Nobody is signed out |
| Live | expiry | (Live row, unusable) | refused as any bad link; pruned (32 at a time) when a link is issued |
| Live | any sign-out everywhere: `user disable`, `enable` of a disabled user, `password set`, `passkey reset`, `sessions revoke`, principal disable, the API's equivalents, a reset redemption | (none) | deleted in that transaction |
| Live | user deleted | (none) | cascade |

- **AL1.** A link is redeemed at most once: the redeeming transaction deletes it (`delete … returning`) after locking the user row, so two redemptions racing see one row.
- **AL2.** Unknown, expired, used, replaced, other-purpose and inactive-account links all answer the same page (`link_invalid`) and write no audit row; a refused verification or a duplicate credential keeps the link.
- **AL3.** An enrolment challenge lives 5 minutes, is stored by its hash under `idp-passkey-enrol:`, names the link it was made for, and is answered once.
- **AL4.** A redemption re-checks, under the user row's lock, that the account is still active, so one disabled after the link was looked up is refused and keeps its link. An enrolment stores only a credential whose verified id equals the answer's `id` and is at most 1366 base64url characters, with only the known transports.
- **AL5.** Naming the account (`POST /idp/account/reset/account`, the enrolment options) spends nothing and answers every token that is not a live link for an active account alike. The pages' script uses the fragment's token, else the one a redrawn page carries, so a page drawn again after a mistake can be submitted again. A token can stay in the browser's history until the link is spent or expires.
- **AL6.** A redemption ends on `/idp/account/done`, which links to the app the account signs in to: `DRIVER_APP_URL` when `driver` is its only role, else `OFFICE_APP_URL` (`src/idp/waysIn.ts`). The page's query only picks one of those two, so it can't be made to lead anywhere else. `link_invalid` offers every app there is, the same for every bad link, as AL2 asks. A redemption also clears this browser's sign-in cookie, whoever's it was, so the button never leads into someone else's account on a shared computer. Always links, never a redirect: the form's `form-action` would stop one.

## 17. Notification

Since B1 (migration 0030); raised and delivered since R25 (migration 0043). One `notification` row per recipient (`recipient_principal_id`, a foreign key to `principal.id`, never `user.id`). Production code raises only the types in the catalog (`src/notifications/catalog.ts`: each type's scopes, whether it goes by webhook, its urgency, title, body and app path); `createNotification` remains for tests and writes free-text types. A raise (`raiseNotification`, in the causing write's transaction, after that write's event) queues one `notifications.fanout` job at commit, after the transaction's events, carrying the last event's id (`cause_event_id`). The job picks the recipients from `notification_audience` (each principal's scopes and truck as last seen, fresh for `NOTIFICATION_AUDIENCE_TTL_DAYS`, cut to the built-in entitlement in built-in mode, active principals holding `notifications:read` only, so never a truck device) with the type's rule (`reaches`), and inserts one row each, unique per `(recipient, dedupe_key)`, so a repeated fanout or a cause raised twice adds nothing. Each recipient's `notification_setting` for the type decides in-app (off: the row is inserted already read), push and webhook. In the same transaction the job queues one `push.deliver` per push subscription and one `webhook_delivery` row and `webhook.deliver` job per webhook (section 32). An AFTER INSERT trigger sends `pg_notify('olliefms_notifications', id)`, delivered at commit. `notifications.prune` deletes rows older than `NOTIFICATION_RETENTION_DAYS` (not 0).

Raised by: a trip write (`tripNotices`, after the trip's event: `trip.dispatched` to the crew; `trip.changed`, saying what changed, to the crew that held it when a dispatched or in-transit trip is undispatched, cancelled, TONU'd, given to another driver or what its crew is told of it changes, by a trip write or the `trip.plan` job, never to the driver who changed it; section 55; `stop.running_late` to the office when an unreached stop's ETA passes its appointment by `RUNNING_LATE_NOTIFY_MINUTES`, or at all when its facility is closed at that ETA (`closedAtEta`, src/trips/site.ts), once while it stays late; late again after being back under it (`trip_stop.late_recovered`) is said again by the first write that finds it late an hour or more after `trip_stop.late_notified_at`; a stop already told as late is said once more when its ETA first finds the facility closed (`trip_stop.late_closed`), and a new appointment clears all three), a delayed or issue check call (`check_call.delayed`, `check_call.issue`, to the office), a tip about a facility (`facility_tip.hazard` to crews on the way, `facility_tip.review` to the office; section 53), the `compliance.scan` job (`compliance.expiring`, `COMPLIANCE_NOTICE_DAYS` before each date, once a day per fleet time zone from 06:00 local), a review of an expense by someone other than its submitter (`expense.reviewed`, to the submitter), a payment to a driver outside a statement recorded or undone by someone else (`expense.reimbursed`, to the driver; section 67), the same `compliance.scan` job for preventive maintenance (`maintenance.due`, to every `maintenance:read` holder, once a day per tenant from 06:00 in the company's zone, once per service, basis and state; section 39), a defect reported by a driver, a truck device or the office (`maintenance.defect_reported`, to every `maintenance:read` holder, high urgency; section 40), a driver hooking a trailer (`PUT /v1/me/equipment/trailers`: `trailer.added_by_driver` to every `assets:write` holder for a trailer it added, `trailer.moved_by_driver` to every `trips:read` holder for one the records placed on another truck; section 24), an approved settlement statement (`settlement.approved`, to its driver), an approved bonus (`bonus.approved`, to its driver) and, once a day by the `compliance.scan` job, bonuses that came up for review (`bonus.review_ready`, to every `driver-settlements:read` holder, once per program and period or day of events; section 62), an invoice email refused or given up on by the `email.send` job (`invoice.delivery_failed`, to every `loads:invoice` holder, once per delivery; section 28), the same `compliance.scan` job for settlements (`settlement.pay_due`, `escrow.interest_due`, `escrow.return_due`, to every `driver-settlements:read` holder, once a day per tenant; section 41), the same job for collections (`receivables.follow_up`, to every `revenue-settlements:read` holder, once a day per tenant; section 42) and for factoring recourse (`factoring.recourse_due`, the same holders; section 43), a schedule the factor's module could not submit (`factoring.submit_failed`, the same holders, high urgency; section 43), the same `compliance.scan` job for IFTA (`ifta.due`, to every `ifta:read` holder, from 06:00 local, while the tenant files for an `own` truck and the last quarter has no filing: once from 15 days before its due date and once after it; section 45), a scale ticket entered or changed to over a limit, weighed in the last 24 hours (`scale_ticket.overweight`, to every `scale-tickets:read` holder, high urgency, once per ticket; section 47), the same `compliance.scan` job, hourly at any time, for a tablet gone quiet in a truck at work (`tablet.silent`, to the office, those who also hold `devices:read`, once per silence: the key is the tablet and its last word; section 51), and a webhook turned off by the server (`webhook.disabled`, to its owner, never by webhook).

Per row: Uncommitted → Unread (committed, `read_at` null) → Read (`read_at` set; *terminal*), or Uncommitted → rolled back (the id becomes a permanent gap, and nothing is delivered).

| From | Event | To |
| --- | --- | --- |
| (none) | `raiseNotification(tx, …)` in the causing write's transaction | Fanout queued (at that transaction's commit) |
| Fanout queued | the `notifications.fanout` job runs | Unread, or Read when the recipient turned in-app off (inserted and committed by the job; nothing for a recipient who already has the dedupe key) |
| (none) | `createNotification(tx, …)` in the causing write's transaction (tests) | Queued (inserted, Uncommitted, at that transaction's commit) |
| Uncommitted | that transaction commits | Unread (delivered on the recipient's streams) |
| Uncommitted | that transaction rolls back | (none) |
| Unread | `POST /v1/notifications/{id}/read` by the recipient | Read |
| Read | the same request again | Read (nothing is written; `read_at` keeps its first value) |
| Unread | `POST /v1/notifications/read` `{upTo}` by the recipient, for a row whose id is `upTo` or lower | Read |

Invariants:

- **O1.** A notification exists only if its causing write committed. `createNotification` refuses to run outside a transaction.
- **O2.** Ids become visible in increasing order, as events do (E2): `createNotification` queues its row like `writeEvent`, and the transaction inserts it at commit under `EVENTS_WRITE_LOCK` (since #19; before, it took the lock at the call and had to come last). It returns nothing: the row does not exist until commit.
- **O3.** A principal reaches only its own notifications, on every path: the list, mark-read (another's is 404), the stream's live frames and its `Last-Event-ID` replay (`src/policy/notifications.ts`). There is no scope for any particular notification, and the truck-device bundle holds no `notifications:*`, so a device is refused by the routes' scope gate.
- **O4.** Marking read writes no event and is the only change a row sees. Rows are deleted only by `notifications.prune`, past the retention. Mark-read, of one or of all up to an id, refuses `Idempotency-Key` (400): it is idempotent by itself and records nothing for a replay.
- **O5.** Ids come from one sequence shared by every recipient, as event ids do. A recipient can count other principals' notifications from the gaps between its own ids; the ids reveal nothing else about them.
- **O6.** A raise reaches a principal only if their audience record is fresh, they are active and hold `notifications:read`, and the type's rule admits their scopes: office types need `trips:read` with reach over every trip (`tablet.silent` also `devices:read`); crew types need `:self` reach that names the trip's driver or truck; `compliance.expiring` needs `compliance:read`, or `me:read` and the driver's own licence, medical card or driver-held compliance record; `maintenance.due` and `maintenance.defect_reported` need `maintenance:read`, `trailer.added_by_driver` `assets:write`, `trailer.moved_by_driver` `trips:read`, `settlement.pay_due`, `escrow.interest_due`, `escrow.return_due` and `bonus.review_ready` `driver-settlements:read`, `invoice.delivery_failed` `loads:invoice`, `receivables.follow_up`, `factoring.recourse_due` and `factoring.submit_failed` `revenue-settlements:read`, `ifta.due` `ifta:read`, `scale_ticket.overweight` `scale-tickets:read` (target `holders`: every holder of the type's scope); `expense.reviewed`, `expense.reimbursed`, `settlement.approved`, `bonus.approved` and `webhook.disabled` go only to the one principal named (the expense's submitter or the driver paid back, holding `expenses:read:self` or `expenses:read`; the statement's or bonus's driver, holding `driver-settlements:read:self` or `driver-settlements:read`; the webhook's owner). A rolled-back causing write raises nothing (the fanout job is queued at its commit).
- **O7.** A notification's `cause_event_id` is the id of the last event its causing transaction wrote before the raise (null for one raised by a job).
- **O8.** What a notification says (`title`, `body`, `path`, `urgency`) is worked out from its row when it is read, by `wordingOf` (src/notifications/wording.ts) alone, for the list, the streams, webhook bodies and push messages; it is never stored. A type no loaded code raises shows its name.

## 18. Terminal

Since R19 (migration 0031). One `terminal` row per home base; `created_by` references `principal.id`. Rows are never deleted. The state is two columns: `archived_at` (null: active) and `is_default`. Every write goes through `src/terminals/store.ts`, which takes `TERMINAL_WRITE_LOCK` (a transaction advisory lock) before it reads anything, so terminal writes run one at a time.

States: Active, Active default, Archived.

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/terminals` while no terminal is the default, or with `isDefault: true` | Active default (the previous default, if any, becomes Active) |
| (none) | `POST /v1/terminals` otherwise | Active |
| Active | `PATCH` `isDefault: true` | Active default (the previous default becomes Active) |
| Active | `PATCH` `archived: true` | Archived |
| Archived | `PATCH` `archived: false` | Active |
| Active default | `PATCH` `isDefault: false` | refused, 409 `default-terminal` |
| Active default | `PATCH` `archived: true` | refused, 409 `default-terminal` |
| Archived | `PATCH` `isDefault: true` (without `archived: false`) | refused, 409 `default-terminal` |
| Active | `PATCH` `archived: true` while an active driver, truck or trailer is based at it | refused, 409 `terminal-in-use` |

Invariants:

- **T1.** At most one terminal is the default (partial unique index `terminal_one_default`), and once any terminal exists exactly one is: the first becomes it, and the default only moves, never clears. The lock makes the first-terminal rule hold under concurrent creates.
- **T2.** The default is never archived (CHECK `terminal_default_not_archived`).
- **T3.** Names are unique ignoring case (unique index on `lower(name)`), archived terminals included: 409 `name-taken`.
- **T4.** A terminal's `facility_id` is null or names a facility; a terminal is created at, moved to, or restored onto only an active one (409 `facility-unavailable`). It share locks the facility row, and archiving a facility locks it for update and then refuses while an active terminal is at it (F4), so neither can slip past the other.
- **T5.** `timezone` is required: pay periods (its drivers', for the pay work) follow it. A terminal at a facility that has a time zone has that one: a terminal created at or moved to it takes it, one that differs is 409 `timezone-mismatch`, and a facility's new time zone, set by hand or looked up from new coordinates (a geocoder's answer included, with actor `system`), is written to every terminal at it in the facility's transaction (one `terminal.updated` with `changed: ["timezone"]` each). Clearing a facility's time zone leaves its terminals' as they are. That facility write takes `TERMINAL_WRITE_LOCK` before the facility row, the order terminal writes take them.
- **T6.** A change writes `terminal.updated` with `payload.changed`; moving the default writes one for each terminal whose `isDefault` changed. A patch that changes nothing writes no row and no event.
- **T7.** An active terminal's drivers, trucks and trailers keep it from being archived (409 `terminal-in-use`). Their writes share lock the terminal row when they create a record at it, move one to it or restore one onto it (and refuse an archived terminal, 409 `terminal-unavailable`); the archive holds the row for update before it looks, so neither slips past the other.
- **T8.** `payRates` (since migration 0033): five nullable columns, the default driver pay rates. Shown with `pay:read` only; a write that sets one needs `pay:write`. A change names `payRates` in `payload.changed`, never a value.

## 19. Facility

Since R19 (migration 0031). One `facility` row per place; `created_by` references `principal.id`. Every write goes through `src/facilities/store.ts`. States: Active (`archived_at` null), Archived, Deleted (no row; *terminal*).

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/facilities` | Active |
| Active | `PATCH` `archived: true` | Archived |
| Archived | `PATCH` `archived: false` | Active |
| Active or Archived | `DELETE /v1/facilities/{id}` (`facilities:delete`) | Deleted |
| Active or Archived | `DELETE` while a terminal, a load stop or a trip stop refers to it | refused, 409 `facility-in-use` |
| Active | `PATCH` `archived: true` while an active terminal is at it | refused, 409 `facility-in-use` |

Invariants:

- **F1.** `lat` and `lng` are both null or both set, in range (CHECKs `facility_coordinates_paired`, `facility_lat_range`, `facility_lng_range`). They come from the geocoder or are set by hand (section 20). A new address without coordinates in the same patch clears them and queues a geocode.
- **F2.** Terminals, load stops and trip stops of the trip's own refer to a facility, with foreign keys that refuse the delete; the store maps that refusal to 409 and the row stays. An archived facility stays on the load stops that name it, but a stop newly given it is refused (L7).
- **F4.** An active terminal's facility is never archived (T4).
- **F6.** Every terminal and facility write judges its caller with `currentAuthority` first in its read-committed transaction, so a demoted or disabled built-in account is refused (403 `insufficient_scope`) though its token still carries the scope.
- **F5.** The address is stored in parts: line 1, city, state (uppercase) and country (ISO 3166-1 alpha-2, CHECK `facility_country_code`) required; line 2 and postal code optional. A patch replaces the whole address.
- **F7.** Since migration 0072 (decisions FD1 to FD11; operations: docs/operations/facilities.md), `hours` (weekly windows and dated exceptions, local to the facility; null: not known), `appointment_required` (null: not known) and `geofence_polygon` (null: the circle). Whether a facility is open, and what a booking counts for against its hours, is worked out only in `src/facilities/hours.ts` (`openings`, `servedFrom`) and never stored: a set time made is served as booked, a window while open, a late or unbooked truck at the next opening. Neither ever refuses a write.
- **F8.** A polygon has 3 to 100 points (CHECK `facility_geofence_polygon_points`), sides that don't cross, at least 1,000 m² and no point over 10 km from the first. A write that sets it or the coordinates by hand is refused when they are over 5 km apart (400). A change of address other than line 2 clears it unless the same patch gives one.
- **F9.** Since migration 0085, `driver_instructions` and the contacts marked `forDrivers` (which need a phone) are shown on every trip stop at the facility to whoever reads the stop, drivers and truck devices included (TR18). `notes` and every other contact need `facilities:read`. Moving a facility keeps the instructions, as it keeps the notes.
- **F10.** Since migration 0087, `moved_at` is set when the address changes other than in line 2; it puts every tip there in doubt (section 53).
- **F3.** Each create, change and delete writes one event (`facility.created`, `facility.updated` with `payload.changed`, `facility.deleted`) last in its transaction. A patch that changes nothing writes no row and no event.

---

## 20. Facility geocode

Since migration 0032. Explicit: `facility.geocode_status` (CHECK `facility_geocode_status`). Written only by `src/facilities/store.ts`: by the routes, and by `applyGeocode` for the `facility.geocode` job (`src/facilities/geocode.ts`, section 21), whose events have actor `system`.

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/facilities` without `lat`/`lng` (a job is queued) | pending |
| (none) | `POST /v1/facilities` with `lat`/`lng` | manual |
| any | `PATCH` with `lat`/`lng` | manual |
| any | `PATCH` with a new address and no `lat`/`lng` (job queued) | pending |
| geocoded or manual | `PATCH` `lat: null, lng: null` (job queued) | pending |
| any | `POST /v1/facilities/{id}/geocode` (job queued, or the waiting one run now) | pending |
| pending | job: a provider matched | geocoded |
| pending | job: every provider covering the address answered, none matched | not_found |
| pending | job: a provider could not answer, retried with backoff until 10 attempts, then gave up | failed |
| not pending, or address changed | job answers | unchanged (answer dropped) |

Invariants:

- **G1.** Coordinates are set exactly when the status is `geocoded` or `manual` (CHECK `facility_geocode_coordinates`); `geocode_source` and `geocoded_at` exactly when it is `geocoded` (CHECK `facility_geocode_result`).
- **G2.** A `pending` facility has a queued or running `facility.geocode` job, except with `GEOCODING=off`, when its jobs wait unclaimed. One queued job per facility at most (dedupe key `facility.geocode:<id>`): queueing again runs it now with its attempts reset.
- **G3.** A job's answer is written only while the facility is `pending` and its line 1, city, state, postal code and country are those the geocoder was asked, under a row lock; otherwise it is dropped. Coordinates set by hand are never overwritten by a late answer. Giving up marks the facility `failed` only when no newer job for it is queued (J3).
- **G4.** No match is `not_found` only when every covering provider answered; a provider that was down makes the attempt retryable instead. `not_found` and `failed` are not retried by themselves: a new address, cleared coordinates or `POST …/geocode` queues again.
- **G5.** `timezone_source` is `manual` (set by hand, kept through any coordinate change), `coordinates` (the zone at `lat`/`lng`, looked up again whenever they change) or, since migration 0041, `state` (no coordinates: the one zone of the address's state, for US states, DC and territories lying in a single zone; `src/geocoding/stateZones.ts`), and null exactly when `timezone` is (CHECK `facility_timezone_source`). Precedence on every write: manual, else coordinates, else state, else none; so coordinates cleared or not found fall back to the state's zone, and a new address recomputes it. `timezone: null` in a PATCH hands the zone back. A load stop copies the zone when written and keeps it (section 26), which is why a split state gets no provisional zone.
- **G6.** A geocode result writes one `facility.updated` with `payload.changed` naming `coordinates`, `geocode` and `timezone` as they changed.
- **G7.** Terminals follow their facility's time zone: any facility write that changes a non-null `timezone` (a PATCH, a geocode result, or `POST …/geocode` falling back to the state's zone) takes `TERMINAL_WRITE_LOCK` before the facility row and sets the zone of each terminal at the facility, one `terminal.updated` each. A zone cleared to null leaves theirs (#43).

Migration `0032` marks existing coordinates and time zones `manual`, and queues a geocode for each facility without coordinates.

## 21. Job

Since migration 0032. Explicit: `job.status` (CHECK `job_status`). Written only by `src/jobs/queue.ts`; run by `src/jobs/runner.ts`, one runner per instance (`JOBS=off` stops this instance's), in lanes: `geocode`, `routing`, `import` and `default` one job at a time, `delivery` up to `JOBS_DELIVERY_CONCURRENCY` at once. States: queued, running, failed; done is no row (*terminal*). Since migration 0046 a job carries the tenant that queued it (or none for the server's own), is claimed only while that tenant is active, fairly across tenants, and runs as that tenant (section 35, T3 and T4); the queued-dedupe key is per tenant.

| From | Event | To |
| --- | --- | --- |
| (none) | `enqueue` in the causing write's transaction | queued |
| queued, same dedupe key | `enqueue` again | queued (run_after now, attempts 0, new payload) |
| failed, same dedupe key | `enqueue` again | deleted, and a new queued job |
| queued [`run_after` ≤ now] | `claim` (attempts + 1, lease `locked_until`) | running |
| running [`locked_until` < now] | `claim` by any runner (attempts + 1) | running |
| running | handler returns | deleted |
| running | `RetryableJobError` [attempts < max_attempts] | queued (`run_after` = now + backoff, at least Retry-After, which counts up to 12 hours) |
| running [recurring kind] | any error, at any attempt | queued (`run_after` = now + backoff) |
| running [any other kind] | `RetryableJobError` at max_attempts, any other error, or a lapsed claim past max_attempts | failed (`giveUp` first) |
| running [a queued job has its dedupe key] | `RetryableJobError`, any other error, or (not a recurring kind) a lapsed claim past max_attempts | deleted (no retry, no `giveUp`) |
| running | `HeldJobError` (a module job while its module is disabled, section 34) | queued (`run_after` = now + hold, the claim's attempt given back) |

Invariants:

- **J1.** A running job has a lease and no other job does (CHECK `job_lease`). `claim` takes the row with `FOR UPDATE SKIP LOCKED`, so two runners never claim one job at once; a claim that lapses (a dead or stalled runner) is claimed again, so a job may run more than once and handlers must be idempotent.
- **J2.** Only the runner holding the claim (same `locked_by` and `attempts`) can complete, retry or fail a job; one whose claim was taken over changes nothing.
- **J3.** At most one queued job per dedupe key (partial unique index `job_queued_dedupe`). A running job and a queued one may share a key: the queued one carries the newer request, so a running job that fails beside it is dropped rather than retried or given up on (`superseded` in `src/jobs/queue.ts`). A handler whose `giveUp` writes elsewhere checks `superseded` under the lock the enqueuing write takes (the facility geocode job locks the facility row), so a newer job queued meanwhile is never overruled.
- **J4.** Backoff after attempt n is `base · 2^(n-1)` capped, with ±20% jitter. Jobs are never run inside the transaction that queued them, and handlers call no external service inside a transaction.
- **J6.** Of a tenant's jobs with a `concurrency_key` (`group|key`, since migration 0071), at most two of one key (`MAX_RUNNING_PER_KEY`) and three of one group (`MAX_RUNNING_PER_GROUP`) hold a live lease at a time over all instances: the group is a webhook's owner, a tracking webhook's customer, or every tracking page sign-up together, and the key the webhook. A lane's claims take turns under an advisory lock, so none counts a stale number. Jobs of other keys, or none, are claimed past the waiting ones.
- **J5.** A kind without a registered handler is never claimed; its jobs wait.
- **J7.** A recurring kind (`recurring` on its handler: `compliance.scan`, `tracking.tick`, `accounting.tick`, `miles.tick`, `positions.prune`, `documents.access-prune`, `notifications.prune`, `email.prune`, `auth.company-apps-prune`, `usage.measure`) queues its own next run and is never `failed`: nothing else would queue it before the next boot. One that visits each tenant catches a tenant's error and goes on with the next; `compliance.scan` does so for each of its checks. Pinned by test/integration/jobs.recurring.test.ts.

---

## 22. Driver

Since R20 (migration 0033). One `driver` row per person who drives; `created_by` references `principal.id`. Every write goes through `src/drivers/store.ts`, which takes `FLEET_WRITE_LOCK` (`src/fleet/common.ts`, a transaction advisory lock shared with section 23 and 24 writes) before it reads anything. States: Active (`archived_at` null), Archived, Deleted (no row; *terminal*). Whether a driver is on a trip is not a state here: trips hold it (section 27).

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/drivers` | Active |
| Active | `PATCH` `archived: true` | Archived |
| Active | `PATCH` `archived: true` while seated in a truck, or named on a trip not completed or cancelled | refused, 409 `driver-in-use` |
| Archived | `PATCH` `archived: false` | Active |
| Active or Archived | `DELETE /v1/drivers/{id}` (`drivers:delete`) | Deleted |
| Active or Archived | `DELETE` while a seat or a trip refers to it | refused, 409 `driver-in-use` |
| Seated | `PATCH` `terminatedOn` on or before the fleet's date | refused, 409 `driver-in-use` |

Employment is not a state: `terminated_on` (since migration 0039) is a date beside archiving, which a driver may have while active or archived. A driver whose `terminated_on` has come (on or before the fleet's date, `fleetToday` in `src/fleet/common.ts`) is terminated: they cannot be seated (section 24) or put on a trip. Clearing the date (a rehire) undoes that.

Invariants:

- **D1.** `principal_id` is null or a `user` principal's id, and at most one driver has it (unique index `driver_principal_unique`; 409 `principal-unavailable`). `driverProfileIdFor` answers a principal's active driver: an archived driver links to nothing, so its principal reaches no record under `:self`.
- **D2.** `terminal_id` is null or names a terminal; created at, moved to or restored onto only an active one (T7). Left out on create, it is the default terminal, or null when there is no terminal.
- **D3.** Pay rates (`payRates`, five nullable columns, numeric(8, 4) and minutes 0 to 10080) override the home terminal's field by field. Shown with `pay:read` only, set with `pay:write` only; events name `payRates`, never a value.
- **D4.** Each create, change and delete writes one event (`driver.created`, `driver.updated` with `payload.changed`, `driver.deleted`) last in its transaction, shown to `drivers:read`. A patch that changes nothing writes no row and no event.
- **D5.** Seats refer to a driver with a foreign key that refuses the delete; the store maps that to 409 and the row stays.
- **D6.** `has_pet` and `smokes` are null until declared. Any write that changes either sets `declared_at` and `declared_by` to that write's time and caller in the same row update (CHECK `driver_declared_by`: both null or both set); events name the field, never `declared_at`.
- **D7.** `cdl_class` is null or A, B or C; `cdl_endorsements` is a subset of H, N, P, S, T, X (CHECK constraints), stored sorted without repeats.
- **D8.** `PATCH /v1/me/driver` (`me:write`) changes only `DRIVER_EDITABLE_FIELDS` (`src/drivers/editable.ts`) on the caller's own active driver, found by `driverProfileIdFor` inside the write's transaction; any other field is 400 and no linked driver is 404. `GET /v1/me/driver` names the same list in `editableFields`.
- **D9.** `classification` is `company` (the default), `owner_operator` or `lease_purchase` (CHECK `driver_classification_known`). Since migration 0039; settlements (#396) will pay each kind differently.
- **D10.** `terminated_on` is null or not before `hired_on` (CHECK `driver_terminated_after_hired`; 400 from the store first). A seated driver can be given a future `terminated_on`, and stays seated past it until someone unseats them: expiry notifications come with R25.

## 23. Truck and trailer

Since R20 (migration 0033). One `truck` or `trailer` row per unit; `created_by` references `principal.id`. Every write goes through `src/assets/store.ts` under `FLEET_WRITE_LOCK`. States: Active (`archived_at` null), Archived, Deleted (no row; *terminal*); independently, In service (`out_of_service_at` null) or Out of service. Whether a unit is on a trip is not a state here: trips hold it (section 27).

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/trucks` or `/v1/trailers` | Active (Out of service with `outOfService: true`) |
| Active | `PATCH` `archived: true` | Archived |
| Active truck | `PATCH` `archived: true` with drivers seated or trailers hooked, or on a trip not completed or cancelled | refused, 409 `asset-in-use` |
| Active trailer | `PATCH` `archived: true` while hooked, or on a trip not completed or cancelled | refused, 409 `asset-in-use` |
| Archived | `PATCH` `archived: false` | Active (409 `name-taken` if an active unit has its number now; for a trailer, one of the same owner) |
| In service | `PATCH` `outOfService: true` | Out of service (`out_of_service_at` = now, reason optional) |
| Out of service | `PATCH` `outOfService: false` | In service (reason cleared) |
| Active or Archived | `DELETE` (`assets:delete`) | Deleted |
| Active or Archived | `DELETE` while a seat, hitch or trip refers to it | refused, 409 `asset-in-use` |

Invariants:

- **A1.** Unit numbers are unique among active trucks, and separately among active trailers of the same owner, ignoring case (partial unique indexes `truck_unit_number_active`, `trailer_unit_number_active`): 409 `name-taken`. Since migration 0054 (issue #88) a trailer's owner key is `''` for `ownership = 'fleet'` and `lower(coalesce(owner_name, ''))` otherwise, so the fleet's trailer 1234 and a Landstar trailer 1234 are both active. The fleet's own share one key whatever their `owner_name` (a lessor).
- **A2.** `out_of_service_reason` is set only while `out_of_service_at` is (CHECK `*_out_of_service_reason`).
- **A3.** `terminal_id` follows D2.
- **A4.** A trailer's `type` and `ownership` are from fixed lists (CHECKs `trailer_type_known`, `trailer_ownership_known`); so is a truck's `ownership`, `fleet` (the default), `leased` or `owner_operator` (CHECK `truck_ownership_known`, since migration 0039). `owner_name` is free text and is not tied to the ownership.
- **A7.** `inspection_due_on` and `registration_expires_on` (since migration 0039) are plain dates set with `assets:write` and shown to `assets:read`. Nothing refuses a unit past either yet; dispatch warnings and expiry notifications come with R25.
- **A5.** Each create, change and delete writes one event (`truck.*`, `trailer.*`) last in its transaction, shown to `assets:read`. A patch that changes nothing writes no row and no event.
- **A6.** A device's `truck_id` is a foreign key since migration 0034 (section 3), so the delete check sees devices.

## 24. Seat and hitch

Since R20 (migration 0033). `truck_seat` rows are drivers seated in trucks; `trailer_hitch` rows are trailers hooked to trucks. Both are history: a row is current while its end (`unseated_at`, `dropped_at`) is null, is ended once and never otherwise changed or deleted. Written only by `setRoster` and `setTrailers` (`src/assets/store.ts`, `PUT /v1/trucks/{id}/roster` and `/trailers`, `assets:write`; since migration 0053 also `hookOwnTrailers`, `src/me/trailers.ts`, `PUT /v1/me/equipment/trailers`, `assets:write:self`, which calls `setTrailers` for the caller's own truck) under `FLEET_WRITE_LOCK`, the truck row locked for update and the named drivers or trailers locked for update.

| From | Event | To |
| --- | --- | --- |
"At" below is the call's effective time: now, or `effectiveAt` up to `MAX_BACKDATE_DAYS` (7) back (since migration 0039).

| From | Event | To |
| --- | --- | --- |
| (none) | Named in a truck's roster (trailers) | Current seat (hitch), started at the effective time |
| Current | Named again in the same truck (for a hitch: in the same position) | Current, unchanged |
| (none) | A trailer named by a driver or device (`hookOwnTrailers`), out of service and not hooked to their truck | refused, 409 `asset-unavailable` |
| Current | Left out of its truck's roster (trailers) | Ended at the effective time; a hitch records `dropFacilityId` as `dropped_facility_id` |
| Current | Named in another truck's roster (trailers) | Ended at the effective time, and a current one in the other truck (no drop facility) |
| (none) | Named, while the truck, driver or trailer is archived | refused, 409 `asset-unavailable` or `driver-unavailable` |
| (none) | Named, while the driver is terminated at the effective time | refused, 409 `driver-unavailable` |
| any | `effectiveAt` before the latest start or end of any seat (hitch) of the truck or of a driver (trailer) named | refused, 409 `roster-history-conflict` |
| any | `effectiveAt` more than 7 days back, or more than a minute ahead (taken as now when less) | refused, 400 `validation` |

Invariants:

- **S1.** A driver has at most one current seat (partial unique index `truck_seat_driver_current`); a trailer at most one current hitch (`trailer_hitch_trailer_current`).
- **S2.** A truck has at most two current seats and three current hitches (the store, under the lock; 400 `validation` beyond).
- **S3.** An end is never before its start, and is set with who ended it (CHECKs `*_order`, `truck_seat_unseated_by`, `trailer_hitch_dropped_by`).
- **S4.** Archived trucks, drivers and trailers get no new seat or hitch, and none with a current one is archived (sections 22 and 23), so every current seat and hitch joins active rows.
- **S5.** Every truck whose roster or trailers changed gets one `truck.updated` (`changed: ["driverIds"]` or `["trailerIds"]`, with the new list), this truck first. A call that changes nothing writes no row and no event.
- **S6.** `rosterAt(truck, t)` is the seats current at `t`. A device's action (R22 to R24) is credited to it, so a later roster change never rewrites who it was credited to. A backdated change does rewrite `rosterAt` for the time since its effective time; that is its purpose, and S7 keeps it from reaching behind any recorded change.
- **S7.** A backdated change starts and ends rows at its effective time, which is never before the latest start or end of a seat (hitch) of the truck or of anyone (anything) named. So rows of one driver (trailer) never overlap, ends never precede starts, and a trailer's latest hitch by `hooked_at` is its current one if it has one. `truck.updated` carries `effectiveAt` when the time was in the past.
- **S8.** `dropped_facility_id` is set only on an ended hitch (CHECK `trailer_hitch_dropped_facility`), only for a trailer left out of its truck's list (not moved), and only to a facility that was active then. A trailer answer shows `droppedAt`, `droppedFacilityId` and, with `facilities:read`, `droppedFacility` from its latest hitch while it is not hooked; `GET /v1/trailers?droppedFacilityId=` finds trailers whose latest hitch was dropped there.

## 25. Customer

Since R21 (migration 0036). One `customer` row per bill-to party; `created_by` references `principal.id`. Every write goes through `src/customers/store.ts`. States: Active (`archived_at` null), Archived. Never deleted.

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/customers` | Active |
| Active | `PATCH` `archived: true` | Archived |
| Archived | `PATCH` `archived: false` | Active (409 `name-taken` if an active customer has its name now) |

Invariants:

- **C1.** Names are unique among active customers, ignoring case (partial unique index `customer_name_active`): 409 `name-taken`.
- **C2.** The billing address is whole or absent: line 1, city, state and country set together, line 2 and postal code only with them (CHECK `customer_billing_address_whole`).
- **C3.** An archived customer keeps its loads; a load is created for, or moved to, only an active one (409 `customer-unavailable`). The load write share locks the customer row and the archive locks it for update, so neither slips past the other.
- **C4.** Each create and change writes one event (`customer.created`, `customer.updated` with `payload.changed`) last in its transaction, shown to `customers:read`. A patch that changes nothing writes no row and no event.
- **C5.** Billing terms (migration 0040): `payment_terms_days` is 0 to 365 or null (due on receipt) (CHECK `customer_payment_terms_range`), `credit_limit` is not negative (CHECK `customer_credit_limit_range`), `mc_number` and `dot_number` are 1 to 8 digits (CHECKs `customer_mc_number_digits`, `customer_dot_number_digits`), and `invoice_emails` is a list, lowercase and distinct (the route). Changing them never changes an invoice already issued (section 28, I3).
- **C6.** The credit limit is never enforced. `creditExposure` (with `rates:read`) is worked out when read: issued invoices with `due_on` before the fleet's today, issued invoices not yet due, and the revenue lines of open loads with no invoice.

## 26. Load

Since R21 (migration 0036). One `load` row per customer order, with its planned stops (`load_stop`), revenue lines (`load_rate_item`) and, while cancelled, the lines it was booked with (`load_booked_rate_item`), all deleted with it. Every write goes through `src/loads/store.ts`, which locks the load row for update before it reads anything else of the load. Explicit: `load.status`, a generated column (`invoiced` when `invoice_id` is set, else `cancelled` when `cancelled_at` is, else `open`), so it cannot disagree with the cancellation columns or the invoice it is billed on. `invoice_id` is set and cleared only by `src/invoices/store.ts` (section 28). Whether a load is on a trip or delivered is not stored: trips hold it (section 27). Reads answer `deliveredAt` and, per stop, the trip stop that works it.

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/loads` | Open |
| Open | `PUT …/cancellation` `{reason, note?}` (`loads:cancel`) | Cancelled (revenue lines copied to `load_booked_rate_item`) |
| Open [a trip not cancelled has a stop on it] | `PUT …/cancellation` | refused, 409 `load-on-trip` (cancel the trip first; a TONU is a trip cancellation, and the load is never cancelled with it) |
| Cancelled | `PUT …/cancellation` | Cancelled (reason and note replaced; `cancelled_at` kept) |
| Cancelled | `DELETE …/cancellation` | Open, with the booked lines put back as its revenue lines (409 `load-number-taken` if a live load of the customer has its number now) |
| Open | `DELETE …/cancellation` | Open, unchanged |
| Open [kind `administrative`] | `POST /v1/invoices` `{loadId, …}` (`loads:invoice`) | Invoiced |
| Open [kind `freight`, every delivery stop departed on a trip not cancelled] | `POST /v1/invoices` | Invoiced |
| Open [kind `freight`, otherwise] | `POST /v1/invoices` | refused, 409 `load-not-delivered` |
| Cancelled [reason `tonu`] | `POST /v1/invoices` | Invoiced (still cancelled underneath), when the lines have a `tonu` line and no `linehaul` or `fuel_surcharge` (409 `load-tonu-lines`) |
| Open or Cancelled [no lines, or a total of zero or less] | `POST /v1/invoices` | refused, 409 `load-no-revenue` |
| Cancelled [other reason] | `POST /v1/invoices` | refused, 409 `load-cancelled` |
| Invoiced | `POST /v1/invoices` | refused, 409 `load-invoiced` |
| Invoiced | `POST /v1/invoices/{id}/void` on its invoice | Open, or Cancelled when it was cancelled as a TONU |
| Invoiced | `PUT` or `DELETE …/cancellation` | refused, 409 `load-invoiced` |
| Invoiced | `PATCH` anything but `notes`, `tags` and revenue lines no live invoice bills that changes it | refused, 409 `load-invoiced` |
| Open [never invoiced, no trip names it] | `DELETE /v1/loads/{id}` (`loads:delete`) | Deleted (no row; *terminal*) |
| Open [a voided invoice names it] | `DELETE /v1/loads/{id}` | refused, 409 `load-invoiced` |
| Open [a trip, cancelled or not, has a stop on it] | `DELETE /v1/loads/{id}` | refused, 409 `load-on-trip` |
| Cancelled | `DELETE /v1/loads/{id}` | refused, 409 `load-cancelled` (a cancelled load is a record, not a mistake) |
| Invoiced | `DELETE /v1/loads/{id}` | refused, 409 `load-invoiced` |

Invariants:

- **L1.** A load number is unique per customer among loads not cancelled, ignoring case (partial unique index `load_customer_number_live`): 409 `load-number-taken`. A number left out on create is `LD-<year>-<n>` from `load_number_counter` (one row per year where the fleet is, the company's time zone, incremented under its row lock), skipping any number a load already has.
- **L2.** Cancellation columns are set together (`cancelled_at`, `cancelled_by`, `cancel_reason`), the note only with them, and reason `other` needs a note (CHECKs `load_cancellation_whole`, `load_cancel_other_note`); reasons come from the fixed list shared with trips (`CANCEL_REASONS`).
- **L3.** `invoice_id` names the load's live standard or summary invoice (several loads can share a summary invoice since migration 0058; a supplemental invoice is never named here), and a cancelled load is invoiced only for reason `tonu` (CHECK `load_invoice_after_cancel`). What may be invoiced is decided only by `assertEarned` (`src/invoices/store.ts`): an open freight load only once delivered, every delivery stop having a departure on a trip stop, not skipped, of a trip not cancelled (`loadDeliveredAt`, src/trips/coverage.ts); otherwise 409 `load-not-delivered`. Administrative loads are invoiced any time. A trip write that would undo a delivery of an invoiced load is refused (TR10).
- **L4.** A partial update changes exactly the fields it names: nothing is recomputed or cleared as a side effect (issue #20; v2 lost a load's miles when its stop notes changed). A stops list edits stops named by id in place (only the fields given), adds those without an id and removes those left out; stop ids never change. A patch that changes nothing writes no row and no event, and an unchanged stops or revenue list on an invoiced load is not a change. A revenue line a live invoice bills keeps its type, description and amount and cannot be removed, whatever the load's status (section 28, I2a); a load's view shows each line's `billedOn`.
- **L5.** Stop positions run 1, 2, 3 … in list order (unique index `load_stop_position`, CHECK `load_stop_position_range`); a stop's service type fits its type (CHECK `load_stop_service_type_fits`) and a window's end is not before its start (CHECK `load_stop_window_order`).
- **L6.** Appointments are stored as instants with the stop's IANA time zone, the facility's unless given; a stop at a facility with no time zone needs one (409 `facility-unavailable`). A local time is read in that zone and refused when the zone skips or repeats it. A change of zone (given, or from a newly named facility) keeps the local clock times of appointments not given again: an 08:00 appointment moved from Chicago to Atlanta is 08:00 in Atlanta, refused (400) if that time does not exist there. Since R22 each stop has an `appointment_kind` (CHECK `load_stop_appointment_fits`): `to_schedule` has no times (not booked yet), `fcfs` a first come, first served window (start and end), `appointment` a booked time or window. Left out, the kind is `appointment` when a start is given, else the stop's own, else `to_schedule`. A load's first stop is a pickup, and no delivery is booked to start before the first pickup (400).
- **L7.** A stop newly given a facility needs it active (409 `facility-unavailable`); the facility row is share locked for the write.
- **L8.** An administrative load has no stops (409 `load-has-stops`; 400 on create). A load's kind is set at creation and never changes (409 `load-kind-fixed`), so a freight load cannot be emptied of stops and turned administrative to get past the delivery check.
- **L9.** Revenue lines (exact, numeric(12, 2), negative for a deduction) are shown with `rates:read` and set with `rates:write` only. A revenue list edits lines named by id in place (only the fields given), adds those without an id and removes those left out, so a line keeps its id; a list that reads line for line as the lines are now is not a change, ids given or not. Cancelling copies the lines to `load_booked_rate_item` (answered as `bookedRateItems`, also under `rates:read`), each copy under the id of its line, so replacing them with a TONU fee keeps the booked rate; reinstating puts them back under those ids and empties the copy. Reinstating needs `rates:write` as well as `loads:cancel` when putting the booked lines back changes the lines (403 `insufficient_scope`, nothing written); when they are unchanged it writes no line. Invoicing needs at least one line and a total above zero (409 `load-no-revenue`), and copies the lines onto the invoice (section 28).
- **L10.** Each create, change and delete writes one event (`load.created`, `load.updated` with `payload.changed`, `load.deleted`) last in its transaction, shown to `loads:read`. Cancelling, invoicing and voiding name `status` with `cancellation` or `invoice` when the status changes, and `cancellation` or `invoice` alone when only its details do (a correction to the invoice's number or dates, or a payment recorded or taken off). Revenue line values in `payload.before` and `payload.after` are answered only to `rates:read` (E8).
- **L11.** `loads:read:self` reaches the loads with a stop on a trip, not cancelled, that the caller drives (or, for a device, its truck's), and shows only `id`, `loadNumber` and `specialInstructions` (ADR 0001 section 10.2).
- **L12.** A load stop a trip stop names is not removed (409 `load-on-trip`; the foreign key refuses), and a load a trip uses is not deleted. Its facility, appointment and type still change on the load, and the trip stop follows them, until a trip arrives there (TR4).
- **L13.** A load stop may carry a `label`, shown in place of the facility's name on the trip stops that name it unless the trip stop has its own (issue #20).
- **L14.** A load's span is worked out when read, never stored (`inWindow`, `src/loads/search.ts`): the earliest to the latest time of its stops, each read as in TR16 from the live trip stop that works it, else from its appointment. An ETA counts only for a caller who reads every trip's stops, and an open load is under way (and takes in now) once reached at a stop and until delivered (every delivery stop departed, as `deliveredAt`). The list's filters match only on what the caller is shown; `loads:read:self` takes none.

## 27. Trip

Since R22 (migration 0037). One `trip` row per run of a truck and its driver (or team) through stops, with its trailers (`trip_trailer`, front to back, at most three) and its stops (`trip_stop`), both deleted with it. A trip stop is either one of a load's planned stops (`load_stop_id`: its facility, appointment and pickup or delivery type are the load stop's) or one of the trip's own (`kind` relay, empty_move, fuel, terminal, maintenance or waypoint, with its own facility, time zone and optional planned time); either way, what happened there is on the trip stop: `eta`, `actual_arrival`, `actual_departure`, `skipped_at`. One trip can carry the stops of several loads, and a load can be split across trips (a relay). Every write goes through `src/trips/store.ts`, which takes `FLEET_WRITE_LOCK` first, then locks the trip row for update, then any load rows it links to (in id order). Explicit: `trip.status`, a generated column: `cancelled` when `cancelled_at` is set, else `completed` (`completed_at`), `delivered` (`delivered_at`), `in_transit` (`started_at`), `dispatched` (`dispatched_at`), `assigned` (a truck and a driver), else `planned`. `started_at` and `delivered_at` are never given: the store sets them from the stops' actual times after every stop write.

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/trips` (`trips:write`; `stops` need `stops:write`, `payRates` need `pay:write`) | Planned, or Assigned with a truck and a driver |
| Planned | `PATCH` giving a truck and a driver (a truck newly named brings its seated drivers when none are given and the trip has none, and its trailers: TR21) | Assigned |
| Assigned | `PATCH` clearing the truck or the driver | Planned |
| Planned | `PUT …/dispatch` | refused, 409 `trip-state` |
| Assigned | `PUT …/dispatch` [stops; truck, drivers and trailers active, truck and trailers in service; none on another dispatched or in-transit trip; no cancelled load] | Dispatched |
| Assigned | `PUT …/dispatch` [no stops] | refused, 409 `trip-state` |
| Assigned | `PUT …/dispatch` [the first stop not skipped is a load stop still `to_schedule`] | refused, 409 `stop-unscheduled` (later unscheduled stops are counted in `unscheduledStops`, a warning) |
| Assigned | `PUT …/dispatch` [equipment busy] | refused, 409 `on-another-trip` |
| Dispatched | `DELETE …/dispatch` [no stop reached or skipped] | Assigned |
| Dispatched | `PATCH …/stops/{stopId}` departing the first pickup not skipped (on a trip with no pickup, the first stop not skipped) | In transit |
| In transit | `PATCH …/stops/{stopId}` departing the last stop, every stop departed or skipped and the last not skipped not a waypoint | Delivered; then the one Assigned trip whose `previousTripId` is this trip, with its truck or one of its drivers, is dispatched if it passes the dispatch checks (none, or more than one: nothing) |
| Delivered | a stop's departure cleared, or a stop added | In transit (the progress columns follow the stops) |
| Delivered | `PUT …/completion` | Completed |
| Completed | `DELETE …/completion` | Delivered |
| Planned, Assigned or Dispatched [no stop departed] | `PUT …/cancellation` `{reason, note?}` | Cancelled (`dispatched_at` kept) |
| Dispatched [a stop departed, such as a fuel stop or a relayed delivery] | `PUT …/cancellation` | refused, 409 `trip-state` (change the stops instead) |
| Dispatched | `PUT …/cancellation` `{reason: tonu, releasedAt?}` | Cancelled; the stop the truck is waiting at (arrived, not departed) is departed at `releasedAt`, else now. The loads are not touched |
| Planned or Assigned | `PUT …/cancellation` `{reason: tonu}` | refused, 409 `trip-state` |
| In transit, Delivered or Completed | `PUT …/cancellation` | refused, 409 `trip-state` (stops already left: change the stops to deliver the freight somewhere) |
| Cancelled | `DELETE …/cancellation` [loads not cancelled; its load stops not on another live trip; if it was dispatched, the dispatch checks] | the state its columns give (Planned … Dispatched); a departure the TONU wrote is cleared, so the truck is back waiting at that stop |
| Never dispatched | `DELETE /v1/trips/{id}` (`trips:delete`) | Deleted |
| Dispatched once, or another trip follows it | `DELETE /v1/trips/{id}` | refused, 409 `trip-in-use` |

Invariants:

- **TR1.** A trip number is unique ignoring case (unique index `trip_number_unique`): 409 `trip-number-taken`. One left out is `TR-<year>-<n>` from `trip_number_counter`, by the fleet's year, skipping any a trip has.
- **TR2.** `co_driver_id` needs a `driver_id` and differs from it (CHECK `trip_co_driver`). Progress columns come in order: started needs dispatched, delivered needs started, completed needs delivered (CHECK `trip_dispatch_whole`). Cancellation columns are whole, reason `other` needs a note, a cancelled trip never had its freight aboard (CHECK `trip_cancel_before_start`), and a TONU was dispatched (CHECK `trip_tonu_dispatched`).
- **TR3.** A trip stop is a load's stop or the trip's own, never both: `load_stop_id` set exactly when `kind`, `facility_id` and `timezone` are not, and only an own stop has planned times (CHECK `trip_stop_own_or_load`). Departure needs arrival and is not before it; a skipped stop has no arrival (CHECK `trip_stop_actuals`).
- **TR4.** A load stop is carried by at most one trip stop that is not skipped on a trip not cancelled: 409 `load-stop-on-trip`, checked under the load row's lock. A stop of a cancelled or invoiced load is not newly put on a trip (409 `load-cancelled`, `load-invoiced`). A load stop a trip not cancelled has arrived at keeps its type, facility, time zone and appointment (a load PATCH changing them: 409 `load-on-trip`); its reference, label and notes still change. A skipped trip stop does not carry its load: it neither blocks the load's cancellation nor gives its drivers `loads:read:self` reach.
- **TR5.** Stops are worked in order. An arrival waits for every earlier stop to be departed or skipped; a stop's times and skip do not change once a later stop is reached; actual times are recorded only on a dispatched trip (409 `trip-state`) and at most 15 minutes ahead of the server's clock (400). All 409 `stop-order` unless noted.
- **TR6.** Editing the stop list (issue #20) keeps the stops up to the last one reached first, in their order, at the same facility or load stop (409 `stop-order`); the rest are added, removed, reordered and edited freely. Stop ids never change, and the chain (`previous_trip_id`) changes only when given.
- **TR7.** `previous_trip_id` names another trip, not cancelled, whose own chain does not lead back to this one (409 `trip-chain`). A trip another trip follows is not deleted (the foreign key; 409 `trip-in-use`).
- **TR8.** A truck, driver or trailer is on at most one Dispatched or In-transit trip; dispatch, reinstatement and a change of equipment on a dispatched trip check it under the fleet lock (409 `on-another-trip`). A truck or trailer put on a trip under way must be in service (409 `asset-unavailable`), every trailer when the truck changes; one already on it (put there while it was delivered, too), or already hooked to the truck when its driver changes the trailers, need not be, so a breakdown holds up no other change. Driver, truck and trailer archiving refuses one named on a trip not completed or cancelled.
- **TR9.** A completed or cancelled trip takes `notes`, `internalNotes` and `tripNumber` only (409 `trip-state`), so miles, pay rates and the chain of a cancelled trip are fixed until it is reinstated; only a pay correction (TR17) changes what it pays. A dispatched trip keeps a truck and a driver.
- **TR10.** After every trip write, each invoiced load whose stops the trip carries must still be delivered (L3), else 409 `load-invoiced` and nothing is written.
- **TR11.** Pay rates are the trip's own (`pay:write` to set), each resolved for each driver as the one set for them on this trip (`trip_driver_rates`, since migration 0079; dropped with the driver), else the trip's, else the driver's, else their pay plan's (their terminal's in a company with no plans; section 63). At dispatch (and auto-dispatch, and for a driver added to a dispatched trip) each driver's driver-else-plan rates are copied, with the plan's id and name, to `trip_pay_snapshot`; from then on the trip resolves the driver's rate on this trip, else the trip's own, else the snapshot, so later driver or plan changes never reprice it. Undispatch drops the snapshot; cancel and reinstate keep it. Pay is worked out per driver on the whole trip: loaded and deadhead miles (entered by hand, never recomputed) at their rates, service stops (pickups, deliveries, relays, empty moves, not skipped) beyond the first two at the extra-stop fee, and at each service stop the time from the later of arrival and appointment start to departure, beyond the free dwell time, at the detention rate; a stop arrived at more than `lateGraceMinutes` after its appointment (window end) pays no detention, and a late stop with no grace set makes detention null. A cancelled trip pays no loaded miles and no extra stops; one cancelled as `tonu` adds the flat `tonuPay`. Shown with `pay:read` only.
- **TR12.** Each create, change and delete writes one event (`trip.created`, `trip.updated` with `payload.changed`, `payload.before` and `payload.after` (E8), `trip.deleted`), with `payload.owners` naming the drivers and truck after the write; a stop write names `stopId`. An auto-dispatch writes its own `trip.updated` (`changed: ["status", "dispatch"]`, `afterTrip`: the trip that delivered). Events go to `trips:read`, and to `trips:read:self` holders who are among the owners. Old and new values are masked like the trip for that reader, judged on `payload.owners`: office notes need `trips:read`, pay rates `pay:read`, stops the stop reach; `truckId`, `driverId`, `coDriverId` and `trailerIds` carry the trip's `truck`, `drivers` and `trailers`, and stops are shown without their load stop's reference and notes.

- **TR13.** Since migration 0041 each actual time has a source (`arrival_source`, `departure_source`: `manual` or `geofence`, set exactly when the time is; CHECK `trip_stop_actual_sources`). A person's write sets `manual`; clearing a time sets `geofence_paused`, which only `PATCH …/stops/{stopId}` `geofencePaused: false` (`stops:write`) clears. The geofence (section 30) writes only through `applyGeofenceTimes`, as the system, under the same locks as any trip write: only on a dispatched or in-transit trip, only the current stop (the first neither departed nor skipped), only when not paused, only into empty times, and a departure only after an arrival and not before it; anything else writes nothing, so a repeated job is harmless. A delivery it causes auto-dispatches like any other, with `dispatched_by` the delivered trip's dispatcher. Its `trip.updated` has actor `system` and `payload.source: "geofence"`.
- **TR15.** A trip on an approved settlement statement's line (section 41, ST-I3) is not reopened (`DELETE …/completion`), reinstated, or its cancellation or pay (TR17) changed: 409 `settled` until the statement is reopened.
- **TR14.** `runningLateMinutes` is never stored: on every read, a stop not arrived at or skipped whose `eta` is past its appointment window's end (or its start) by more than its grace shows the minutes, all of them counted from the appointment. The grace is the first set of `arrival_grace_minutes` on the load stop, the load and the customer, else 0 (migration 0118; `src/trips/lateness.ts`, docs/design/arrival-grace.md), read as it is now; `lateMinutes` goes by it too, and is null where arrival and departure are the same moment. `etaOpensAt` and `facilityIssues` (F7) likewise, from the facility's hours as they are now. Dispatch adds a warning for each `facilityIssues` entry.
- **TR17.** `PATCH /v1/trips/{id}/pay` (`pay:write`; `correctTripPay`) changes `loaded_miles`, `deadhead_miles`, pay rates (the trip's or one driver's) and paid hours of a completed or cancelled trip, and nothing else: its status, completion and cancellation stay. `was` gives each value as the caller read it; one that differs from the stored value refuses the whole write (409 `trip-pay-changed`), unless the stored value is already the one asked for. Miles and the trip's rates are refused while an approved statement counts any driver's pay for the trip, a driver's own rates and hours only while one counts that driver's (409 `settled`). New loaded miles are also refused while an approved statement paid percent pay for another live trip carrying one of its loads (`assertSharesNotSettled`), whose share they decide. An open trip answers 409 `trip-state`.
- **TR16.** A trip's span is worked out when read, never stored (`inWindow`, `src/trips/search.ts`): the earliest to the latest time of its stops not skipped. A stop reached counts from its arrival to its departure (while there, to its appointment if later), one not reached from the earlier to the later of its ETA and appointment. A dispatched or in-transit trip takes in now, even before its first stop is due; a trip with no times has no span. `maybeEndingFrom` narrows the search by index and must name every column the span's end reads. The list's window needs the stops shown (`showsListedStops`), and without them its text search leaves the stops out.
- **TR18.** A trip's stop carries what it takes to serve it, for whoever reads the stop: the facility's address, coordinates (else its polygon's centre), `driverInstructions` and `forDrivers` contacts (name, role and phone), and the load stop's `appointmentKind`, `serviceType` and `reference`. Without `loads:read` the reference is null on a skipped stop and on a cancelled trip. None of it is in the trip's events. Decisions: docs/design/driver-stop-details.md.
- **TR19.** `origin` is where a chained trip starts: the last stop not skipped of `previous_trip_id`, unless that trip is cancelled (`originsOf`, `src/trips/origin.ts`). It is worked out when read, is the place routing starts from (`legsOfTrips`), and is shown with the stops. The trip before is named in it only to a caller who may read that trip, and the facility's id only to one who may read that trip's stops or facilities, or when this trip stops there too.
- **TR21.** `trailers_follow_truck` (migration 0094; CHECK `trip_trailers_follow`: only with a truck) says the trailers are only what the truck pulls. It becomes true when a truck newly named brings them, or when the list given with a new truck is just what that truck pulls (unless `trailersFollowTruck: false`), or by `trailersFollowTruck: true`; false when `trailerIds` names another list, the truck goes, or the truck changes under way while the trip has trailers. While the trip is Planned or Assigned, every write of a truck's trailers through `setTrailers`' two routes gives such trips the new ones (`followTrucks`); one undispatched or reinstated (also to Dispatched) catches up then. When a driver or device changes the trailers, the Dispatched or In-transit trip takes what the truck pulls now; one that does not follow also keeps its trailers that were not hooked before or after, less one for each trailer newly hooked that it did not name (`truckPullsOnTrip`). Decisions: docs/design/trip-trailers.md.
- **TR20.** `crew_since` is since when the trip has been under way with its present truck and drivers. The trigger `trip_crew_since` (migration 0086) sets it when one of them changes and when the trip becomes under way (dispatched, reinstated, a delivery undone); no code writes it. Without `positions:read`, nobody is shown a position of the truck from before it, nor one sent by the phone of a driver not on the trip (`latestOnTrip`, `src/positions/store.ts`). Decisions: docs/design/driver-live-position.md.

## 28. Invoice

Since migration 0040. One `invoice` row per bill sent, with its lines in `invoice_line` (deleted only with it, which never happens). Since migration 0058 it names its loads in `invoice_load` (written at issue, in the order given as `position`, never changed) and has a `kind`: `standard` (one load), `summary` (several loads of one customer) or `supplemental` (revenue lines added to an invoice's loads after it was issued; `supplements_id` names that invoice, CHECK `invoice_supplements_kind`). Each line names the load it bills (`load_id`) and the load's revenue line (`rate_item_id`, set null if that line is later removed). `created_by` references `principal.id`. Every write goes through `src/invoices/store.ts`, which locks the invoice's load rows for update first, in id order (the order trips lock loads), and the invoice row second. Explicit: `invoice.status`, a generated column (`void` when `voided_at` is set, else from the stored `balance` since migration 0059: `paid` at zero, `partial` below the total, else `issued`). `balance` is written only by `src/receivables/store.ts` (section 42) and set to the total at issue. Overdue is not stored: an issued or partial invoice whose `due_on` is before the fleet's today (the company's date) answers `overdue: true`.

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/invoices` `{loadId \| loadIds, invoiceNumber?, invoicedOn?, dueOn?, notes?}` (`loads:invoice`), every load of one customer, not invoiced, and earned (section 26) | Issued (`standard` for one load, `summary` for more); each load points at it |
| (none) | `POST /v1/invoices` `{supplementsId, …}`, the original live and not supplemental, its loads having revenue lines no live invoice bills, totalling above zero | Issued (`supplemental`); the loads keep pointing at their original |
| Issued or Paid | `PATCH /v1/invoices/{id}` `{invoiceNumber?, invoicedOn?, dueOn?, notes?}` | the same state, only the named fields changed |
| Void | `PATCH` naming anything but `notes` that changes it | refused, 409 `invoice-void` |
| Issued or Partial | a payment applied or an adjustment (section 42) | Partial, or Paid when nothing is owed |
| Partial or Paid | an application or adjustment reversed, or a payment voided (section 42) | Partial, or Issued when nothing counts |
| Issued or Partial | `PUT …/payment` `{paidOn}` (shortcut) | Paid: a shortcut payment for the balance, applied |
| Paid, only by shortcut payments | `PUT …/payment` with another date | Paid on the new date (the old shortcut taken off and voided) |
| Paid, by any other payment or an adjustment | `PUT …/payment` with another date | refused, 409 `invoice-paid` |
| Partial or Paid, by shortcut payments only | `DELETE …/payment` | their applications reversed and the payments voided: Issued, or Partial when adjustments remain |
| any, a recorded payment applied | `DELETE …/payment` | refused, 409 `invoice-paid` |
| Void | `PUT …/payment`, a payment or adjustment | refused, 409 `invoice-void` |
| Issued | `POST …/void` `{reason}` | Void (*terminal*); a standard or summary invoice's loads have `invoice_id` cleared; its lines are unbilled again |
| Issued, a live supplemental invoice naming it | `POST …/void` | refused, 409 `invoice-has-supplementals` |
| Partial or Paid | `POST …/void` | refused, 409 `invoice-paid` (reverse the money first) |
| Void | `POST …/void` | Void, unchanged (the first reason kept) |

Invariants:

- **I1.** An invoice number is unique among all invoices, voided ones included, ignoring case (unique index `invoice_number_unique`): 409 `invoice-number-taken`. A number left out is `INV-<year>-<n>` from `invoice_number_counter` (one row per year where the fleet is, incremented under its row lock), skipping any number taken. A number is never given out twice.
- **I2.** A load is on at most one standard or summary invoice that is not void, and the load's `invoice_id` is that invoice exactly while it is not void: set in the issuing transaction, cleared in the voiding one, both under the load's row lock (issuing refuses a load whose `invoice_id` is set, 409 `load-invoiced`). Several loads may point at one summary invoice. A supplemental invoice exists only while its original is live: the original cannot be voided first.
- **I2a.** A revenue line (`load_rate_item`) is billed on at most one invoice that is not void (`invoice_line.rate_item_id`), checked under the load's row lock: issuing bills only lines no live invoice bills. While billed, the line can neither change nor be removed (409 `load-invoiced`, section 26); a load's other lines can be added, changed and removed even while it is invoiced, for a supplemental invoice. A load's view shows each line's `billedOn`. Percent pay (section 27) reads a load's billed lines off its live invoices and its unbilled lines off the load, so each line counts once; its `source` is `invoice` once the load has a live standard or summary invoice, even when unbilled lines count too. A line added after a trip's statement was approved does not change that statement (its lines are stored, section 41); a correction is an adjustment on a later one.
- **I3.** The bill-to (`bill_to_*`: the customer's name, billing address, invoice emails and MC number), `payment_terms_days`, the loads and the lines and `total` are copied when the invoice is issued and never changed after. A supplemental invoice's number defaults to its original's followed by `-S<n>`, n counting every supplemental invoice of that original, voided ones included, skipping numbers taken. The customer row is share locked while they are copied.
- **I4.** `due_on` is not before `invoiced_on` (CHECK `invoice_due_after_date`; 400 from the routes). `invoiced_on` defaults to the fleet's today, `due_on` to `invoiced_on` plus the customer's terms (0 when none). A PATCH changes only what it names: a new `invoiced_on` does not move `due_on`.
- **I5.** Payment columns are set together (`paid_on`, `paid_at`, `paid_by`; CHECK `invoice_paid_whole`), exactly while the balance is zero (CHECK `invoice_paid_when_settled`; `paid_on` is the latest day of the money that settled it), the balance stays between zero and the total (CHECK `invoice_balance_range`), void columns together with a reason (`voided_at`, `voided_by`, `void_reason`; CHECK `invoice_void_whole`), and a paid invoice is never void (CHECK `invoice_void_unpaid`).
- **I6.** An invoice is never deleted, so a load an invoice ever named is kept (`deleteLoad` refuses it, 409 `load-invoiced`, and the foreign key backs it).
- **I7.** Invoices are read with `loads:read` at reach `all` (a `:self` holder reaches none); `lines`, `total`, `balance`, `amountPaid` and `amountAdjusted` need `rates:read`. Writes need `loads:invoice`; payments and adjustments (section 42) need `revenue-settlements:write`, but for the one-invoice shortcut (`PUT`/`DELETE …/payment`), which stays on `loads:invoice`.
- **I8.** Each issue, correction, payment change and void writes one `invoice.created` (`invoiceNumber`, `kind`, `loadId` the first load, `loadIds`, `supplementsId` for a supplemental invoice) or `invoice.updated` (with `payload.changed`: `status` for a void, `balance`, with `status` and `payment` when they change, for money applied or taken off (section 42), or the corrected fields), shown to `loads:read`, and a `load.updated` for each of its loads when its view changes (section 26, L10; `rateItems` among the changes when a line's `billedOn` changed). `payload.before` and `payload.after` carry old and new values (E8); invoice lines and total among them are answered only to `rates:read`, as on the invoice.

### Invoice PDFs and delivery (since migration 0057)

Written only by `src/invoices/delivery.ts`. An `invoice_rendition` row is the invoice as a PDF (bytes in the row, `version` from 1 per invoice, unique). An `invoice_delivery` row is one sending. Delivery methods per customer (`customer.invoice_delivery_method`: `email`, `portal`, `mail`, `none`; `factoring` and `edi` reserved; null means email when the customer has invoice addresses, else portal), with `invoice_auto_send`, `invoice_attachments` (`combined` or `separate`) and the portal's address and notes.

| From | Event | To |
| --- | --- | --- |
| (none) | the invoice is issued | rendition version 1 |
| version n | `PATCH /v1/invoices/{id}`, or a sending, when what the PDF prints changed (the load's stops or reference, the brand) | version n+1 (the same bytes: no new version; the PDF's dates are the invoice's issue time) |
| (none) | first `GET …/pdf` of an invoice issued before migration 0057 | version 1 |
| (none) | `POST /v1/invoices/{id}/send` by email, or issue with `send: true`, or issue for a customer with `autoSend` and method email | delivery `queued`, one `email_message` per address (purpose `invoice`, related `invoice_delivery`) |
| queued | the `email.send` job sends the last of its messages | `sent` |
| queued | a message is refused for good, given up on while still queued, or its files can't be built (a missing page or a file that doesn't parse; a store that doesn't answer is retried); or an address is suppressed when queued | `failed` (with `failure`), `invoice.delivery_failed` raised once |
| (none) | an automatic send on issue that is refused | `failed`, `invoice.delivery_failed`; the invoice is issued all the same |
| (none) | `POST …/send` by `portal` or `mail` | `recorded` (with `reference` and `sentOn`) |

- **I9.** Every rendition is kept: what a customer was sent can always be shown (`GET /v1/invoices/{id}/pdf?version=`). A void invoice gets no new rendition. A delivery names the rendition it sent.
- **I10.** Sending is refused for a void invoice (409 `invoice-void`), for a customer whose method is `none` unless a method is given (409 `delivery-none`), for `factoring` and `edi` (409 `delivery-unavailable`), and, for freight that moved, while a required document is missing and was not waived at issue (409 `documents-missing`, the issue gate). An email needs an address (409 `no-recipients`), email turned on (409 `email-off`), and attachments of 20 MB at most (409 `attachments-too-large`).
- **I11.** The files of an email are built by the `email.send` job when it sends, from the delivery's rendition and the pages pinned when it was queued (`pages`; the customer's required types, in its order; a BOL for a POD when `podFromBol`): one combined PDF (PDF pages copied, PNG and JPEG pages placed on letter pages; other image types attached beside it), or each file apart. The PDF and the deliveries are read with `loads:read` at reach `all`; the PDF needs `rates:read` as well. Sending needs `loads:invoice`. Each sending writes an `invoice.updated` with `changed: ["delivery"]`.
- **I12.** Since migration 0060 an invoice may be assigned to a factor (`factor_id`, section 43): set at issue from its customer's factoring, its PDF then prints the factor's remit-to and a notice of assignment, and a sending without a method is refused (409 `delivery-by-schedule`); a schedule's submission sends it with method `factoring` (by email to the factor, a recorded portal upload, or through the factor's module, whose sending stays `queued` until the module accepts it, then `sent`).

## 29. Check call

Since R23 (migration 0041). One `check_call` row per status report on a trip. Written only by `recordCheckCall` (`src/checkCalls/store.ts`). A log: no state, never updated or deleted (a mistake is corrected by a later call). `trip_stop_id` is set null if that stop is later removed from the trip.

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/trips/{id}/check-calls` (`check-calls:write`, or `:self` on an own trip) [trip dispatched or in transit] | Recorded |
| (none) | the same on any other trip status | refused, 409 `trip-state` |
| (none) | the same on a trip outside the caller's reach | refused, 404 |

Invariants:

- **CC1.** Status is one of en_route, at_stop, delayed, issue, other; a `delay_reason` only with delayed (CHECKs `check_call_status_known`, `check_call_delay_reason`). Coordinates paired and in range; a temperature unit exactly when a reading is given.
- **CC2.** `driver_id` is one of the trip's drivers at the time of the call; a driver's own call is theirs when none is named. A truck device's call stores `on_behalf_of`, the drivers seated at `recorded_at` (ADR 0001), empty and flagged `unattributed` in the event when none were.
- **CC3.** `recorded_at` is at most 15 minutes ahead of the server. `trip_stop_id` defaults to the first stop neither departed nor skipped. An `eta` is written to that stop first through `updateTripStop` (its own `trip.updated`), so the call takes `FLEET_WRITE_LOCK` before the trip row; without one, the trip row is share locked.
- **CC6.** Since migration 0074, `hours` told with a call are recorded by `recordHours` (section 46) in the call's transaction, `as_of` its `recorded_at`, under H2's rule on who may (a truck device: a driver seated at `recorded_at`), and the call names the row (`hours_id`) and its driver. Refused hours refuse the call. They are shown on the call only to whoever may read that driver's hours.
- **CC4.** Each call writes one `check_call.created` event with `tripId`, `status`, `delayReason`, `tripStopId`, `eta` and `payload.owners` (the trip's drivers and truck), shown to `check-calls:read` and to `check-calls:read:self` holders among the owners.
- **CC5.** One principal records at most 10 calls on a trip in 10 minutes (429 `too-many-requests` with `Retry-After`), counted under an advisory lock per principal and trip, taken before the fleet lock (`limitRecent`, src/http/recentLimit.ts; the same guards a `:self` caller's defects and scale tickets, 30 an hour each). A trip the caller may not reach is refused before the fleet lock.

## 30. Position and geofence

Since R23 (migration 0041). One `position` row per point a sender reports, for a truck, a driver, or both (CHECK `position_subject`). Written only by `recordPositions` (`src/positions/store.ts`); deleted only by the `positions.prune` job. Never in the event journal (#19): a position write inserts rows and, at most, queues jobs.

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/positions` (`positions:write` or `:self`) | Stored, or ignored when its sender already sent one for that `recorded_at` (the same truck and driver; unique `position_once`) or has one within `POSITION_MIN_INTERVAL_SECONDS` for the same truck and driver |
| Stored | `positions.prune` [older than `POSITION_RETENTION_DAYS`, which is not 0] | Deleted, as are kept roads that start where a truck set off (`pruneSeenStarts`) and were answered as long ago |

Geofence, per trip stop (implicit: the stop's actual times and `geofence_paused`):

| From | Event | To |
| --- | --- | --- |
| Current stop, no arrival, not paused | points inside the radius (or the facility's polygon, F8) spanning at least `GEOFENCE_DWELL_SECONDS` (`trip.geofence` job) | Arrived at the first such point's time (`arrival_source` geofence) |
| Current stop, arrived, no departure, not paused, `GEOFENCE=on` | points beyond 1.2 times the radius (or more than 50 m outside the polygon) spanning the dwell time, after the arrival | Departed at the first such point's time (`departure_source` geofence); the next stop becomes current |
| Any | a person sets a time | that time, `manual` (never overwritten by the geofence) |
| A stop with a time | a person clears it | the time empty, `geofence_paused` |

Invariants:

- **P1.** A `positions:write:self` point is the caller's own: a device's truck, or a driver's profile with the truck they were seated in at `recorded_at` from the seat history; naming a truck or driver is 422 `position-subject`. A `positions:write` point names its truck or driver (which must exist).
- **P2.** Points are in range, not (0, 0), and at most 15 minutes ahead of the server. Points older than ones held are stored; order is by `recorded_at`.
- **P3.** A position write never takes `FLEET_WRITE_LOCK`. It queues `trip.geofence` (dedupe key `trip.geofence:<trip id>`) only for a trip whose current stop its new points could change: a point inside before an arrival, or outside after one. The job reads up to 48 hours of the truck's points (a trip with no truck: its driver's) from the previous stop's departure or the dispatch, and writes through `applyGeofenceTimes` (TR13), going on through at most 10 stops while a backlog covers them.
- **P5.** Only the trip's own sources judge it: device and integration points, and `driver` points whose driver is the trip's driver or co-driver now. A point a driver's app sent for a truck they sat in, but who is not on the trip, neither queues the job nor counts in it. `applyGeofenceTimes` is given the truck, driver and co-driver the points were read for and writes nothing when the locked trip has another; the job then reads the points again for the trip as it is.
- **P6.** Batches of one sender are stored one at a time (advisory lock per principal). A `:self` sender with `POSITION_HOURLY_LIMIT` points received in the last hour is refused (429 `too-many-requests`), so it ends at most one batch over.
- **P4.** `positions.prune` is queued at boot (dedupe key `positions.prune`) when retention is not 0, deletes 10,000 oldest rows past retention per run, and queues itself again at once while there were that many, else a day later.

## 31. Document

Since R24 (migration 0042). One `document` row per paper, its pages in `document_page` (each naming a `blob` by SHA-256), its links in `document_link` and its audience in `document_audience`. Written through `src/documents/store.ts`. Explicit: `archived_at` (with `archived_by`, CHECK `document_archived_together`).

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/documents` (`blobs:write`, or `:self` within its rules) | Live |
| Live | `PATCH /v1/documents/{id}` | Live, only the named fields changed |
| Live | `DELETE /v1/documents/{id}` [backs no live invoice] | Archived |
| Live | `DELETE` [linked to an invoiced load, one of its stops, a trip stop serving one, or a trip carrying one] | refused, 409 `document-in-use` |
| Archived | `DELETE` | Archived, unchanged (204) |
| Archived | `olliefms document purge --archived-before D` [archived before D, backs no live invoice] | Deleted with its pages, links, audience and access log; files no other page names deleted from the store after commit |

Invariants:

- **DOC1.** A file is written to the store before its blob row, and only after the upload passed its checks (a crash leaves only a file no row names, which `document purge` deletes once a day old). A file's bytes never change: its name is its SHA-256.
- **DOC8.** A scale ticket's papers (`scale_ticket_id`) are read by whoever's own ticket it is (section 47), and count as linked to the ticket's trip: for a customer's required documents while the ticket is not voided, and for `document-in-use` always.
- **DOC9.** A tip's photos (`facility_tip_id`) follow TI8 (section 53).
- **DOC7.** A committed blob row's file is in the store. An upload takes each file's advisory lock (`lockBlob`, two-key form, key `0x6f6c6c62` and `hashtext(sha256)`) shared in its row transaction; `document purge` checks that no blob row names a file and deletes it under the same lock taken exclusive, in a transaction per file (the one store call made inside a transaction). An upload whose bytes were already stored can therefore lose them only to a purge that finished before its rows committed, and it checks the store after commit and writes them again.
- **DOC2.** Each link and audience entry names exactly one record (CHECKs), by foreign key, once per document (unique indexes). `allDrivers` is a boolean entry.
- **DOC3.** Money types (rate_confirmation, accessorial, invoice_backup) are never answered to a caller without `rates:read`, and never have an audience.
- **DOC4.** `:self` reach is computed at read time from the trips, roster (`truck_seat` not unseated, `trailer_hitch` not dropped) and terminal as they are now.
- **DOC5.** Every page served writes one `document_access` row; the `documents.access-prune` job deletes rows older than `DOCUMENT_ACCESS_LOG_RETENTION_DAYS` (not 0).
- **DOC8.** A document that reaches a load with a live invoice stays with it: it is neither archived nor purged, and a change is refused (409 `document-in-use`) when it would no longer reach that load by any link, would stop counting for it (one on a cancelled trip or a voided ticket reaches a load without counting), or, by its type, would leave the load without a document the customer requires (`src/documents/evidence.ts`). That covers its links and type, the trip and documents of a scale ticket, and a trip or trip stop removed with its links. A scale ticket voided, or a second load added to a trip, leaves the links as they are, so it is refused only when a document the customer requires would stop counting. An archived document holds nothing back. Trips are locked, then all the loads in id order, before the check, and issuing locks the loads before it counts their documents, so neither slips past the other. Voiding the invoice frees it. A `:self` caller lists no archived document, as it reads none.
- **DOC10.** Whether a document is in use (`linked`) is worked out when read, from its links and from every record that names it in a column of its own (`NAMING`, `src/documents/about.ts`), voided and archived ones included; an audience doesn't count. A `:self` caller is refused the question and told of links only.
- **DOC6.** Issuing an invoice for an open freight load (section 28) checks the customer's `required_documents` against the live documents linked to the load, its stops, trip stops serving them (not skipped, trip not cancelled), or a trip not cancelled that carries this load and no other; missing types are 409 `documents-missing` unless `waiveDocuments.reason` is given, which is stored as `invoice.documents_waived_reason`.

## 32. Webhook and delivery

Since R25 (migration 0043, `src/webhooks/`). A `webhook` belongs to one principal (`principal_id`, at most 10 not deleted) and keeps the scopes of the token that registered it; it carries a notification type only if one of the type's scopes is among them (`webhookCarries`), the type is in its `types` (null: all), and the type goes by webhook. Its URL is `https` (or `http` with `WEBHOOK_ALLOW_HTTP=on`), with no credentials or fragment, and every address its host resolves to is public or inside `WEBHOOK_ALLOWED_CIDRS` (`src/webhooks/ssrf.ts`), checked when it is registered or changed and again on every delivery, which connects to the address checked. The secret (`whsec_…`) is shown once, at create and rotate; the previous one also signs for 24 hours after a rotation.

Webhook: Active → Disabled (by its owner, an administrator, a `410 Gone`, or `AUTO_DISABLE_FAILURES` (10) deliveries given up on in a row with no success for three days) → Active (its owner, `enabled: true`: failed deliveries of the last three days are sent again). Active or Disabled → Deleted (`deleted_at`; *terminal*; its queued deliveries are skipped).

Delivery (`webhook_delivery`, one per webhook and notification, or one per ping): Pending → Succeeded (a 2xx; *terminal*); Pending → Pending (any other answer or none: `webhook.deliver` retries after 5 s, 5 min, 30 min, 2 h, 5 h, 10 h and 10 h, or after the receiver's `Retry-After` if longer, up to 10 h); Pending → Failed (eight tries, a 410, or the webhook turned off); Pending → Skipped (the webhook was deleted, `WEBHOOKS=off`, the notification is gone, or the owner or the webhook no longer holds the type's scope; *terminal*); Failed → Pending (its owner's retry, or turning the webhook back on within three days). A notification raised while its owner's webhook is off is logged as Failed at once and not sent. `notifications.prune` removes finished deliveries older than `WEBHOOK_LOG_RETENTION_DAYS`.

| From | Event | To |
| --- | --- | --- |
| (none) | fanout, webhook active | Pending (job queued) |
| (none) | fanout, webhook off | Failed (not sent) |
| (none) | `POST /v1/webhooks/{id}/ping` [no ping of this webhook pending] | Pending |
| Pending (a ping) | `POST /v1/webhooks/{id}/ping` | the same one, sent now |
| Pending | receiver answers 2xx | Succeeded; webhook `last_success_at` set, `failed_in_row` 0 |
| Pending | other answer, timeout or refused target | Pending (retry); after the last try Failed, `failed_in_row` + 1 |
| Pending | receiver answers 410 | Failed; webhook Disabled; `webhook.disabled` raised to the owner |
| Pending | webhook deleted, scope lost, notification gone | Skipped |
| Failed | `POST …/deliveries/{id}/retry`, or the webhook turned back on within three days | Pending |

Invariants:

- **W1.** A webhook never receives more than its owner gets now: the notification is the owner's, the owner would still be picked for it by the fanout (`stillReceives`, src/notifications/audience.ts: active, a fresh audience record, in built-in mode its scopes cut to the account's entitlement now, `notifications:read`, and the type's own rule, so a compliance notice needs `compliance:read` or to be the driver it is about, and a trip's dispatch goes to the crew it has now; what changed on a trip still goes to the crew it was raised for), and the webhook's stored scopes hold one of the type's, checked at each try, retry and resend.
- **W2.** Every request carries `webhook-id` (`ntf_<notification id>`, or `ping_<delivery id>`, the same on every retry), `webhook-timestamp` and `webhook-signature` (Standard Webhooks, HMAC-SHA256 over `id.timestamp.body`). The body is the notification as its owner's list shows it, with `causeEventId`.
- **W3.** No request goes to a private, loopback, link-local, multicast or reserved address unless an operator listed it; no redirect is followed; no proxy is used; no request runs inside a transaction.
- **W4.** The secret is never returned except by create and rotate, never logged, and never shown to an administrator.

Push subscriptions (`push_subscription`) are one per browser endpoint, at most 10 a principal (the oldest goes), on a host in `PUSH_ALLOWED_HOSTS`, only while `VAPID_SUBJECT` is set. `push.deliver` sends one notification to one subscription, after the same check of its recipient as W1 at each try (5 tries; a 404 or 410 deletes the subscription; another 4xx gives up). Each try also skips one whose type's push the recipient has turned off since, and one read since it was queued (`unlessRead` in the job, set only when it arrived unread, so a type with in-app off is still pushed). Every sign-out everywhere (`revokeUserCredentials`, disabling or re-enabling a service account or a principal of an external issuer, and every relink or unlink) deletes the principal's subscriptions and sets `principal.signed_out_at` (`endPushSubscriptions`, src/core/auth/signedOut.ts); registering share-locks the principal row and refuses (401 `invalid_token`) an access token issued at or before that moment, so none registered meanwhile or after outlives the sign-out. An external issuer's token must be 60 seconds newer (its clock may run ahead), and one with no `iat` is refused for 24 hours. Every webhook write by its owner makes the same check (`assertSignedInSince`). Each try leaves one log line with its outcome and the push service's status (`pushLine`), and the fanout one per recipient saying whether there was anywhere to push; both hold ids only, never the endpoint or the words. The VAPID key pair is made once and kept in `settings` (`vapid_keys`); `olliefms push rotate-key` replaces it and deletes every subscription.

## 33. Expense

Since migration 0044 (resubmission: 0080). One `expense` row per cost, any category (fuel and tolls included; there are no separate fuel or toll records). Receipts are documents linked through `document_link.expense_id` (section 31). `submitted_by`, `reviewed_by` and `voided_by` reference `principal.id`. Every write goes through `src/expenses/store.ts`, which locks the expense row for update and writes one event; being paid back outside a statement is section 67. Explicit: `expense.status`, a generated column (`voided` when `voided_at` is set, else `submitted` when `decision` is null, else `decision`: `approved` or `rejected`). `disposition` (approved, partial, rejected) and `payEffect` are worked out when read, never stored.

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/expenses` (`expenses:write`, or `expenses:write:self` as the caller's own driver) | Submitted |
| (none) | `POST /v1/expenses` with `approve` (`expenses:review` as well) | Approved |
| Submitted | `PATCH /v1/expenses/{id}` | Submitted, the named fields changed |
| Approved or Rejected | `PATCH` naming only `notes` or `documentIds` | the same state |
| Rejected | `PATCH` naming anything else | Submitted, the review cleared (a resubmission) |
| Rejected | `POST …/resubmit` `{note?}` (`expenses:write`, or `expenses:write:self` on the caller's own) | Submitted, the review cleared (a resubmission), nothing else changed |
| Submitted, Approved or Voided | `POST …/resubmit` | refused, 409 `expense-state` |
| Approved | `PATCH` naming anything else, with `expenses:review` | Submitted, the review cleared |
| Approved | the same without `expenses:review` | refused, 403 naming `expenses:review` |
| Submitted, Approved or Rejected | `POST …/review` `{decision: approve, approvedAmount?, note?}` (`expenses:review`) | Approved |
| Submitted, Approved or Rejected | `POST …/review` `{decision: reject, note}` | Rejected |
| Submitted, Approved or Rejected | `POST …/void` `{reason}` (`expenses:review`) | Voided (*terminal*) |
| Voided | `POST …/void` | Voided, unchanged (the first reason kept) |
| Voided | `PATCH` or `POST …/review` | refused, 409 `expense-state` |
| Submitted, never reviewed | `DELETE /v1/expenses/{id}` (`expenses:delete`, or its submitter) | gone; its document links go, the documents stay |
| Submitted after a review (`reviewed_before`), Approved, Rejected or Voided | `DELETE` | refused, 409 `expense-state`; it is voided instead |

Invariants:

- **X1.** `amount` is above zero (CHECK `expense_amount_positive`). Approved: `0 < approved_amount <= amount`; otherwise `approved_amount` is null (CHECK `expense_approved_amount`). `decision`, `reviewed_at` and `reviewed_by` are set together (CHECK `expense_review_whole`); `voided_at`, `voided_by` and `void_reason` together (CHECK `expense_void_whole`). A quantity has its unit (CHECK `expense_quantity_unit`); fuel detail only on fuel (400 from the store).
- **X2.** A partial approval and a rejection carry a note (400 otherwise). `incurred_on` is never after the fleet's today; `incurred_at` at most 15 minutes ahead.
- **X3.** Pay effects (`payEffectOf`): driver-paid, fleet-carried: reimburse the approved part. Company-paid, driver-carried: deduct the whole amount once reviewed. Company-paid, fleet-carried: deduct the denied part. Driver-paid, driver-carried: none. Submitted and voided: none.
- **X4.** A review whose result has a pay effect needs a live (not archived) document linked to the expense, or `waiveDocuments` with a reason, which is stored in `documents_waived_reason` and the event (409 `documents-missing` otherwise). A later edit or `…/resubmit` that sends the expense back to submitted clears the review and the waiver.
- **X5.** `charge_to` left out at creation comes from the driver's classification (`defaultChargeTo`): owner-operator and lease-purchase drivers carry their own costs except `lumper` and `scale`; company drivers' costs and costs with no driver are the fleet's. It never changes by itself afterwards.
- **X6.** A `:self` writer's expense always has their driver profile as `driver_id`; `driver_id`, `charge_to`, `billable`, `load_id` and `external_ref` are set only with `expenses:write`. A trip, truck or trailer such a writer names is theirs around `incurred_on` (their trip; a seat in the truck, or a hitch of the trailer to a truck they sat in, overlapping the day before to the day after). When the writer moves `incurred_on`, the truck and trailer the expense keeps are judged again on the new day (422 `link-unavailable`). When the moment is known and they are left out, `trip_id` and `truck_id` come from the trip the driver was on (dispatched, not yet completed or cancelled) and the seat they held.
- **X7.** `(source, external_ref)` is unique when `external_ref` is set (409 `expense-external-ref-taken`), so an import can never add one transaction twice.
- **X8.** Reads: `expenses:read` reaches all, `expenses:read:self` those whose `driver_id` is the caller's driver profile (a device reaches none). `payEffect` needs `pay:read`, except on a driver's own. Events `expense.created`, `expense.updated` (old and new values, masked like the expense), `expense.reviewed`, `expense.voided` and `expense.deleted` are shown to `expenses:read`.
- **X8a.** A create by a caller with `expenses:write` and no read scope answers with the expense, without `payEffect`, `reimbursement`, `tripId`, `truckId`, `trailerId` and `chargeTo` (`presentWrittenExpense`).
- **X9.** A review by someone other than the submitter raises `expense.reviewed` to the submitter (section 17).
- **X10.** An expense on an approved settlement statement's line is locked (section 41, ST-I3): `PATCH` naming anything but `notes` or `documentIds`, `…/resubmit`, `…/review` and `…/void` answer 409 `settled` until the statement is reopened. One a live vendor bill counts refuses `…/resubmit` too (409 `accounting-state`, section 49).
- **X11.** Every resubmission, by the call or by an edit, records `resubmitted_at`, `resubmitted_by`, `resubmit_note` (the call's, null for an edit) and `rejection_note` (the cleared review's note), shown as `resubmission`. It stays through later reviews and is replaced by the next resubmission; a reviewer's edit of an approved expense is not one. Moving the expense to another driver clears it, so nobody reads what was said about someone else's (the journal keeps it). Every review taken away sets `reviewed_before`, which nothing clears. The time and the person are set together, and no note without them (CHECK `expense_resubmission_whole`). It writes `expense.updated`, `changed` naming `status`, `review` and `resubmission`.
- **X12.** An expense paid back outside a statement refuses the same changes, 409 `expense-state`, until that payment is undone (section 67).

---

## 34. Module

Since migration 0045 (the module host, ADR 0002 phase 1). One `module_state` row per module this instance has ever loaded, keyed by tenant and name (since migration 0046; each tenant gets its rows when it first uses a module), created disabled at boot or by a CLI command and never deleted. Written only by `src/modules/state.ts`; the administrator operations are `src/modules/ops.ts`, used by the API (`src/modules/routes.ts`) and the CLI (`src/modules/cli.ts`), each in one read-committed transaction with its `admin_audit` row and the row locked first. Explicit: `enabled`, `connection_status` (CHECK `module_state_connection`). Event delivery is one `module.events` job per module and tenant (dedupe key `module.events:<name>`, `delivery` lane) following `event_cursor`.

| From | Event | To |
| --- | --- | --- |
| (none) | module loaded (`ensureStates`) | disabled, cursor null, not connected |
| disabled | enable | enabled, cursor = newest event id, delivery error cleared, delivery queued |
| enabled [delivery error] | enable | enabled, delivery error cleared, delivery queued from the cursor |
| enabled | disable | disabled (cursor kept; delivery job ends at its next run) |
| enabled | delivery handles an event | cursor = that event's id |
| enabled | delivery finds no more wanted events up to the journal head it read | cursor = that head; next run in 60 s or when a wanted event is written (a delivery waiting to retry keeps its backoff) |
| enabled | delivery gives up (the module's handler threw a non-retryable error, or 25 tries; the core's own errors around it are retried) | enabled, `delivery_error` set; no delivery job |
| any | settings put | settings replaced, secrets set, kept or cleared |
| not connected or error | connect callback with a live state, its starter still holding `system:admin` | connected (credentials encrypted, account) |
| connected | the module reports its credentials refused | error (credentials kept) |
| connected or error | disconnect | not connected (credentials null) |

Invariants:

- **M1.** A module receives an event only while enabled, only events written after its last enable from disabled, and each wanted event at least once, in id order: the cursor moves only forward (`greatest`), and only past an event once its handler returned or past events it does not subscribe to. Event ids commit in id order (section 5, #19), so the cursor never passes an event that has yet to commit.
- **M2.** A failing event holds that module's later events and no other module's.
- **M3.** A module job (`<name>.<kind>`) runs only while its module is enabled; otherwise it is held (section 21), never failed for that.
- **M4.** Secret settings and credentials are stored only as AES-256-GCM ciphertext bound to module and field (`src/modules/secrets.ts`), are never returned by the API or CLI, and are never written to `admin_audit` (only setting names).
- **M5.** A connect state (`module_connect_state`) is stored as a SHA-256 hash, is single use (deleted when taken, whatever follows) and lives 10 minutes. The module's `start` and `finish` run outside any transaction. The callback judges the starting principal's authority now (built-in mode), before `finish` and again in the transaction that stores the credentials.
- **M6.** A module's tables live in schema `mod_<name>`, migrated at boot after the core under `MIGRATION_LOCK`; removing a module from `OLLIE_MODULES` deletes nothing.
- **M7.** A module's scopes (`<name>.<resource>:<action>`), event kinds (`<name>.<kind>`) and notification types (`<name>.<type>`) are registered at boot for every loaded module, enabled or not (`src/modules/catalogs.ts`), and never change while the process runs. A module writes journal events only for the kinds it declares, with types under its own name and actor `system`, and raises only its own notification types (dedupe key `<name>:<key>`), both through its transaction (`ModuleTx.writeEvent`, `ModuleTx.notify`), so they commit with its rows or not at all.
- **M8.** While a module's transaction runs core code (enqueue at once; events, notifications and their jobs at commit), `search_path` is the server's default, so a table in `mod_<name>` never stands in for a core table.
- **M9.** Events reach a module with their payloads unmasked (docs/operations/modules.md, "What a module sees").

## 35. Tenant

Since migration 0046 (the tenant-aware core, ADR 0002 phase 2; operations: docs/operations/tenancy.md). One `tenant` row per company the server holds; `default` (`00000000-0000-0000-0000-000000000001`) always exists and is the only one served without a tenancy module. Written only by `src/tenancy/store.ts`, through `src/tenancy/ops.ts`: by `olliefms tenant ...` (`src/tenancy/cli.ts`), audited with no tenant, or by the operator's API (`/v1/instance/tenants`, `src/tenancy/routes.ts`, `instance:write`; `instance:provision` is enough to create one), audited in the default tenant (docs/operations/operator-access.md). Explicit: `status` (CHECK, `active` or `suspended`). Derived (`stateOf`, src/tenancy/state.ts): a tenant whose status is `active` is closed once `closed_from` has come (migration 0097, docs/design/closed-companies.md), and deleted once `deleted_at` is set (migration 0098). Its row is never deleted.

| From | Event | To |
| --- | --- | --- |
| (none) | `tenant create`, or `POST /v1/instance/tenants` | active |
| active | `tenant suspend`, or `PUT .../suspension` (not `default`) | suspended: requests answer 403 `tenant-suspended`, its jobs stay queued |
| suspended | `tenant resume`, or `DELETE .../suspension` | active, or closed if `closed_from` has come |
| active | `tenant close`, or `PUT .../closure`, with a time to come (not `default`) | active, `closing` shown to its owner |
| active | `closed_from` comes, or it is closed with no time given | closed: requests outside `OPEN_WHEN_CLOSED` answer 403 `company-closed` |
| closed, or active with a closing to come | `tenant reopen`, or `DELETE .../closure` | active, all closing and deletion columns null |
| closed | `tenant deletion schedule`, or `PUT .../deletion` | closed, `delete_after` and `delete_reason` set; `tenancy.deletion-notices` warns its owners |
| closed, deletion scheduled | `tenant deletion cancel`, `DELETE .../deletion`, or closed on other terms | closed, nothing scheduled |
| closed or suspended, `delete_after` come, `delete_warned_at` a week ago (or `--told-on`) | `tenant delete --confirm` | deleted (*terminal*): requests answer 404, no job of it is claimed; then its files and rows go, and `deletion_finished_at` is set. Shown as `deleting` until then |

Invariants:

- **T1.** Every table outside `tenant`, `settings`, `rate_limit_bucket`, `ifta_rate`, `usage_total` and the migrations table carries `tenant_id` with row-level security enabled and forced and the `tenant_isolation` policy (`ollie_tenant_visible`); a module's tables too, or boot fails (`unscopedTables`, src/db/migrate.ts). Pinned by test/integration/tenancy.test.ts.
- **T2.** A connection's tenant is set when it is borrowed from the pool (`app.tenant_id`, `app.tenant_scope`, src/db/client.ts), from the AsyncLocalStorage scope (`runInTenant`, `asSystem`, src/tenancy/context.ts) or the process fallback (the default tenant on a single-tenant server, in tests and in the CLI; none on a multi-tenant server). With no tenant a connection sees no rows and writes none. Code never writes `tenant_id`: the column defaults to `ollie_current_tenant()`.
- **T3.** Only the server's own work runs as the system (every tenant): migrations, job claiming, LISTEN, queueing instance jobs, `olliefms tenant`. A claimed job runs as its tenant, or as the system when it has none (`positions.prune`, `documents.access-prune`, `compliance.scan`, `notifications.prune`, `email.prune`, `tenancy.deletion-notices`, which visit each tenant themselves, and `usage.measure`). What companies use is also written, and read for the operator, as the system (`src/usage/`): numbers only.
- **T4.** Job claiming skips suspended tenants, and for a closed one takes only the kinds that are not `heldWhenClosed` (modules' jobs and events, `factoring.report`), so what was queued when it closed is finished then; `forEachTenant` visits active tenants only, so nothing new is queued. It prefers the tenant with the fewest running jobs; dedupe keys are per tenant (section 21).
- **T5.** Event and notification NOTIFY payloads are `<tenant>:<id>`; a stream subscriber gets only its own tenant's rows. Advisory locks are per tenant (`src/db/locks.ts`), the default tenant keeping the old keys so a mixed-version restart can't run two writers.
- **T6.** Unique numbers (invoice and trip numbers, unit numbers, usernames, names) are unique per tenant; event, job and row ids stay global.
- **T7.** Blob files of a tenant other than `default` live under `t/<tenant id>/` in the blob store.
- **T8.** A tenant with a base URL answers at its own addresses (`src/tenancy/urls.ts`, `tenantConfig`): public links, passkey RP ID, and in built-in mode its own issuer `<base URL>/idp`, signing keys, discovery, key set, cookies and API resource. A token signed by one tenant's issuer is refused at every other tenant. An instance learns a base URL from the request, job or command that names the tenant; a non-default tenant it hasn't learned has no address. With an external issuer the issuer and resource are the server's, not the tenant's.
- **T9.** An operator scope (`operatorOnly` in src/core/auth/scopes.ts: `instance:read`, `instance:provision`, `instance:support`, `instance:write`) is in no role bundle, is never given to a user, a self-registered client or over HTTP, and is given by the CLI only to a service account of the default tenant. A token's operator scopes are dropped outside the default tenant (`scopesHere`). A caller changing a service account that holds one must hold it too, so a tenant's owner cannot take it over. Pinned by test/idp/operator-access.test.ts and test/integration/tenancy.test.ts.
- **T10.** `POST /v1/instance/tenants/{slug}/owner-invitation` (`src/idp/ownerInvitation.ts`) makes an owner only in a tenant with none, and issues a new link only to a sole owner of the same username, and does neither once any account of the tenant has had a password or a passkey (`user.set_up_at`, set by triggers on `account` and `passkey` since migration `0095` and never cleared, so removing the credential changes nothing): under the target tenant's owner lock and the user's row lock, so not while a link is being redeemed. A new link ends every earlier one of the account. Refused for the default tenant, a suspended one and one with no base URL. It writes in the target tenant within the operator's transaction (`inTenantOf`, src/tenancy/within.ts, the one place besides the pool that sets `app.tenant_id`), so the owner, the link and the audit row in the default tenant commit together. Pinned by test/integration/tenancy-provisioning.test.ts and test/unit/tenancy-boundary.test.ts.
- **T11.** In a closed tenant only the routes in `OPEN_WHEN_CLOSED` (src/tenancy/closed.ts), and the paths outside `/v1/` and `/track/` (sign-in, logo, API documents), are served; a tracking page or link answers 410. A suspension wins over a closing. An instance learns of either within ten seconds (`tenantNow`), and an open stream ends at its next heartbeat. Closing again replaces reason, time and `records_kept_until`, but with no time given a closed tenant keeps the time it closed. `records_kept_until` is for people to read: nothing is deleted by itself when it comes. Pruning by age goes on as in any tenant. Pinned by test/integration/closed-companies.test.ts.
- **T12.** The export (`/v1/export*`, `company:export`, src/export/) writes nothing but its `admin_audit` row and, for files, `document_access` rows with `via` `export`, committed before the first byte, and for the records the journal entries that were waiting (`drain`). A download ends within 30 seconds of its caller losing the scope or the tenant being suspended, after two minutes unread, after an hour, and when the server stops (`bodyOf`). The records are read in one repeatable-read, read-only snapshot. Every tenant table is in `EXPORTED` or `LEFT_OUT` (src/export/catalog.ts). Pinned by test/integration/export.test.ts.
- **T13.** Only `olliefms tenant delete` (src/tenancy/deletion.ts) deletes a tenant's rows and files, never the default tenant's. `deleted_at` can be set only on a tenant with `closed_from` and `delete_after` in the past (CHECK `tenant_delete_scheduled`) and is never cleared; nothing else changes a deleted tenant (`changeable`, src/tenancy/ops.ts). The append-only triggers on `events`, `admin_audit`, `ledger_entry` and `ledger_line` allow a DELETE only of a deleted tenant's rows (`ollie_tenant_deleted`). `delete_warned_at` is set only by a `company.deletion` email that was sent (src/email/send.ts), and such an email is cancelled when the plan it was queued for no longer stands (`warningStands`). Rows go in one transaction that holds the tenant's row locked and fails if any table with `tenant_id`, in any schema, still has one. Pinned by test/integration/company-deletion.test.ts, which puts a row in every table.

## 36. Email message

Since migration 0048 (R26, decisions B1 to B3; operations: docs/operations/email-and-branding.md). One `email_message` row per message to one address, queued by `queueEmail` (`src/email/store.ts`) in the transaction of the change that wants it and sent by the `email.send` job (`src/email/send.ts`, delivery lane). Explicit: `status` (CHECK).

| From | Event | To |
| --- | --- | --- |
| (none) | queued, address not suppressed | queued (one `email.send` job) |
| (none) | queued, address on the tenant's suppression list | suppressed (no job, no body) |
| queued | the transport accepts it | sent (`sent_at`, `transport`; body deleted) |
| queued | a temporary failure (connection, timeout, 4xx, or the relay refusing this server: its sign-in, its address, a sending limit) | queued (`attempts`, `last_error`; retried on the schedule) |
| queued | any other SMTP 5xx | failed (body deleted; address suppressed `rejected`, unless the refusal was a policy, 5.7.x) |
| queued | the eighth failure, or no transport (`EMAIL_PROVIDER=off` and no tenant SMTP) | failed (body deleted) |
| any | older than `EMAIL_LOG_RETENTION_DAYS` | deleted (`email.prune`) |

Invariants:

- **E1.** No message is sent inside a request or a transaction: only the `email.send` job sends, after the queueing transaction commits.
- **E2.** A message's body lives only while it is `queued`; every finished state has `body_text` and `body_html` null.
- **E3.** A tenant's own SMTP host is resolved and refused when any address is private or reserved, and the connection goes to the address checked (as webhooks, section 32); its port is 25, 465, 587 or 2525 with TLS. Its password is AES-256-GCM ciphertext bound to the tenant (`src/email/settings.ts`), never returned, logged or audited, and kept only for the host and user it was given for: a change of either without a password is refused (409 `smtp-password-required`).
- **E4.** An address on the tenant's suppression list (`email_suppression`, lowercase, unique per tenant) gets no message until someone removes it.
- **E5.** Only a tenant's own `system:admin` changes its SMTP server, brand or suppressions over the API, each audited; the operator's CLI works in one tenant (`--tenant`).


## 37. Tracking link

Since migration 0049 (R26, decisions B5 to B11 and B17; operations: docs/operations/tracking.md). One `tracking_link` row per recipient of one load's tracking, written only by `src/tracking/store.ts`. Its state is derived when read (`linkState`), never stored, from the link, the load's switch (`load_tracking.enabled`, no row means off), the load's cancellation and final delivery (`deliveredAtOf`, from trips), and the tenant's tunables `TRACKING_EXPIRE_AFTER_DELIVERY_DAYS` and `TRACKING_MAX_DAYS`.

| From | Event | To |
| --- | --- | --- |
| (none) | load created, or moved to a customer, with an active contact | paused or active (one link per contact; created loads take the customer's switches) |
| (none) | the office adds a recipient | paused or active |
| active | the load's tracking switched off | paused |
| paused | switched on | active |
| active or paused | the office revokes it, or the load moves to another customer (links copied from contacts) | revoked |
| active or paused | the load is cancelled, `TRACKING_MAX_DAYS` after creation, or `TRACKING_EXPIRE_AFTER_DELIVERY_DAYS` after final delivery | expired |

Invariants:

- **T1.** Only an active link shows the load; a paused one shows only the carrier; revoked and expired answer 410 and unknown tokens 404, the same for the page and the JSON.
- **T2.** What a link shows is built from an allow-list (`src/tracking/view.ts`): never a driver, truck, trailer, rate, document, note, instruction or check call. Pushed updates (section 38) add only a check call's status and delay reason.
- **T3.** A position is shown only while a dispatched, live trip carrying the load has one of its stops not yet departed and the load is not delivered or cancelled, only a point taken since that dispatch and under two hours old, rounded to 0.01 degree unless `load_tracking.precise`. `position.near` is `placeNear` (`src/geocoding/places.ts`, bundled data, no network) of the coordinates shown, never of the point they were rounded from.
- **T4.** A token is 256 random bits (`olltr_` and 43 base64url characters), unique per tenant, and looked up only in the request's tenant. It is kept as is, so the office can copy the URL at any time (decision B6 as changed).
- **T5.** Email about a load goes only to an active email link whose holder has not unsubscribed (`unsubscribed_at`), through `queueEmail`, with List-Unsubscribe one-click headers.
- **T6.** Customer defaults (`customer_tracking`, `customer_tracking_contact`) affect only loads created or moved after the change.

## 38. Tracking update and webhook delivery

Since migration 0050 (R26, decisions B12 to B16; operations: docs/operations/tracking.md). The `tracking.tick` job (`src/tracking/updates.ts`, default lane, one instance job that visits each tenant and requeues itself a minute later) follows the event journal from the tenant setting `tracking.events_cursor` (`load.updated`, `trip.updated`, `check_call.created`), compares each touched load's `trackingView` with its `tracking_snapshot`, and writes one `tracking_update` per change. Explicit: `tracking_update.type`, `tracking_webhook.status` and `tracking_webhook_delivery.status` (CHECK).

Updates:

| Event | Update |
| --- | --- |
| tracking switched on | none (a snapshot is taken: only what follows is pushed) |
| status reaches dispatched, not cancelled | `dispatched` |
| a stop's actual arrival or departure appears | `arrived`, `departed` (at that time) |
| a stop's ETA moves 30 minutes or more since the last one sent, 30 minutes or more after it, before arrival | `eta_changed` |
| a check call on a trip carrying the load | `check_call` (status and delay reason) |
| status becomes delivered or cancelled | `delivered`, `cancelled` |
| older than 30 days | deleted |

Webhook delivery (`tracking_webhook_delivery`, sent by the `tracking.webhook` job, delivery lane, `src/tracking/webhooks.ts`):

| From | Event | To |
| --- | --- | --- |
| (none) | an update of a type the customer's active webhook carries, or a position due at its interval | pending (one job; unique per webhook and update or minute) |
| pending | 2xx | succeeded (`last_success_at` on the webhook, failure count reset) |
| pending | another answer, a refused target or a network error | pending (retried on the R25 schedule) |
| pending | 410 Gone | failed; the webhook disabled |
| pending | the eighth failure | failed; the webhook disabled when failures run on with no success for 3 days |
| pending | the webhook deleted or disabled, `WEBHOOKS=off`, or the load's tracking off | skipped |
| any | older than `WEBHOOK_LOG_RETENTION_DAYS` | deleted (by the tick) |

Invariants:

- **U1.** Nothing that changes a load or trip writes an update: only the tick derives them, after commit, from the journal and the view, under a per-tenant advisory lock. On a tenant's first run the cursor starts at the journal's head.
- **U2.** A webhook body's `load` is the link view (section 37, T2 and T3), and `link` a tracking link of kind link the server keeps for that webhook on the load. Its `id` (`trk_<update id>`) is the `webhook-id` on every attempt.
- **U3.** A tracking webhook's URL is checked by the R25 SSRF guard on create, change and every attempt; its secret is shown only by create and rotate (both refuse Idempotency-Key) and never logged or audited.
- **U4.** An email link gets updates made after it was, of the types it chose (default every type but position), at most one message every 10 minutes (`last_update_email_at`) and none when there is nothing new, only while active and not unsubscribed. `updates_through` moves in the same transaction that queues the message, only if unchanged, so two ticks never send twice.
- **U5.** Timed positions are off unless the recipient sets `position_minutes`. A position goes out only when the view would show one, the point is newer than the last one sent, and the recipient's interval (webhook 15 to 240 minutes, email 120 or 240) has passed.

Page sign-ups (since migration 0051, `src/tracking/signup.ts`):

| From | Event | To |
| --- | --- | --- |
| (none) | an email posted on an active link's page or `/v1/tracking/{token}/subscriptions` | an email link, unconfirmed (`confirm_hash`; a `tracking.confirm` message) |
| unconfirmed | its owner POSTs the mailed code within 48 hours | confirmed (`confirmed_at`): gets updates as any email link |
| unconfirmed | a day after its code expired | deleted (by the tick) |
| (none) | a URL posted on an active link's page or `/v1/tracking/{token}/webhooks` | a webhook, `pending` (one `tracking.verify` job) |
| pending | its receiver answers the signed check with a 2xx and the challenge | `active` (`verified_at`) |
| pending | the fourth failed check | deleted |
| any | the link it was signed up from is revoked | revoked (email link) or deleted (webhook) |

- **U6.** A page sign-up is sent nothing until its owner proves it: an email link only once confirmed, a webhook only once active. The check, like every delivery, runs in a delivery-lane job, never in the request.
- **U7.** At most 10 email sign-ups and 2 webhooks per link, made only from an active link, and limited per client network (`tracking-signup`); a sign-up from another site's page is refused. Revoking a link ends everything signed up from it (`revokeSignups`).

## 39. Maintenance record and program

Since migration 0052 (decisions MA1 to MA10; operations: docs/operations/maintenance.md). One `maintenance_record` per job on exactly one truck or trailer (CHECK `maintenance_record_one_unit`; the unit is never changed). Every write goes through `src/maintenance/store.ts`, which takes `FLEET_WRITE_LOCK` (a record can change its unit's out-of-service flag and inspection date), locks the record for update and writes one event. Explicit: `maintenance_record.status`, a generated column (`cancelled` when `cancelled_at` is set, else `completed` when `completed_on` is set, else `in_progress` when `started_at` is set, else `open`). What is due is worked out when read (`src/maintenance/due.ts`), never stored.

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/maintenance` (`maintenance:write`) | Open, or In progress with `startedAt` |
| (none) | `POST /v1/maintenance` with `complete` | Completed |
| Open | `PATCH` `startedAt` | In progress |
| In progress | `PATCH` `startedAt: null` | Open |
| Open or In progress | `POST …/complete` | Completed (*the unit released*, see M2) |
| Completed | `POST …/complete` | Completed, unchanged |
| Open or In progress | `POST …/cancel` `{reason}` | Cancelled (*the unit released*) |
| Cancelled | `POST …/cancel` | Cancelled, unchanged |
| Completed | `POST …/cancel` | refused, 409 `maintenance-state` |
| Cancelled | `POST …/complete` | refused, 409 `maintenance-state` |
| Completed or Cancelled | `POST …/reopen` | Open or In progress (the completion or cancellation cleared; out of service not restored) |
| Completed or Cancelled | `PATCH` `startedAt`, `scheduledFor` or `outOfService: true` | refused, 409 `maintenance-state` |
| any | `DELETE` (`maintenance:delete`) with no expense or document naming it | gone |
| any | `DELETE` while one does | refused, 409 `maintenance-in-use` |

Invariants:

- **M1.** No money on a record (MA3): its cost is the expenses whose `maintenance_id` names it, worked out when read (approved and submitted totals, voided ones left out) and shown only with `expenses:read`. An expense naming a record is on the record's truck or trailer (422 `link-unavailable`), filled in when left out at creation; linking or unlinking does not send an approved expense back for review.
- **M2.** `outOfService: true` sets the unit's out-of-service flag (reason "Maintenance: <description>") and stores the moment in `out_of_service_set_at`. Completing, cancelling, deleting or `outOfService: false` clears the unit's flag only if its `out_of_service_at` is still that moment, so a flag the office changed meanwhile stays.
- **M3.** An `annual_inspection` record is in the `inspection` category (400 otherwise). Completing it sets the unit's `inspection_due_on` to `nextInspectionDueOn`, after `completed_on`, or a year after `completed_on` (29 February to 28 February).
- **M4.** `completed_on` is never after the fleet's today. A unit that is archived takes no new record (422 `link-unavailable`); its records stay (49 CFR 396.3).
- **M4a.** Since migration 0078, `odometer_read_on` and `engine_hours_read_on` are the fleet's day the record's readings were taken: `completed_on` when given with the completion, else the day entered; completing without a reading keeps the day (or takes `completed_on` when that is earlier), reopening keeps it, and correcting one on a finished record keeps it too. Null while there is a reading only on older rows, which count from `completed_on`, else the earlier of `started_at` and `created_at`.
- **M5.** A record's `service_id` is a service of a program its unit is in (422 otherwise); a removed service leaves its records with `service_id` null.
- **M6.** Events `maintenance.created`, `.updated` (old and new values), `.completed`, `.cancelled`, `.reopened`, `.deleted` are shown to `maintenance:read`; `costs` in them needs `expenses:read`.

Programs (`src/maintenance/programs.ts`): a `maintenance_program` (for trucks or trailers, a name unique among active programs) has `maintenance_service` rows (at least one of `every_miles`, `every_engine_hours`, `every_days` each, all above zero) and `maintenance_assignment` rows (one per unit per program, with `started_on`, `start_odometer`, `start_engine_hours` and per-service `overrides`). Archived, never deleted. Events `maintenance_program.created` and `.updated` (`services`, `units` and the fields changed), shown to `maintenance:read`.

- **M7.** A service's last done is the latest completed record naming it on that unit, else the unit's start in the program. It is due at last done plus each interval (the unit's override first); `overdue` past any, `due_soon` within `MAINTENANCE_DUE_SOON_DAYS`, `_MILES` or `_ENGINE_HOURS` of any (tenant tunables), else `ok`. The current odometer is the highest of the truck's latest position reading and its records' and expenses' odometers; engine hours come from records. Each item returns both as `current`, with the fleet's day each was read (the latest among equal readings; worked out in Node, since Postgres refuses some zone names a terminal may have), null exactly when the reading is.
- **M8.** The `compliance.scan` job raises `maintenance.due` (section 17) once a local day per tenant (tenant setting `maintenance_scan`), dedupe key `maintenance.due:<unit>:<service>:<last-done basis>:<state>`, so each state is raised once per last done. Dispatch adds a warning for each overdue service on the truck and its trailers and never refuses for it.

## 40. Defect

Since migration 0053 (decision MA6; operations: docs/operations/maintenance.md#defects-from-the-road). A `maintenance_defect` is a defect on exactly one truck or trailer (CHECK `maintenance_defect_one_unit`), reported by a driver or truck device on equipment it drives now (`maintenance:write:self`; `ownEquipment`, `src/maintenance/defects.ts`: a device's truck, or the truck a driver is seated in, and the trailers hooked to it) or by the office on any unit (`maintenance:write`). Every write takes `FLEET_WRITE_LOCK` (it can change a unit's out-of-service flag) and writes one event. Explicit: `status`, a generated column (`resolved` when `resolved_at` is set, else `scheduled` when `maintenance_id` is set, else `open`).

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/me/defects` on own equipment (or any unit with `maintenance:write`) | Open; *unsafe: the unit out of service* |
| (none) | the same on a unit not the caller's, archived or missing | refused, 422 `link-unavailable` |
| Open | named in a maintenance record's `defectIds` (create or `PATCH`) | Scheduled |
| Scheduled | taken off the record, or the record cancelled | Open |
| Scheduled | the record completed | Resolved `repaired` (*the unit released*) |
| Resolved `repaired` | the record reopened | Scheduled |
| Open | `POST /v1/maintenance/defects/{id}/close` `{note}` (`maintenance:write`) | Resolved `no_repair_needed` (*the unit released*) |
| Scheduled | `…/close` | refused, 409 `defect-state` |
| Resolved | `…/close` | Resolved, unchanged |
| Resolved | named in a record's `defectIds` | refused, 422 `link-unavailable` |
| any | `POST /v1/me/defects/{id}/acknowledge` by someone driving the unit now | unchanged; an acknowledgement row (once per principal) |

Invariants:

- **DF1.** A defect's unit never changes, and a record names only defects on its own unit (422 `link-unavailable`).
- **DF2.** An unsafe defect sets its unit's out-of-service flag (reason "Defect: <description>") and stores the moment in `out_of_service_set_at`. Resolving it clears the flag only while the unit's `out_of_service_at` is still that moment (as M2): an office change in between wins. While the unit has another unresolved unsafe defect, that one (the oldest) takes the hold over, with the same moment and its own reason, and the unit stays out (`releaseOutOfService`; a maintenance record releasing its unit does the same).
- **DF3.** `no_repair_needed` needs a note (CHECK `maintenance_defect_no_repair_reason`) and records who decided (`resolved_by`), as 49 CFR 396.11(a)(3) asks.
- **DF4.** `reported_by_driver_ids` are the drivers in the truck when reported (the device's roster, or the reporting driver). An acknowledgement (`maintenance_defect_ack`, unique per defect and principal) records the driver profile of who confirmed it (396.13(b)).
- **DF5.** Defects are never deleted; a deleted maintenance record leaves its defects open (`maintenance_id` set null).
- **DF6.** Events `maintenance_defect.reported`, `.acknowledged`, `.scheduled`, `.unscheduled`, `.resolved`, `.reopened`, `.marked_unsafe` are shown to `maintenance:read`. `maintenance.defect_reported` (section 17) is raised by every defect reported alone (one on an inspection report is told of with the report, section 56), dedupe key `maintenance.defect_reported:<id>`.
- **DF7.** Who reads a defect: `maintenance:read`, every defect; `maintenance:read:self`, those on equipment it drives now (`GET /v1/me/defects/{id}`, `GET /v1/me/equipment`); a driver who leaves the truck stops seeing them. A photo is a document linked with kind `defect`, which the reporter may read (`linksAreOwn`). A driver also reads the photos of defects on the truck they are in and its trailers (`ownDocuments`).

## 41. Settlement statement

Since migration 0056 (decisions ST5 to ST16; operations: docs/operations/settlements.md). One `settlement` per driver and pay period: a statement of the driver's pay, counting their own work and that of the drivers whose `settles_through_driver_id` names them. Every write goes through `src/settlements/store.ts` and writes one event. Explicit: `settlement.status`, a generated column (`paid` when `paid_at` is set, else `approved` when `approved_at` is set, else `draft`). A draft's lines are worked out when read (`workOut`, `src/settlements/compute.ts`); approval stores them as `settlement_line` rows and the totals on the statement.

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/settlements` or `POST /v1/settlements/run` (`driver-settlements:write`) | Draft |
| (none) | the same for a driver who settles through another | refused, 409 `settles-through` |
| (none) | the same while the driver has a draft, or ending on or before their last approved statement | refused, 409 `settlement-draft-exists` or `settlement-period` |
| Draft | `PATCH` (dates, notes), `POST …/holds` | Draft |
| Draft | `DELETE /v1/settlements/{id}` | gone; what it counted waits for the next statement |
| Draft | `POST …/approve` | Approved: number given (kept for good), lines and totals stored, escrow entries posted, `settlement.approved` to the driver |
| Draft | `POST …/approve` with a trip whose pay can't be worked out, or a withdrawal past the escrow balance | refused, 409 `pay-incomplete` or `escrow-balance` |
| Draft | `POST …/approve` with an `earnings`, `deductions`, `netPay` or `carriedOut` the draft no longer comes to, or a withdrawal below the escrow minimum | refused, 409 `settlement-changed` or `escrow-minimum` |
| Approved | `PATCH` naming only `internalNotes` | Approved |
| Approved | `POST …/reopen` | Draft, same number; stored lines, holds kept, escrow entries removed |
| Approved | `POST …/reopen` with a later approved statement of the driver, or another draft open | refused, 409 `settlement-state` or `settlement-draft-exists` |
| Approved | `POST …/payment` `{paidOn, method, reference?}` | Paid (*terminal*) |
| Paid | anything | refused, 409 `settlement-state` |

Invariants:

- **ST-I1.** At most one draft per driver (partial unique index); `settlement_number` unique per tenant, ignoring case, from `settlement_number_counter`, given at first approval and never changed or reused. CHECKs keep an approved statement whole (number, totals) and a paid one approved.
- **ST-I2.** An item counts on at most one approved statement: `settlement_line` is unique on (trip, driver), expense, adjustment and carried-from statement. A draft counts every item dated on or before its period's end that no approved statement counts and the office has not held (`settlement_hold`, by `itemKey`).
- **ST-I3.** The lock: a trip, expense or adjustment on an approved statement's line refuses changes with 409 `settled` (`assertNotSettled`, `src/settlements/lock.ts`): trip reopen, reinstate, cancellation changes and pay corrections (one driver's by that driver's line, TR17); expense changes other than notes and receipts, resubmission, review and void; adjustment change and void. Approval and reopen take `FLEET_WRITE_LOCK` first, then the statement row; trip writes take the fleet lock first, expense and adjustment writes lock their row and approval locks those rows, so the check and approval never interleave.
- **ST-I4.** Required deductions are always taken; `netPay` is never negative and the shortfall is `carried_out`, which the driver's next statement takes as a `carried_balance` line. Optional deductions (`loan`, `escrow_deposit`) are taken only as far as pay allows; one taken in part records `due` on its line.
- **ST-I5.** Escrow entries are signed (`deposit` positive, `withdrawal` negative) and those of a statement are deleted with its reopening (`settlement_id`, on delete cascade). An account closes only at a zero balance.
- **ST-I8.** Escrow `target_amount` and `minimum_amount`: a draft takes `escrow_deposit` deductions only up to target less the balance before this statement, less its other deposits not held (`escrowRoom`, `workOut`), and none at all once the account's driver's `terminated_on` is by the period's end. Approval refuses a withdrawal leaving less than the minimum (409 `escrow-minimum`) except for such a driver. Minimum is never set above target (400). Approval locks the payees' escrow accounts, and any its lines name, before it works the statement out for the last time.
- **ST-I6.** A hired driver settles through one driver who settles through nobody; that link changes only while neither has a draft open.
- **ST-I7.** Reads: `driver-settlements:read` reaches every statement; `driver-settlements:read:self` the caller's own approved and paid ones, without `internalNotes` and held items. Events (`settlement.*`, `pay_adjustment.*`, `pay_deduction.*`, `escrow_account.*`, `pay_schedule.updated`) are shown to `driver-settlements:read`. The `compliance.scan` job raises `settlement.pay_due`, `escrow.interest_due` and `escrow.return_due` (section 17) once a day per tenant (tenant setting `settlements_scan`), each once by its dedupe key.

## 42. Payment, adjustment and collections

Since migration 0059 (decisions RC4 to RC13; operations: docs/operations/receivables.md). Money in is a log of facts that are never edited or deleted: `payment` (one check, ACH or wire from a customer), `payment_application` (part of a payment put against one invoice), `invoice_adjustment` (a short pay, discount, write-off or bad debt with a reason code, optionally recorded with a payment), `payment_refund` (credit paid back), `invoice_collection_note` (a collections log) and `customer_statement` (a statement PDF as made, with who it was emailed to). A mistake is reversed (`reversed_at`, `reversed_by`, `reverse_reason`) or, for a payment, voided; the row stays. Every write goes through `src/receivables/store.ts`, which locks the loads of every invoice it touches in id order, then those invoices in id order, then the payment (the invoice writes' order, section 28), and rewrites each touched invoice's `balance` from its live applications and adjustments.

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/payments` `{customerId, method, receivedOn, amount, applications?, adjustments?}` (`revenue-settlements:write`) | Payment; its applications and adjustments live; the rest on account |
| Payment | `POST …/applications` | more applied (from what is on account) |
| Application | `POST …/applications/{id}/reverse` `{reason}` | reversed; its amount back on account |
| Payment | `POST …/refunds` `{amount, refundedOn}` | a refund from what is on account |
| Refund | `POST …/refunds/{id}/reverse` | reversed |
| Payment | `POST …/void` `{reason}` | Void (*terminal*): its applications and the adjustments recorded with it reversed |
| Payment with a live refund | `POST …/void` | refused, 409 `payment-refunded` |
| Void payment | `POST …/applications`, `…/refunds` | refused, 409 `payment-void` |
| (none) | `POST /v1/invoices/{id}/adjustments` | Adjustment live |
| Adjustment | `POST …/adjustments/{id}/reverse` `{reason}` | reversed |

Invariants:

- **R1.** An invoice's `balance` is its total less its live applications and live adjustments, never below zero: a write that would take off more than an invoice owes is refused (409 `invoice-overpaid`), checked under the invoice's lock. A void invoice takes nothing (409 `invoice-void`).
- **R2.** A payment's `unapplied` (its amount less live applications and live refunds) is never below zero (409 `payment-overapplied`), checked under the payment's lock; a void payment's is zero. A payment pays only invoices of its own customer (409 `payment-customer-mismatch`).
- **R3.** Amounts are positive to the cent (CHECKs); an adjustment for reason `other` carries a note (CHECK `invoice_adjustment_other_noted`).
- **R4.** The one-invoice shortcut (`PUT /v1/invoices/{id}/payment`, `loads:invoice`) makes a payment with `shortcut` set, which carries no adjustments (400); once such a payment applies nothing (its applications taken off by `DELETE …/payment` or by a date correction) it is voided. The shortcut never reverses a recorded payment's application. Migration 0059 turned each invoice recorded as paid into one such payment applied in full, dated and attributed as recorded.
- **R5.** As of a day (aging, statements, the account), what counts is what had happened by the end of that day in the fleet's time zone: invoices dated by then and not voided by then; applications, adjustments, refunds and payments dated by then and not reversed or voided by then. Money days are never before the invoice's date, nor an application's or refund's before its payment's (400): left out, an application or adjustment is dated the later of the payment's date (today when credit is applied later) and the invoice's. So a past day's answer changes only when money is entered later with an earlier date, or an invoice's date is corrected.
- **R6.** Reads need `revenue-settlements:read` (reach all), which shows invoice amounts and balances in these reads (aging, matching, statements, an invoice's payments) without `rates:read`; the invoice itself still masks them by `rates:read`. Events `payment.created`, `payment.applied`, `payment.unapplied`, `payment.refunded`, `payment.voided` (customer, amounts, `unapplied`, `invoiceIds`), `invoice_collection_note.created` and `customer_statement.created` are shown to `revenue-settlements:read`; each invoice whose balance changed writes `invoice.updated` (section 28, I8) and its loads `load.updated` when its status changed.
- **R7.** The `compliance.scan` job raises `receivables.follow_up` (section 17) once a day per tenant (tenant setting `receivables_scan`) for each invoice still owed whose latest collection note has a follow-up day on or before today (`follow_up`) or a promised day before today (`promise_broken`), once per note and reason.

## 43. Factoring: factor, schedule and factor ledger

Since migration 0060 (decisions FC1 to FC9; operations: docs/operations/factoring.md). A `factor` is a factoring company with expected terms (advance, fee and reserve percent, recourse days) and a remit-to; at most one is the default (unique index), an archived one takes no new assignment or schedule. `customer_factoring` says whether a customer's invoices are `factored` (with a factor, or the default), `no_buy` or `direct` (no row: direct). `factor_notice` keeps one notice of assignment per customer and factor (sent, acknowledged, released, and their documents). An invoice is assigned by `invoice.factor_id`, set at issue from its customer's factoring and changed only by `PUT /v1/invoices/{id}/factoring`, a rejection from a schedule, or a chargeback or repurchase entry. A `factoring_schedule` offers invoices to one factor (`factoring_schedule_invoice`, the balance offered); its status is generated from timestamps. Every money movement with a factor is a `factor_entry`, never edited or deleted. Writes go through `src/factoring/store.ts` (and the module jobs in `src/factoring/backend.ts`), which lock invoices' loads, then the invoices (both in id order), then the schedule, then the factor.

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/factoring/schedules` `{factorId, invoiceIds?}` | Draft (number = the factor's last + 1) |
| Draft | `POST …/invoices`, `DELETE …/invoices/{invoiceId}` | Draft |
| Draft | `POST …/submit` `{method: email\|portal}` | Submitted (`submitted_at`, PDF kept; each invoice gets a sending with method `factoring`) |
| Draft | `POST …/submit` `{method: module}` | Submitting (`submit_queued_at`; job `factoring.submit`) |
| Submitting | the factor's module accepts it (job) | Submitted (method `module`, the factor's reference) |
| Submitting | the job gives up | Draft (`submit_error`; the sendings failed; `factoring.submit_failed`) |
| Submitted | `POST …/invoices/{invoiceId}/reject` `{reason}` | Submitted, without it (the invoice unassigned) |
| Submitted | `POST …/fund` `{fundedOn, deposit, lines?, otherFees?}` | Funded (*terminal*): advance, fee and reserve entries per invoice |
| Not draft | add, remove, submit | refused, 409 `schedule-state` |

Invariants:

- **F1.** An invoice is on at most one live (not rejected) schedule entry, for ever (partial unique index): a funded invoice charged back is collected directly, not factored again. Only an invoice assigned to the schedule's factor, not void and still owing goes on (409 `invoice-not-factored`, `invoice-void`, `invoice-paid`, `invoice-on-schedule`), and its assignment can't change while it is on one (409 `invoice-on-schedule`), except back to the factor that bought it after a chargeback entered by mistake. Submission checks each again (void, still the factor's, still owing) and offers it at what it owes then. An invoice on a schedule can't be voided (409 `invoice-on-schedule`) unless the schedule was funded and the invoice charged back or repurchased since.
- **F2.** An assigned invoice's PDF prints the factor's remit-to and a notice of assignment; any change of assignment renders it again (section 28). `POST /v1/invoices/{id}/send` without a method refuses an assigned invoice (409 `delivery-by-schedule`), and auto-send skips it.
- **F3.** Funding writes entries only when advances less fees less other fees equal the deposit to the cent (409 `funding-mismatch`, with the lines worked out). Terms come from the factor unless given per invoice. The advance is kept before the fee. Terms whose advance, fee and reserve come to exactly 100 quote it after the fee, and the whole fee is added back; over 100, before. Under 100, and for an advance given per invoice, the deposit tells which (after the fee only if the three fit in the invoice). A cent of rounding goes to the reserve or, with none, to the fee.
- **F4.** A ledger entry is positive to the cent; a reversal names the entry it reverses (`reverses_id`, once: unique index) and counts the other way; a reversal is not reversed (409 `entry-reversal`). A chargeback or repurchase of an invoice still assigned to that factor ends the assignment. An entry naming an invoice needs it to have been that factor's (409 `invoice-not-factored`); a chargeback or repurchase needs it bought by that factor on a funded schedule (409 `invoice-not-funded`; one merely offered is rejected from its schedule instead).
- **F5.** A factor can't be archived while a schedule not yet funded still offers it invoices, or while a customer is factored with it by name or, for the default factor, without naming one (409 `factor-in-use`).
- **F6.** The `compliance.scan` job raises `factoring.recourse_due` (section 17) once a day per tenant (tenant setting `factoring_scan`) for each funded invoice of a recourse factor that is still assigned to it and owed, `soon` from 15 days before its funding day plus recourse days and `past` from that day, once per invoice, recourse day and stage. The same scan queues `factoring.report` for each factor that names a module.
- **F7.** A factor's `module` names a loaded module with a factoring backend (module interface 0.3.0; 409 `module-unavailable`). Its calls run only in the `factoring.submit` and `factoring.report` jobs (delivery lane), outside any transaction; the submit result is written only while the schedule is still submitting, and a reported entry is recorded once per factor and reference (`external_ref`, unique), with no `created_by`; a factor's report is asked from 30 days before its last whole pull (tenant setting `factoring_report:<factorId>`). A reported chargeback or repurchase ends the assignment only of an invoice that factor bought. A reported entry is one of the manual kinds; funding is never reported. A submission carries a `submissionId`, the same on every try, on which the module's submit must be idempotent.
- **F8.** Reads need `revenue-settlements:read`; writes `revenue-settlements:write`. Events `factor.created`, `factor.updated`, `customer_factoring.updated`, `factoring_schedule.created`, `factoring_schedule.updated` and `factor_entry.created` are shown to `revenue-settlements:read`; an assignment change writes `invoice.updated` (`factorId`).

## 44. Compliance record (permit, filing, insurance policy)

Since migration 0061 (decisions PI1 to PI15; operations: docs/operations/compliance.md). One `compliance_record` per paper a carrier holds: `kind` permit, filing or insurance and a `type` from the catalog in `src/compliance/catalog.ts` (`other` needs a `name`). It is held by the company (no holder) or by exactly one truck, trailer, driver or, since migration 0119, carrier the company is leased to (`carrier_id`, a customer; CHECK `compliance_record_one_holder`), and a single-move permit may name a trip. Kind, type and holder never change. An insurance policy has `compliance_coverage` rows (one per coverage type: limit, aggregate, deductible); the insurance-only columns are empty on other kinds (CHECK). Every write goes through `src/compliance/store.ts`, which locks the record for update and writes one event. Nothing is deleted: a record is archived.

Status is derived when read (`statusSql`), never stored, on the fleet's today (`fleetToday`) and the longest of the tenant's `COMPLIANCE_NOTICE_DAYS`:

| Status | When |
| --- | --- |
| Archived | `archived_at` set |
| Pending | `valid_from` after today |
| Expired | `expires_on` before today, and nothing replaces it |
| Renewed | `expires_on` before today, and a live record of the same paper runs out later or never (C1) |
| Expiring | `expires_on` within the notice window, and nothing replaces it yet |
| Active | otherwise |

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/compliance/records` (`compliance:write`) | by its dates |
| any but Archived | `POST …/{id}/renew` | a new record with `renewed_from_id` = this one (the old one Renewed once it runs out) |
| Archived, or already renewed by a live record | `POST …/{id}/renew` | refused, 409 `compliance-state` |
| any | `PATCH` `archived: true` | Archived |
| Archived | `PATCH` `archived: false` | by its dates (refused, 409 `compliance-state`, when the record it renews has another live renewal since) |

Invariants:

- **C1.** Another live record is the same paper as a record when it renews it (`renewed_from_id`), or when it has the same kind and type (and name for `other`), or, for insurance, carries a coverage line of the record's type; and it is held by the same holder or by the company, for no trip or the same trip (`samePaper`). The company's doesn't stand in for a carrier's; for a truck leased to a carrier, that carrier's stands in for the company's, truck's, trailer's and driver's (section 66). At most one live record renews a given record (unique index `compliance_record_renewed_once`). A renewal copies kind, type, holder, trip, jurisdictions, enforcement and, unless given, coverages and details; `valid_from` defaults to the day after the old one's `expires_on`; a record that runs out needs the renewal's `expiresOn` (400), and `other` keeps its name. Renewing writes `compliance_record.updated` (`renewedById`) on the old record.
- **C2.** A holder that does not exist or is archived takes no new record (422 `link-unavailable`); the type says which holders it allows (400 otherwise), and only `forTrip` types name a trip (a truck's permit only that truck's trip, 422).
- **C3.** Dispatch (section 27) refuses with 409 `compliance-expired` while a record with `enforcement` `block` that bears on the trip (the company's own, the trip's truck's, trailers' or drivers', the carrier's its truck is leased to today, or one naming this trip) ran out before today and no other live record of the same paper (C1) is in force today (`lapsedRecords`). The `expired` list names it like a driver's licence.
- **C4.** Dispatch warns (`complianceWarnings`): a `warn` record that ran out with nothing in force today; any bearing record whose last good day is before the last appointment's day, with nothing in force on that day; a permit for this trip that starts after the first stop; and, when the tenant keeps any compliance record, a stop in a state whose catalog type has `requiredIn` (KY, NY, NM, OR, CT, CA) with no record of that type held by the company, the trip's truck or the carrier it is leased to in force on the day of the last stop in that state.
- **C5.** The `compliance.scan` job (section 17) raises `compliance.expiring` for each live record with `expires_on` that nothing replaces, `COMPLIANCE_NOTICE_DAYS` before it, in its holder's terminal's time zone (else the company's), entity `compliance_record`, to `compliance:read` holders and, for a driver-held `carry_in_cab` record, the driver (`selfPath` `/me/permit-book`, where the driver reads it; `path` stays the office's). Records of an archived truck, trailer or driver, a terminated driver, or a completed or cancelled trip, or held by a carrier no truck is or will be leased to, are not scanned.
- **C6.** Documents link to a record through `document_link.compliance_record_id` (link kind `complianceRecord`), set by the record's `documentIds` (documents the caller can read) or the documents API.
- **C7.** Reads need `compliance:read`, writes `compliance:write`. Events `compliance_record.created` (with `renewedFromId` for a renewal), `compliance_record.updated` (old and new values), `compliance_record.scheduled` and `.unscheduled` (a schedule entry), `.certificate_sent` (document, number of recipients, customer) and `.certificate_requested` are shown to `compliance:read`.
- **C8.** (Migration 0062, PI16.) Only a company insurance policy keeps a schedule (`schedules_units`, `schedules_drivers`; 400 otherwise, and 409 `compliance-state` adding to a policy without that flag, archived, or not insurance). A `compliance_schedule` entry names one truck, trailer or driver, is in force from `added_on` through the day before `removed_on`, and a holder has at most one entry that is not removed by a new entry's `added_on` (409). Removing on `added_on` deletes the entry; otherwise the row stays with `removed_on`. A renewal copies each entry not removed by the new term's start, from `max(added_on, start)`, keeping a later `removed_on`, and leaves off archived holders.
- **C9.** (PI17, PI18.) Dispatch warns (`insuranceWarnings`, src/compliance/insurance.ts), with cover required from the first stop's day (or today) through the last appointment's day: a truck, fleet-owned trailer or driver missing from a scheduling company policy; an owner-operator or lease-purchase driver without occupational accident or workers' comp, an owner-operator truck without non-trucking liability or bobtail; a load's `cargo_value` (or the loads' sum) over the best motor truck cargo limit, no cargo cover, or no limit recorded; a hazmat load whose driver lacks H or X, or no company hazmat registration; a customer's `customer_insurance_requirement` no policy in force meets (reefer breakdown only for reefer loads). The missing-cover warnings need a live insurance record in the tenant (the hazmat registration one any live record). A policy counts for a coverage when its type is that coverage or it has that coverage line; its limit is that line's. Warnings never show a limit or premium.
- **C10.** (PI19.) A certificate is sent only for a live insurance policy in force today, from a `certificate_of_insurance` or `insurance` document linked to it that the caller can read; its pages are pinned on the email (attachment kind `document`) and merged by the `email.send` job (a lone PDF goes unchanged). A request goes to the policy's `agent_email` (409 `no-recipients` without one). Both need email (409 `email-unavailable`).
- **C11.** (Migration 0063, PI13.) The permit book (`GET /v1/me/permit-book`, `/pdf`, `me:read`) is only a driver's or a truck device's (anyone else gets an empty book). It is worked out when read from the roster now (`ownEquipment`): a seated driver's truck, its trailers and the driver, or a device's truck and crew, plus the company, the carrier the truck is leased to and permits naming the truck's open trips. Of a permit or filing both the carrier and the company hold, only the carrier's is listed. It lists live `carry_in_cab` records not run out (one per paper and number, the one in force today that runs out last, else the one starting soonest), their documents (permit and filing scans; for insurance only `certificate_of_insurance`; a device never prints a driver's licence or medical card), and `missing` (IRP cab card for the truck, IFTA licence and auto liability for the company, once the tenant keeps any record). No premium or limit is shown. The PDF prints up to 20 MB of PDF, PNG and JPEG pages and names on the cover any it could not print; each page printed writes `document_access` with `via` `permit_book`.

## 45. IFTA: profile, GPS days, trip sheets and returns

Since migration 0064 (decisions IF1 to IF7 and IF14; operations: docs/operations/ifta.md). A tenant reports IFTA while it has its one `ifta_profile` row (base jurisdiction, a US state in IFTA; optionally the `ifta_license` compliance record). Every write goes through `src/ifta/store.ts`.

GPS days are derived, not edited. The `ifta.distance` job (queued hourly for each tenant with a profile by the compliance scan, section 17, and by `POST /v1/ifta/distance/recompute` for a range) rewrites whole truck days:

| From | Event | To |
| --- | --- | --- |
| (none) | positions arrive for a truck (`received_at` past the job's cursor, less 15 minutes) | the days they were taken on (no earlier than 400 days ago), through the day of the truck's next fix after them, rewritten |
| any | recompute of a range (at most 400 days; at most 10 waiting per tenant) | every truck with positions or GPS days in the range rewritten for every day of it |

The hourly run plans: it saves the cursor and queues the planned work in one transaction. Work runs in slices (at most 6 transactions of 31 truck-days) and queues what is left.

A trip sheet:

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/ifta/trip-sheets` (`ifta:write`) | Live (or Archived with `archived: true`) |
| Live | `PATCH` | Live, its days and lines changed |
| Live | `PATCH` `archived: true` | Archived |
| Archived | `PATCH` `archived: false` | Live, unless another live sheet of the truck shares a day (409 `ifta-state`) |

A quarter's return (status derived, never stored):

| From | Event | To |
| --- | --- | --- |
| draft | `POST /v1/ifta/returns/{quarter}/filings` (`ifta:write`) | filed (version 1) |
| filed | miles, fuel or a rate change so a line moves | changed_since_filed |
| changed_since_filed | the change is undone | filed |
| filed or changed_since_filed | `POST .../filings` again | filed (the next version, an amendment) |
| filed or changed_since_filed | `PATCH .../filings/{version}` (`ifta:write`) | unchanged; that version's confirmation, amount paid or notes corrected |

Invariants:

- **IF-1.** Which jurisdiction a point is in comes from `jurisdictionAt` (bundled boundaries: the Census Bureau's state lines, asked first, and Natural Earth's for Canada and Mexico); a point outside every state takes the province or Mexican state within 10 km, and a point in none the jurisdiction before it. After the bundled lines change, the next hourly run of `ifta.distance` starts a redo (src/ifta/redo.ts) of the current quarter and the four before it that have no filing: last quarter first, truck by truck, its place kept in the tenant setting `ifta.distance.redo` in the transaction of the days it covers, and the version written to `ifta.distance.boundaries` only at the end, so a lost job is taken up again within the hour. Each step takes `IFTA_DISTANCE_LOCK` and goes on only if that place is where it left it, so two instances never undo each other's; a truck that fails five times is skipped, with a log line. A quarter filed meanwhile is skipped (looked up under `IFTA_DISTANCE_LOCK`). A filed quarter's days change only through a recompute or a late position.
- **IF-2.** A GPS day is the local date (the fleet's time zone, `fleetZone`) of the later fix of each stretch. Fixes less than 0.1 mile from the last counted one are ignored. A fix implying more than 90 mph from the fix before it (gap or not) is held: dropped if the next fix disagrees with it, otherwise the track restarts there and the day's `jumps` counts it, with no miles for the jump. A stretch is the odometer difference when both fixes carry a plausible one (`odometer_miles`), else the great-circle distance; a stretch more than 10 minutes long that moved at least 0.5 mile is a gap, counted and marked `estimated` (its split between jurisdictions is a guess even when the odometer gave the total). A stretch is split between jurisdictions by points every quarter mile, and each change is an `ifta_crossing`.
- **IF-3.** `rewriteDays` deletes and rewrites a truck's `ifta_gps_day`, `ifta_gps_miles` and `ifta_crossing` rows for whole days, under the tenant's `IFTA_DISTANCE_LOCK`; it is repeatable and nothing else writes them. It never replaces a stored day with one worked out from fewer fixes (its positions were pruned; the stored day is the record).
- **IF-4.** A live trip sheet lies in one quarter, names each jurisdiction once (a known code), has exempt miles no more than a line's miles and a reason for any, and shares no day with another live sheet of its truck (checked under the truck's row lock). Miles from..to (`distanceFor`) are the GPS days a live sheet does not cover plus the live sheets whose `end_on` is in the range; taxable miles are miles less exempt miles. Only IFTA members (48 states and 10 provinces) are `member`.
- **IF-5.** `positions.prune` (section 30) keeps the positions of a truck with `ifta_coverage` `own` in a tenant with a profile for 52 months (`IFTA_KEEP_MONTHS`) whatever `POSITION_RETENTION_DAYS` says, and further back to the start of any quarter whose filing's `keep_until` (4 years after the later of the due date and the filing date) has not passed (`iftaKeepFromFilings`).
- **IF-6.** Reads need `ifta:read`, writes `ifta:write`; crossing times and coordinates, and a day's first and last fix times, need `positions:read` too. Events `ifta_profile.created|updated`, `ifta_trip_sheet.created|updated` (old and new values), `ifta_return.filed` and `ifta_return.updated` (old and new values) are shown to `ifta:read`. A carrier check's charges need `expenses:read`.
- **IF-7.** The return is never stored as a draft: `draftReturn` (src/ifta/returns.ts) works it out on every read from the `own` trucks' miles (`distanceFor`), fuel expenses (category `fuel`, diesel, gasoline or no type (counted as diesel), submitted or approved, `incurred_on` in the quarter, litres to US gallons; fuel of a truck's other type is left out) and the instance's `ifta_rate` rows. MPG per fuel type is whole miles over whole gallons to 2 places; per member jurisdiction taxable gallons = taxable miles / MPG, net = taxable - tax-paid, tax = net x rate, surcharge = taxable gallons x surcharge (never credited). Estimated miles and jumps are warned of only for GPS days no live trip sheet covers (`notOnSheet`).
- **IF-8.** A filing (`ifta_return`) freezes the draft as it stood (`figures`) and is never deleted; only its `confirmation`, `amount_paid` and `notes` change afterwards (`updateFiling`); `figures.trucks` holds each truck's id and unit number, and an older filing's bare ids are given today's unit numbers (the id, for a truck since deleted) when read (`readFilings`), never rewritten (docs/design/ifta-unit-numbers.md); the next filing of a quarter is the next `version` (an amendment), taken under the tenant's `IFTA_RETURN_LOCK` and, shared, `IFTA_DISTANCE_LOCK` (no rewrite of GPS days while it reads). `filedOn` is after the quarter and not in the future; the quarter is within the 52-month record period; a filing is refused while a line lacks a rate, while the quarter's days are waiting to be worked out again (`recomputing`, also on the return: a recompute or hourly slice that touches it and is queued, running, or failed within a day of being queued and so retried hourly, or a redo that has not reached it), or when it repeats the latest version (same `filedOn` and figures, warnings aside). A quarter's status is derived: `draft` (no filing), `filed`, or `changed_since_filed` (the draft differs from the latest filing, line by line).
- **IF-9.** `ifta_rate` is an instance table (no tenant), written only by `olliefms ifta rates import`.
- **IF-10.** Exports (`src/ifta/output.ts`) print a filed version as filed, else the draft, read in one snapshot: CSV, PDF and the audit package (ZIP: the return, GPS days, crossings, trip sheets, and fuel purchases only with `expenses:read`; crossing times and places only with `positions:read`). In a filed version's package only `return.csv` is frozen; the supporting files are current records, and the README says so. A truck's raw GPS CSV needs `positions:read`, covers the fleet's local days of the quarter and is streamed page by page, each page its own query in the caller's tenant. The `compliance.scan` job raises `ifta.due` (section 17) at most once a local day per tenant (tenant setting `ifta.due.scan`) and once per quarter and stage (tenant setting `ifta.due.sent`, dedupe key `ifta.due:<quarter>:<soon|overdue>`), only while the tenant has a profile and an `own` truck and the quarter has no filing; the due date moves past a weekend.

## 46. Hours of service: hours entered and plans

Since migration 0066 (decisions HS1 to HS13, SP1 to SP12; operations: docs/operations/hours-of-service.md). `driver_hours` is a log: `POST /v1/hos/hours` adds a row, nothing changes or deletes one. The row that counts for a driver is the one with the latest `as_of`, then the last entered. What it gives now is derived when read (`project`, src/hos/rules.ts):

| Counting row | Since | Now |
| --- | --- | --- |
| none | | unusable, `none` |
| `driving` or `on_duty` | up to 14 hours | its hours, less the time since, all counted as driving |
| `driving` or `on_duty` | longer | unusable, `too_old` |
| `off_duty` or `sleeper` | up to 7 days, no trip stop time after it | its hours after resting ever since (`resting_since`, else `as_of`) |
| `off_duty` or `sleeper` | a trip stop was left after it, up to 14 hours ago | rest until then, driving since |
| `off_duty` or `sleeper` | a trip stop was arrived at first after it | unusable, `moved_since` |
| `off_duty` or `sleeper` | longer than either | unusable, `too_old` |

With positions of the driver's truck after `as_of` (`projectSeen`, src/hos/parked.ts), the time since is read from them instead (H12 to H14).

Invariants:

- **H12.** Positions carry the counting row on, from its `as_of`, for up to 7 days, when `HOS_FROM_POSITIONS` is on and the driver was alone: no other seat in the truck, no co-driver, no trip of the truck with another crew, and seat and trip naming one truck (`tracksOf`, src/hos/track.ts). Nothing is stored. A row at rest stands until the truck goes more than a mile, and then ends when it left the place (`leftAt`), or at `as_of` when the truck was out of sight in between, unless a stop time contradicts it more than 30 minutes sooner; without positions the table above holds.
- **H13.** Staying within 0.25 mile without a pair of positions at 5 mph or more is parked; two positions over 35 minutes apart are silence, which is parked too when both are in that place, the odometer (of the nearest positions in that place that tell it) did not turn over 0.5 mile, no rough position left out in between was over 3 miles off, the row is not `driving` with the silence begun before it, and no stop of the driver's trips over 3 miles away was arrived at (or, with no arrival, left) in between (`wentOut`). Any other silence, and that since the last position, is being out of sight. Parked under 30 minutes, moving and out of sight count as driving; parked 30 minutes or more as on duty, which gives the break; 10 hours or more as rest, at a pickup or delivery too (`atStop` only says so). 10 hours or more out of sight make the hours unusable (`too_old`) until a later rest.
- **H14.** A plan with a driver whose hours hold an estimated rest warns `rest_estimated`, which does not change the verdict (H5). `estimate.parked` gives the hours to enter either way (`asEntry`) for the latest stay of 10 hours or more, else of 30 minutes or more; `checkHours` accepts them as they are. "On duty" counts every estimated rest as worked, "off duty" those before the stay as rest; neither carries credit for a split (H11 keeps it, but not with "off duty" for a stay of 2 hours or more that is over, which is entered as on duty).
- **H15.** A counting row at rest whose `resting_since` is, within a minute, the start of a rest an earlier row of the driver told of (its `resting_since`, else its `as_of`) goes on with that rest (`repeatedRest`, src/hos/repeated.ts). When its drive, window or cycle time differs by over 2 minutes from what that rest would have left by `as_of` (all of it, past 7 days), and between the first such row and `as_of` the truck left (`leftAt`, with `HOS_FROM_POSITIONS` on), a trip stop was made (H1) or a row was on duty, it is read with the rest beginning at `as_of`, and `restBroken` is true. The row is stored as sent.
- **H1.** An arrival counts against a rest only when more than 30 minutes after `as_of` (the driver parked, then said so); a departure at once. On a trip with two drivers, a stop time says nothing about one at rest when the other was on duty then: their last row as of that time (or up to 30 minutes after it) is on duty and less than 14 hours older. `recap_minutes` add up to at most the cycle used so far; `resting_since` is at most 60 days before `as_of`. `as_of` is within the last 30 days and at most 15 minutes ahead; `cycle_minutes` is at most the tenant's cycle; `resting_since` needs a resting status and is not after `as_of`. An archived driver takes no entry (409 `driver-unavailable`).
- **H11.** A new row whose entry leaves out `recapMinutes` or `split` keeps those of the driver's latest row with `as_of` up to its own (`carried`, src/hos/carry.ts), stored on it; `[]` and null keep nothing. Entries may be typed up to 15 minutes late. The recap is kept less the home terminal's midnights since, only if the rows say the driver was on duty (or began the rest) less than 34 hours before, the cycle left is no more than those midnights gave, what is kept is at most the cycle used, the row before is not within 15 minutes after a midnight, and, with no home terminal, the fleet's zone, New York and Los Angeles agree on the midnights. The split is kept only within 48 hours of its end, before the rest under way, while the time since the driver last worked, less the driving time used, is under 1 hour 45 minutes, and neither `drive_minutes` nor (beyond the time gone by) `window_minutes` has grown. Entries for one driver are made one at a time (an advisory lock).
- **H2.** `hos:write` enters for any driver; `hos:write:self` for the caller's own driver profile or, for a truck device, a driver seated in its truck now. `source` says which (`driver`, `device`, `office`). Reads follow the same reach; the event `driver_hours.created` too, by its `owners`.
- **H3.** The rules (49 CFR 395.3): 11 hours driving in a 14-hour window after 10 hours off; 30 minutes not driving after 8 hours driving; 60 hours in 7 days or 70 in 8, days starting at midnight in the driver's home terminal's zone; 34 hours off restarts the cycle. On-duty time that is not driving may pass the 14 hours; driving never does. Hours come back at midnight only as entered (`recap_minutes`) or as worked in the plan.
- **H9.** A split sleeper berth (49 CFR 395.1(g)(1)(ii) and (iii); `Clocks` in src/hos/rules.ts, tested against FMCSA's logbook examples and a checker that knows only the regulation). Two rests of at least 2 hours, one with 7 in a row in the berth, 10 or more together: the 11 and 14 hours count from the end of the first, the 14 without the second. A rest of 2 hours or more is left out of the 14 before its pair is taken (at most one, and only while no paired one is); once driving goes past the plain 14 hours on it, the next pair must include it (`owes`), and a plan that ends first, or takes a full rest that is not its pair, warns `split_unfinished` (a suggestion carries `owes`). A part entered with `countedInWindow` gives nothing back when `window_minutes` is 0, and a part whose window already leaves it out is owed once driven on. A full rest may be the first of a pair. Resting 10 hours resets as ever, and the 60 and 70 hours are untouched. Rests short of 10 hours give nothing back unless the clocks count a split (`split`): for hours entered with one (`split_*` columns, checked by `checkSplit`), or a plan with `split` set.
- **H10.** A plan splits rests when asked (`splitSleeper`) or when a driver's counting row carries a split no full rest has ended since, never in a truck whose `sleeper_berth` is false (`no_sleeper_berth`). It takes every rest in the berth, tries each point in turn (`plan`, src/hos/plan.ts) and is never later than full rests. Otherwise the plan and its verdict are of full rests, and a late one, with usable hours for every driver, carries `splitSuggestion` when a split makes every appointment (`HOS_SPLIT_SLEEPER`, not `off`); H6's warning then says so.
- **H4.** A plan is worked out from the trip, the truck's last position and the counting rows on every read and never stored. It starts after the open trips before it (`previous_trip_id`, up to 5, back to one under way) and the trip the first of their drivers is on, each planned with its own drivers, whose clocks carry over. A trip that is delivered, completed or cancelled is not planned (409 `trip-state`); one without miles for a leg, without a stop left, longer than 30 days, or given `startAt` while under way or after another trip is refused (409 `hours-plan`).
- **H5.** The verdict is `late` when an appointment is missed by more than the stop's grace (TR14), else `unknown` when a driver was assumed rested for want of usable hours, miles are unknown, progress is guessed without a position, the truck moved more than 5 miles after a rest was entered (`truck_moved`), a driver or the truck is on a trip the plan does not wait for (`busy_elsewhere`), an earlier trip could not be planned, a stop of it or of an earlier trip has no appointment booked, or nothing is due, else `on_time` (`UNSURE`, src/hos/trip.ts).
- **H8.** A facility's hours (F7) hold a truck until it opens, as a `wait`. `closed_on_arrival`, `outside_hours`, `closes_before_done` and `rebook` are warnings that never change the verdict. A plan that would wait past its 30 days is refused (409 `hours-plan`).
- **H6.** Dispatch (section 27) adds one warning, for a caller with `hos:read`, when every driver's hours are usable and the plan is late; it never refuses for hours, and reads nothing more under the fleet lock without usable hours.
- **H7.** Whoever may read a trip, its stops and own hours sees its plan whole, a co-driver's hours included. A trip finished first that the caller can't read shows only when it ends (`presentEarlierTrip`), and warnings about one the caller could not plan lose their detail.

## 47. Scale ticket

Since migration 0067 (decisions SC1 to SC14; operations: docs/operations/scale-tickets.md). A `scale_ticket` holds what a scale printed, its `scale_ticket_axle_group` rows front to back and its `scale_ticket_trailer` rows. Written through `src/scaleTickets/store.ts`; each write locks the row and queues one event. Explicit: `voided_at` (with `voided_by` and `void_reason`, CHECK `scale_ticket_void_whole`).

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/scale-tickets` | Live |
| Live | `PATCH /v1/scale-tickets/{id}` | Live, only the named fields changed |
| Live | `POST /v1/scale-tickets/{id}/void` | Voided (*terminal*) |
| Live, weighed again by a live ticket | `void` | refused, 409 `scale-ticket-state` |
| Voided | `PATCH` | refused, 409 `scale-ticket-state` |
| Voided | `void` | Voided, unchanged |

Invariants:

- **SCT1.** The verdict, checks and advice are derived when read (`checkWeights`, src/scaleTickets/weights.ts) and never stored; so are the cargo's weight, the declared weight and the permits in force. `within` with something in `notChecked` means only that what was checked is within.
- **SCT2.** The axle groups, when given, are all of the truck's, in order steer, drive, trailer: one steer, a drive, and a trailer when the ticket names trailers. They add up to `gross_lbs` within 2%, and the heavier of the two is checked. `axles_from` says whether a count was given, comes from the truck or is assumed; counts not given follow a corrected truck.
- **SCT3.** A live ticket is weighed again by at most one live ticket (`scale_ticket_reweigh_once`), of the same truck and later, kept so by changes to either.
- **SCT4.** A live ticket's number is unique for its scale company and scale number, whatever the letter case, when it has either (`scale_ticket_number_live`).
- **SCT5.** A driver's own tickets are those naming them as driver or in `on_behalf_of`, and those of trips they drive or co-drive; a truck device's are its truck's (`ownTickets`, and the same rule in `canReadTicket`). A `:self` caller enters tickets only for its own trips and trucks and changes, or adds papers to, only those it entered, for 24 hours. When a device's entry changes truck or time, `on_behalf_of` and the driver taken from it follow.
- **SCT6.** A fee is recorded as a `scale` expense in the ticket's transaction, by the expense ledger's own rules (section 33). Voiding a ticket leaves its expense.
- **SCT7.** Nothing here refuses or holds a trip.

## 48. The books: posting, closing and reopening

Since migration 0068 (decisions AC1 to AC16; operations: docs/operations/accounting.md). One `accounting_book` row per tenant once the books are open. The code is `src/accounting/`.

A money record (invoice, payment with its applications and refunds, invoice adjustment, expense, settlement, advance, escrow entry, factor entry, vendor bill, bill payment):

| State of its posting | Event | Then |
| --- | --- | --- |
| Not marked | the record changes, in any store or by hand | Waiting (`ledger_dirty` row, by trigger, in the same transaction) |
| Waiting | `accounting.tick`, a report, a close or an export posts it | Posted, or nothing to post |
| Waiting | it can't be posted | Failed (`failed_at`, `error`), the rest go on |
| Failed | an hour later, the record changes, or a posting rule changes | Waiting |

An entry (`ledger_entry`):

| From | Event | To |
| --- | --- | --- |
| (none) | the record asks for a movement not posted | Posted, standing |
| (none) | `POST /v1/accounting/entries` | Manual, standing |
| Posted, standing | the record asks for another amount, day, account, or no longer for it | Reversed by a new entry, and a new one posted if wanted |
| Manual, standing | `POST /v1/accounting/entries/{id}/reverse` | Reversed (*terminal*) |
| Posted late, or a late reversal | the month it belongs to is reopened | Reversed where it stands, and posted on its own day |

The books:

| From | Event | To |
| --- | --- | --- |
| Not open | `POST /v1/accounting/books` | Open; every record is waiting |
| Open | `POST /v1/accounting/close` | Closed through a month's end (`closed_through`) |
| Closed through a month's end | `POST /v1/accounting/reopen` | Closed through the close before it, or open |

Invariants:

- **ACC1.** Entries and lines are never updated or deleted, and a line is added only with its entry (triggers). Debits equal credits on the accrual lines and on the cash lines of each entry, checked at commit. A line counts on `both`, `accrual` or `cash`.
- **ACC2.** What is posted for a record equals `movementsOf` that record once nothing is waiting. Posting again changes nothing. The comparison is by movement key: amounts, records named and basis (`signature`), day, and the account the rules give for the day. On a closed day, the account it had stands. At most one entry stands for a movement: a reopening can give one back whose record has moved since, and it is reversed then.
- **ACC3.** Nothing is dated on or before `closed_through`. A change belonging there is dated the day after it, with `belongs_on` the day it is about (`entry_on >= belongs_on`).
- **ACC4.** A control account is posted to only by the poster, and can't be archived, retyped or written to by hand. `checks` works out the same balance from the records alone.
- **ACC5.** Every ledger write holds the tenant's ledger lock (`lockLedger`), so numbers run in order and a close never races a posting. The marking trigger holds `ACCOUNTING_OPEN_LOCK` shared and opening the books takes it whole, so a record written meanwhile is either listed by the opening or marked. A close takes it whole too when a record changed while it worked out its accruals.
- **ACC6.** What happened before `starts_on` keeps only balance-sheet movements, against `opening_equity`, on the day before. `starts_on` moves only while no month is closed.
- **ACC7.** A close ends on a month's last day, before today, and refuses while a record is failed. It posts its accruals on that day and their reversal the day after, on the accrual basis, under its own row as the source. Only the latest close is reopened.
- **ACC8.** Retained earnings of earlier fiscal years are worked out when read; no closing entry is posted.
- **ACC9.** An entry is in at most one export batch per basis.

## 49. Vendor bills and their payments

Since migration 0069 (decisions AP1 to AP4; operations: docs/operations/accounting.md). The code is `src/accounting/payables.ts`. A vendor is live or archived; an archived one takes no new bill, and what is owed can still be paid.

A bill (`status` is worked out from its payments, never stored):

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/accounting/bills` | open |
| open, partial | a payment of part of it | partial |
| open, partial | a payment of the rest | paid |
| partial, paid | a payment is voided | partial or open |
| open | `POST /v1/accounting/bills/{id}/void` | void (*terminal*) |
| open, partial, paid | `PATCH`; its lines only before any payment | the same |

A payment (`bill_payment`): recorded, then void (*terminal*) by `POST /v1/accounting/bill-payments/{id}/void`. It is never changed.

Invariants:

- **AP-1.** A bill's `total` is the sum of its lines, above zero. A payment's `amount` is the sum of its applications, and the applications of live payments on a bill never come to more than its total (checked with the vendor and bill rows locked, in that order).
- **AP-2.** A vendor has one live bill of a number, and an expense is on one live bill (unique indexes). Voiding a bill frees both. While it is live, the expense refuses changes, resubmission and voiding (`assertNotBilled`, src/accounting/billed.ts).
- **AP-3.** A line has an account, or follows an expense (`account_id` null) and then posts to `company_paid`, on the account the rule named on the expense's day, where that expense's cost was credited. No cost is counted twice. What a payment paid of each line (`shares`) is worked out once, when it is made.
- **AP-4.** These stores never write the ledger. Accounts payable is a control account, and `checks` works it out from bills and payments.

## 50. Bank lines, matches and reconciliations

Since migration 0070 (decisions BK1 to BK4; operations: docs/operations/accounting.md). The code is `src/accounting/bank.ts`; files are read by `bankCsv.ts`, and `bankSuggest.ts` proposes matches. None of it posts to the ledger, except the entry a person asks for with a match.

A statement line (`bank_line`; its state is worked out, never stored):

| From | Event | To |
| --- | --- | --- |
| (none) | an import that does not know it | open |
| open | `POST /v1/accounting/bank-accounts/{id}/matches` | matched |
| matched | `POST /v1/accounting/bank-matches/{id}/undo` | open; an entry written for its difference is reversed (refused while that entry is matched elsewhere) |
| open | `PATCH /v1/accounting/bank-lines/{id}` with a reason | ignored |
| ignored | the same with null | open |
| open, ignored | its import is undone | (gone) |

A reconciliation: closed, then reopened (*terminal*), latest first. Closing fixes the matches up to its day (`reconciliation_id`); reopening frees them.

Invariants:

- **BK-1.** An amount is debits less credits: money in is above zero, a charge on a card below.
- **BK-2.** An *item* is what the books have on the account from one movement of a record with all its corrections (`kind:id:movement`), or from a manual entry with its reversal (`entry:id`). What is left of it is its lines on the account less its amounts in matches. On any day, the account's ledger balance is what is matched plus what is left of every item.
- **BK-3.** A line is in at most one match, and a match with a line comes to the line's amount to the cent. A match with no line was ticked off by hand. An item may be in several matches, each for a part.
- **BK-4.** A reconciliation closes only with every line up to its day matched or ignored, and the statement's balance equal to what is matched. No line, match or ignoring dated on or before `reconciled_through` is added or changed.
- **BK-5.** A match never follows a record's change. `booked` on its items is what the books had then; when that differs now from the first match of the item, the difference is shown (`changedBy`) and left over as outstanding.
- **BK-6.** A line's fingerprint is the bank's id, or else its day, amount, description and reference; either way with its number among alike lines of the file. The account holds each once.
- **BK-7.** Every write takes the ledger lock, then the bank account's row.

## 51. What needs attention

`GET /v1/attention` and `/v1/attention/counts` (operations: docs/operations/attention.md). Nothing is stored: an item is worked out at each call and has no states of its own. The code is `src/attention/`; who sees an item is `src/policy/attention.ts`.

Invariants:

- **AT-1.** An item is given only to a caller who may read what it speaks of and may call at least one of its operations on its subject; `operations` holds exactly those. The state of the record can still refuse one. The counts are the list, counted.
- **AT-2.** A key names the problem, not the moment: it stays while urgency changes, and when due soon becomes overdue (`maintenance:<unit>:<service>`) or expiring becomes expired (`compliance:<holder or record>:<item>`). No two items share one.
- **AT-3.** One late item a trip, for the first stop it misses by more than its grace (TR14). A trip is judged by the stops after the last with a recorded time.
- **AT-4.** Order is urgency, `dueAt` (null last), key, and the cursor is a place in that order, so a page after a change skips nothing that stayed put.
- **AT-5.** Hours plans are kept per process, by tenant and trip, and given only while the trip, its stops, truck and hours entries are the same: thirty minutes at most, renewed from ten. One is worked out once however many ask, three at a time in the process. A caller waits a second and a half at most; a trip not planned by then is left out until it is.
- **AT-6.** Trip items carry no money. An invoice's or load's amounts need `rates:read`.
- **AT-7.** A tablet's silence is judged by its last call of any kind, never by positions, and by `quietSince` (src/attention/tablets.ts) alone. An item whose `unless` names another is left out for a caller given that other one, so a silent trip and its tablet are one item.
- **AT-8.** A `trip_late` with basis `best_case` is certain: `soonest` (src/hos/soonest.ts) never gives an arrival later than one that could happen, so a new input to it is a lower bound or stays out (no routed miles, no appointments waited for). A late plan by entered hours stands in its place, for a caller who may read hours.
- **AT-9.** `trip_dispatch_due` is given only to a caller given no other item of the same trip, `trip_unconfirmed` aside (`alone`). Bonuses to review are kept per process and tenant until an award or a program changes, renewed behind a caller from ten minutes and never given after an hour. A draft statement carries no amount: it is worked out at each read.

## 52. Truck routes and calculated miles

`suggestedMiles` on a trip or a load (operations: docs/operations/computed-miles.md; decisions CM1 to CM26: docs/design/computed-miles.md). Worked out at each read; its totals fill in the record's own miles (the second table). `route_leg` (since migration 0077) is a cache of what the routing service answered for two places, and deleting its rows only has them asked for again. The code is `src/routing/`. The route of a trip or load (`GET /v1/trips/{id}/route`, `GET /v1/loads/{id}/route`; operations: docs/operations/routing.md; decisions TR1 to TR19: docs/design/truck-routes.md) is worked out from the same rows and has no states of its own either.

A leg between two places, as `legsToAsk` sees it:

| From | Event | To |
| --- | --- | --- |
| no row | the service answers miles, or that no truck route joins them | row, with miles or null |
| no row | the service is down or busy | the built-in map's row, `provider` `highways` (`miles.route` for the leg that failed, `miles.standin` for the rest while `miles.route` waits); no row where it has no road or is off. `miles.route` is retried with backoff, or the one leg held back on that instance |
| row older than 180 days, or 7 with null miles | `miles.route` | asked again; the old answer is used until then |
| row whose `provider` is not the service the server asks now (null: from before migration 0082) | `miles.route` | the same |
| row of the service asked now, with miles and a null `pace` (from before migration 0096) | `miles.route` | the same; a service that gives no time leaves an empty `pace`, which is not asked for again |

Each of `trip.loaded_miles`, `trip.deadhead_miles` and `load.miles`, with its `_source` (migration 0089), on an open record (`stillAsked`, `loadStillAsked`):

| From | Event | To |
| --- | --- | --- |
| empty | the route gives a number that may be filled in: a routing service's with `MILES_FILL` `auto` or `all`, the built-in map's with `all` | `calculated` |
| empty, `calculated` | a person sends another number | `entered` |
| `calculated` | the route gives another number that may be filled in | `calculated`, the new one |
| `calculated` | a leg is not known; or the number no longer fits and the new one may not be filled in (`suggest`, routing off, or a leg from the built-in map with `auto`) | empty |
| `calculated` | the trip is cancelled (loaded miles an approved statement shared a load by stay) | empty |
| `entered` | a person sends null | empty, so filled in again |
| empty, marked `entered` by migration 0089 (delivered before it) | a person sends a number | `entered` |

Written by `fillTripMiles` and `fillLoadMiles`: in the transaction of each write to the record, before a trip is completed, and by the `miles.fill` job (lane `routing`), queued after the routing service answered and by `miles.tick` every minute for what no such write sees. A trip completed with a number still empty is followed for that number alone (`stillAsked`), up to 30 days after delivery and unless an approved statement counts it.

Invariants:

- **CM-1.** Nothing but a caller changes a number a person entered, nor a number a completed trip or a load not open has, nor any of a cancelled trip; and no loaded miles by which an approved statement shared a load (`sharesSettledOn`).
- **CM-2.** A total, and so a calculated number, is null while any leg that counts toward it is unknown: never a part passed off as the whole. `pending` is said only of a trip still asked about (`stillAsked`): not completed or cancelled, nor delivered over 30 days ago; and of a load only while it is open, not delivered over 30 days ago, and, if never delivered, changed or with an appointment since then (`loadStillAsked`). A load whose last stop is a pickup has no total (`no_delivery`).
- **CM-3.** A leg is known by its two places (coordinates rounded to five decimals) and whether hazardous freight is aboard, never by facility or trip, so a facility that moves is a new leg by itself.
- **CM-4.** The routing service (the built-in highway map, Valhalla, OSRM or openrouteservice, one at a time) is called only by the `miles.route` job, outside any transaction, one call at a time per instance. Only coordinates, the truck's fixed size and the hazmat flag are sent. The built-in map sends nothing. It is used when no service is named and, unless `HIGHWAY_MAP` is `off`, for a leg with no row while the named service can't answer (TR18); it never replaces a service's row, and its rows are asked of the service first.
- **CM-5.** Its drive time is kept with a leg by the miles left (`pace`, `src/routing/pace.ts`) and shown only as `truck.minutesToNextStop`, always beside `milesToNextStop` and to the same callers. It is driving alone: no breaks, rests, stops or traffic. Nothing writes it to a stop's `eta`, and hours plans go by the fleet's average speed.
- **CM-6.** A route's line is by `road` only when a routing service answered for that leg; any other line is `straight` and says why in `issue` (with no service, `status` is `off`). A hazardous leg is `routed` only when the service that answered routes hazardous freight (`ROUTES_HAZMAT`).
- **CM-7.** A leg is `done` when its stop or a later one has an arrival, and `current` from the departure of the stop before it (a trip's first: from dispatch; a load's only when one trip makes both ends). It is split at the truck's last position only for a caller shown it (`canReadTruckOnTrip`: `positions:read`, or on a trip dispatched or in transit its own driver with `positions:read:self`, or its truck's device), from a position not older than the leg and within 5 miles of the line.
- **CM-8.** A trip's first leg starts at its `origin` (TR19), shown to whoever reads the trip's stops, whoever drove the trip before. Without an origin, while the trip is dispatched or in transit, it starts where the truck was first seen since dispatch and `crew_since`, and before its first arrival (`setOffFrom`: by the first such point to reach us, so points sent late never move it; none known to be worse than 500 m; rounded to two decimals, about a kilometer), on the route only for a caller shown the truck (`canReadTruckOnTrip`) and in the hours plan. That start never gives suggested or calculated miles: deadhead stays `no_previous_trip`. The legs' miles on a trip's route need `trips:read`; `truck.milesToNextStop` and `truck.minutesToNextStop` go with `truck`.

## 53. Facility tip

Since migration 0087 (`facility_tip`, `facility_tip_vote`; operations: docs/operations/stop-tips.md; decisions TP1 to TP15: docs/design/stop-tips.md). What drivers tell each other about a facility. The code is `src/facilityTips/`. Stored: whether a tip is hidden (`hidden_at`) and checked (`checked_at`). Its standing is derived (`standingsOf`, src/facilityTips/standing.ts).

| From | Event | To |
| --- | --- | --- |
| (none) | a crew member of the trip, or the office, leaves it | Shown; checked when the office's |
| Shown | the office corrects it or says `checked` | Shown, checked; `basis_at` = now |
| Shown | the one who left it rewords it [24 hours, not checked by the office] | Shown; `basis_at` = now |
| Shown | the office hides it with a reason, or the one who left it withdraws it [same guard] | Hidden |
| Hidden | the office restores it | Shown |

Standing of a tip, from each person's last vote at or after `basis_at`:

| Standing | When |
| --- | --- |
| outdated | not a hazard, not settled, and two people since it was last confirmed say so, or its author does while nobody else confirms it and the office has not checked it |
| disputed | reported and not settled otherwise (`reported`); a different answer to the same exclusive topic stands and the office has not checked this one since anyone vouched for that one (`conflicting`); or the facility's `moved_at` is later than `lastConfirmedAt` (`moved`) |
| current | none of these |

A report is settled once min(reports, 2) people other than the author confirmed after the last one.

Invariants:

- **TI1.** `facility_tip_vote` is a log: rows are added, never changed. A person is a driver, else an account (`personOf`); a truck device counts as the driver seated in it when exactly one is.
- **TI2.** A tip says something: an answer its topic takes, a text or a place (CHECK `facility_tip_says_something`; `checkContent`).
- **TI3.** Every write takes the facility's tips lock (`lockTips`, an advisory lock) before it reads the tips and takes its time, so two answers given at once are compared with each other. It never locks the facility's row: a trip write holds the trip while it waits for that row, and a tip's foreign key needs the trip.
- **TI4.** A crew member's tip or vote needs a trip that was dispatched, a stop not skipped (or arrived at), and at most 30 days since the visit (409 `tip-state`).
- **TI5.** Who left a tip, who voted, notes and hidden tips are shown only with `facilities:read` or `facilities:write`; events need `facilities:read`. Someone else's tip is 404 to a caller with neither who names it by id.
- **TI6.** A hazard is never `outdated`. One left, or made or restored by the office, raises `facility_tip.hazard` once for each other trip dispatched or in transit with a stop there neither reached nor skipped.
- **TI7.** A tip is never deleted, so a facility with one is `facility-in-use`.
- **TI8.** A photo is linked to a tip by the one who left it or with `blobs:write`, and read by a `:self` caller only while the tip is not hidden and one of the caller's trips goes to the facility. To another driver its `uploadedBy`, `onBehalfOf`, title, notes, tags and file names are empty and its only links are to tips.

## 54. Tablet pairing code

Since migration 0088. Implicit, one `device_pairing` row a code: `code_hash`, `used_at`, `cancelled_at`, `expires_at`. Code: `src/core/auth/pairing.ts`, routes in `src/core/http/devicePairing.ts`. Rows older than 90 days go when their truck gets a new code.

| State | Condition |
| --- | --- |
| Waiting | `code_hash` set, `expires_at > now` |
| Expired | `code_hash` set or `cancelled_at` after `expires_at`, `expires_at <= now`; *terminal* |
| Used | `used_at` set, `code_hash` null; *terminal* |
| Cancelled | `cancelled_at` set before `expires_at`, `code_hash` null; *terminal* |

| From | Event | Guard | To | Side effects |
| --- | --- | --- | --- | --- |
| (none) | `POST /v1/devices/pairing-codes` | `devices:write` and the whole truck-device bundle, on the caller's authority now; not a device; no `Idempotency-Key`; a truck not archived, or a device neither revoked nor disabled | Waiting, 15 minutes | the truck's waiting code is cancelled; the code shown once; audit row |
| Waiting | `DELETE /v1/devices/pairing-codes/{id}` | `devices:write`, not a device | Cancelled | audit row |
| Waiting | `POST /v1/devices/pair` | the maker is active and, with built-in accounts, still entitled to pair; the truck is not archived; for a device that exists, it is neither revoked nor disabled | Used | a new device, or a new secret on that one and every credential deleted (section 3); `device_id` set; audit row |
| Waiting | the same, that guard failing | | Cancelled | 401 `unauthorized`; refused audit row |
| any other | the same | | unchanged | 401 `unauthorized`, the same body |

Locks: the maker's authority (section 1, U6), the truck row, then the pairing row. A code is looked up by its hash and checked again under its row's lock.

Invariants:

- **PC1.** At most one tablet gets a secret from a code.
- **PC2.** At most one code waits per truck (a partial unique index).
- **PC3.** `code_hash` is null exactly when the code is used or cancelled (a check). The code itself is in the creating response only.
- **PC4.** A code grants nothing its maker could not grant at the moment it is used.

### A demo company's code

Since migration 0100. One `demo_code` row a code, one `demo_truck` for each tablet it paired. Code: `src/demo/`. Working while `revoked_at` is null and `expires_at > now`. `POST /v1/devices/pair` tries it when no one-time code matches, and only in a tenant whose `demo` is true. A use makes a truck with its crew, trailer, places, trip and device; while five have `retired_at` null, the one with the oldest `paired_at` is retired first: its device revoked. Revoking, replacing or expiry (seen by `demo.refresh`) retires all. `demo.refresh` archives what a retired one had and deletes its row.

Locks: the code's row, then the fleet lock, then the device's principal and row.

- **PC5.** Only a tenant with `demo` true has a `demo_code` row (a trigger), and `tenant.demo` never changes (a trigger); `default` is never a demo (a check).
- **PC6.** At most one code of a tenant is not revoked (a partial unique index), and none lives more than 367 days (a check).
- **PC7.** At most five `demo_truck` rows have `retired_at` null, and only their devices are live of those a code paired.

### A visitor's demo

Since migration 0101. A `tenant` row with `demo_ends_at` set. Code: `src/demo/visitors.ts`. Made (being filled: `demo_ready_at` null) → ready (`demo_ready_at` set, `demo_used_at` null: nobody's yet) → in use (`demo_used_at` set, moved on by its signed-in requests, at most once a minute) → ended (`deleted_at` set) → gone (no row). It ends at `demo_ends_at` (7 days), 24 hours after `demo_used_at`, 4 hours after it was made if nobody took it, 5 minutes after if it never became ready, or earlier to make room.

- **VD1.** `demo_ends_at` is written when the row is inserted and never changes (a trigger), needs `demo` true (a check), and is never on `default`.
- **VD2.** Sign-in without a password (`demoKind`) reads the row at every use: `demo_ends_at` in the future, `demo_used_at` set, active. The three accounts have no password, and `src/demo/gate.ts` refuses every change to accounts and clients.
- **VD3.** A ready demo is given to one visitor, with `demo_given_at`, `demo_used_at` and the hash of their network (`demo_network`) set together: `takeReadyDemo` claims it in one statement (`for update skip locked`).
- **VD4.** `endVisitorDemo` ends only a row that VD1 describes, by its own `where`, and a trigger lets a `tenant` row be deleted only when `demo_ends_at` and `deleted_at` are set. The rows go at least a minute after it ended, by the same `deleteRows` as `olliefms tenant delete`.
- **VD5.** At most `DEMO_VISITORS_MAX` rows are not ended (counted under one lock, ready ones included), one is made at a time over all servers, in a job, and one network has at most a fifth of them, or four.

## 55. What a trip's crew was told, and who confirmed it

Since migration 0092. `trip_plan` holds the versions of what a trip's crew is told (`planOf`, src/trips/planChanges.ts), numbered from 1; `trip_plan_driver` one row for each driver the trip was sent to: `known_version`, the version they know, and their last confirmation. Code: src/trips/plans.ts, src/trips/planJob.ts, routes in src/trips/changeRoutes.ts. Decisions: docs/design/trip-changes.md.

A driver's state on a trip is worked out when read (`newsFor`), from the version they know and the newest, never stored:

| State | Condition |
| --- | --- |
| Nothing waits | the two do not differ for them, or the trip is delivered or completed, or an ended trip changed over 7 days ago |
| `changed` | the trip is still theirs and under way, and what the crew is told differs, stops already left aside |
| `reassigned` | the newest version has them no longer on the trip |
| `taken_back`, `cancelled`, `tonu` | the newest version says so |

| From | Event | To | Side effects |
| --- | --- | --- | --- |
| (no version) | dispatch, or the first write to a trip under way since before the migration | version 1, known to its drivers | `trip.dispatched` (dispatch) |
| any | a trip write (`tripNotices`), or `trip.plan` after a load's stops, special instructions or hazmat, or a facility's name, address or driver instructions, changed | a new version if what the crew is told differs; two when a trip write finds a load's or facility's change still waiting for the job | `trip.changed`; `trip.dispatched` to a driver new to the trip |
| waiting | `PUT /v1/me/trip-changes/{tripId}` (`stops:write:self`), or `PUT /v1/trips/{id}/confirmations/{driverId}` (`trips:write`) | nothing waits, or what is newer than the version sent | `known_version` and `confirmed_*` set; event `trip.updated` with `confirmation` |

Invariants:

- **PV1.** A version holds only what every driver on the trip may see: never money, `internalNotes`, or the notes of a load, load stop or facility.
- **PV2.** Versions are written under `FLEET_WRITE_LOCK` and the trip's row, so they have no gaps. `trip.plan` is a job because a load or facility write holds rows that come after that lock.
- **PV3.** A change made on a load or facility is never put down to the driver whose trip write came next: `settlePlans` first writes it as the system's. `known_version` goes back for nobody, and stays where it was when an end is confirmed after the trip was sent to them again. It moves on by a confirmation, by the driver's own change when nothing else waited, and when the trip is sent to a driver it was not with.
- **PV4.** Whoever writes a version or a confirmation locks the trip's `trip_plan_driver` rows first; `trips.confirmFor` takes the fleet lock and the trip before them, a driver's own takes neither. A confirmation of a version older than the one confirmed changes nothing; one above the newest is 400; one for a driver the trip was never sent to is 404.
- **PV5.** A tablet confirms for one driver now on its truck's trip, named when there are two.
- **PV6.** `confirmations` needs `trips:read` and `stops:read`; `planVersion` goes to whoever reads the trip.
- **PV7.** A notification names notes, instructions and reference numbers without their text.

## 56. Inspection report

Since migration 0093 (`inspection_report`, `inspection_unit`, `inspection_defect`, `inspection_review`; operations: docs/operations/inspection-reports.md; decisions IR1 to IR16: docs/design/inspection-reports.md). A driver's signed pre-trip or post-trip report on a truck, its trailers or both. The code is `src/inspections/`. A report has no stored state: it is written once. What is derived, for each unit on it (`awaitsReview`, src/inspections/store.ts):

| A unit on a report | When |
| --- | --- |
| nothing to review | it lists no defect |
| replaced, nothing to review | a report signed later (`inspected_at`, then id) lists a defect on the same unit |
| awaits certification (`awaitsReview` too) | a defect it lists is not resolved (section 40) |
| awaits review | all are resolved, and no `certified` review holds every defect's `resolved_at` as it is now |
| reviewed | one does |

| Event | Effect |
| --- | --- |
| `POST /v1/me/inspections` | the report; each new defect Open (section 40), *unsafe: the unit out of service* |
| the same `submissionId` from the same principal | the report as first saved (200), whatever the body says |
| a defect named by `defectId`, not resolved, or resolved after `inspected_at` | listed as `seen_again`; one not resolved that the driver says is unsafe is marked so and *holds the unit*, also when the office had put it back |
| a defect named by `defectId`, resolved at or before `inspected_at` | a new defect, Open, with `repeat_of_id` |
| a defect named by `defectId` that has a repeat | taken as its latest repeat, by the two rows above |
| `POST /v1/me/inspections/{id}/review` | a review row for each unit with defects the signer has had since `reviewed_at`; its open defects acknowledged; the same signature with nothing changed adds none |

Invariants:

- **IN1.** Reports, units, listed defects and reviews are added, never changed or deleted. Items keep their labels and a signature its statement as they were.
- **IN2.** `(tenant, signed_by, submission_id)` is unique. Every write takes `FLEET_WRITE_LOCK`, after the rate limit's lock and before any row, and looks for the submission again under it.
- **IN3.** A report is judged by `inspected_at`, not by when it came: the truck is one the signer was seated in, and a trailer one hooked to it while they were, at some time from 24 hours before it to 48 hours after (422 `link-unavailable`); for a review, from `reviewed_at` to 48 hours after. A document gone since and a `startedAt` after it are left out. `inspected_at` is at most 5 minutes ahead (then stored as now) and 30 days old.
- **IN4.** The signer is the caller's own driver profile (409 `not-a-driver` without one); for a truck device, a driver seated in its truck in that time, and `via_tablet` is set.
- **IN5.** Every `required` item of a unit is answered, and every item answered `defect` has a defect naming it. An item the company retired (the last 200; one worded differently is retired too) is still taken; one it added that was not answered is stored `not_answered`.
- **IN6.** A review is `certified` when every defect was resolved by `readAt`, the moment the app last read the report (`reviewed_at` when left out).
- **IN7.** Who reads a report: `maintenance:read`, every one; `maintenance:read:self`, those it signed (a device: its truck's) and those covering a unit it drives now (`ownReport`).
- **IN8.** `maintenance.inspection_defects` (section 17) is raised once per report, and only when it has a new defect, one that came back or one that became unsafe. Events `inspection_report.submitted`, `.reviewed` and `inspection_checklist.updated` are shown to `maintenance:read`.
- **IN9.** The company's own items are the tenant setting `inspection_checklist`, written only by `setChecklist` under its lock.

## 57. Import from OllieFMS v2 through the API

Since migration 0099 (`v2_upload`, `v2_upload_part`, `v2_import_run`; operations: docs/operations/v2-migration.md; decisions MV15 to MV23: docs/design/v2-migration.md). Code: src/v2import/uploads.ts, runs.ts, jobs.ts. Everything needs `company:import`, never a device.

The export sent (at most one per tenant), worked out when read: *none*, *incomplete* (a part no larger than `PART_MAX` has no `received_at`), *complete*.

| From | Event | To | Side effects |
| --- | --- | --- | --- |
| any | `PUT /v1/imports/v2/export` | incomplete or complete | the same export: nothing changes but `used_at`. Another: replaces it, keeps the parts both have, marks the others `dropped_at` and queues `v2.sweep` |
| incomplete | `PUT /v1/imports/v2/parts/{sha256}` with the bytes of that hash and size | incomplete or complete | the file in the document store, then the part's row |
| complete | a trial run or an import finds a part gone from the document store | incomplete | the run fails with `upload-incomplete` |
| any | `DELETE /v1/imports/v2/export`, or the daily `v2.prune` 30 days after `used_at` | none | its parts are marked `dropped_at`; `v2.sweep` deletes each part's row together with its file, unless a `blob` row names the file |

A run (`v2_import_run.status`): 

| From | Event | To | Side effects |
| --- | --- | --- | --- |
| (none) | `POST .../trials` on a complete export; `POST .../trials/{id}/import` on a trial that succeeded, of the export there now, with no import that succeeded since | `queued` | the `v2.import` job |
| `queued` | the job starts | `running` | |
| `running` | the trial run was made and rolled back | `succeeded` | summary and report |
| `running` | the import commits | `succeeded` | in the import's own transaction: summary, report, `admin_audit` |
| `queued`, `running` | a refusal, or the second failure of another kind, or 30 minutes | `failed` | `failure`; an import's refusal is audited |
| `queued`, `running` | its job is gone (seen by the next request that changes something, or the daily `v2.prune`) | `failed` | the same |

Invariants:

- **VI1.** One run per tenant is queued or running (`v2_import_run_active`); while one is, the export can be neither replaced nor deleted.
- **VI2.** An import has the options and the export digest of a trial that succeeded. With pay left unsettled in v2 it also needs `payFrom` (409 `pay-from-needed`).
- **VI3.** A run claimed twice does its work once: the import locks the run's row first, and one that has ended is left alone.
- **VI4.** A file is deleted from the document store only while neither a `blob` nor a `v2_upload_part` row without `dropped_at` names it, under its lock (`deleteFiles`, src/documents/sweep.ts). `document purge` keeps to the same rule.
- **VI5.** Replacing an import locks the tenant's own rows, never a table.
- **VI6.** From looking that every file is stored until it commits, an import holds the tenant's files lock (`holdDeletions`), which every deletion shares.

## 58. Company feature

No migration (tenant setting `features`; operations: docs/operations/feature-switches.md; decisions FS1 to FS14: docs/design/feature-switches.md). Whether a company uses each feature in `FEATURES` (src/features/catalog.ts). Stored as what is off and since when, `{"ifta": "<time>"}`; written only by `setFeatures` (src/features/store.ts).

| From | Event | To |
| --- | --- | --- |
| On (no entry) | `PATCH /v1/settings/features` or `olliefms tenant features set` with it off; `POST /v1/instance/tenants` with it off | Off, since now |
| Off | the same, with it on | On; the entry is removed |
| either | asked for as it is | no change, `offSince` included |

Invariants:

- **FT1.** Nothing on while something it needs is off (409 `feature-needed`), judged on the result of the whole request, under a lock per tenant. A stored value that breaks it (a later release added the need) is read as off.
- **FT2.** `factoring` is not switched off while a `customer_factoring` row is `factored`, or an invoice with a `factor_id`, not void, has a balance (409 `feature-in-use`). Making a customer or an invoice factored holds the feature lock shared (`holdFeature`), so neither lands behind the switch.
- **FT3.** Off, every write to the feature is 403 `feature-off`, after the 401 of a caller who is not signed in. Reads answer as before. Exceptions (`TAKEN_WHILE_OFF`, src/features/catalog.ts): writes that only take something back; taking a factor off; `POST /v1/me/inspections` and its `/review`, when signed before the switch, from a tablet too if it was chosen to make them; and the repeat of a request already answered for its `Idempotency-Key`. A core write leaves the feature's part out (hours on a check call) or refuses it (a scale ticket's fee, a terminal's pay schedule). A new load still gets its customer's tracking settings, for when `tracking` is on again.
- **FT4.** Switching writes the setting and an `admin_audit` row, and no other row.
- **FT5.** Off, its daily checks are not run and not marked done, and `/v1/attention` lists neither its kinds nor its fixes. On again, the next check raises what is due then and was not raised before; a compliance record's notice goes by its exact day, so one that passed is not. Notices already queued are sent.
- **FT6.** Positions for IFTA and postings to the ledger go on, whatever is off.
- **FT7.** `tracking` off: every link reads as paused, no update is written, queued or sent, the journal cursor moves on, and each link moves past what was written before and not emailed, so there is no backlog.
- **FT8.** Dispatch is not blocked or warned by compliance records with `compliance` off, by overdue maintenance with `maintenance` off, or by hours with `hours_of_service` off. Licence, medical card, registration, annual inspection and out of service count always.
- **FT9.** A tablet's settings in use have off what the company has off; the settings themselves are kept.

## 59. Per diem: a driver's day away

Since migration 0107 (decisions PD1 to PD24, docs/design/per-diem.md; operations: docs/operations/per-diem.md). One `driver_away_day` per driver and local day. Implicit: *found* (`found` set, no `correction`), *unclear* (found with `unclear`), *corrected* (`correction` set), *settled* (`settlement_id` set, with `settled_method`). Written by the `per_diem.count` job (`src/perDiem/count.ts`), by corrections (`src/perDiem/store.ts`) and by approving or reopening a statement (`src/settlements/store.ts`).

| From | Event | To |
| --- | --- | --- |
| (none) | the job finds the driver away that day | Found, or Unclear when nothing says for sure |
| (none) | `POST /v1/drivers/{id}/days-away/corrections` with `leaving`, `full` or `returning` | Corrected, `found` null |
| Found, Unclear | the job runs again | as it finds now; gone when it no longer finds the day |
| Found, Unclear | a correction (`as_found`: as it is) | Corrected |
| Corrected | a correction with `as_found` | Corrected, by whom and why unchanged |
| Corrected | the job runs again | Corrected; only `found` and what goes with it change |
| Corrected | `counts: null` | Found or Unclear; gone when the job never found it |
| Found, Corrected | the driver's statement is approved, paying per diem | Settled (`per_day` or `per_mile`) |
| Unclear | the same | refused, 409 `per-diem-review` |
| Any | the statement of a driver not on per diem, or of the one they settle through, is approved | Settled with method `none`: closed, paying nothing; the job and corrections still write it |
| Settled | a correction, unless its method is `none` | refused, 409 `settled` |
| Settled | the statement is reopened, or deleted | as before approval |

- **PD-I1.** A day is on at most one approved statement, and one that paid it never changes while that statement stands.
- **PD-I2.** A `per_diem` line never comes to more than the IRS limit of the days in its `detail`; the rest is `per_diem_excess`.
- **PD-I3.** Only a driver classified `company`, on their own statement, has either line.
- **PD-I4.** Switching per diem on pays no day before `startsOn`, which is that day unless given, and at most 35 days back.
- **PD-I5.** Since migration 0108, `per_diem_counted` has the days counted for each driver, in stretches that never touch, written with the count itself. A day outside them says nothing. `classification` on a day is the driver's when it was first counted, and stays.
- **PD-I6.** Since migration 0109, `trip_pay_snapshot.per_diem_funding` is how a trip was sent to that driver (`none`: not on per diem; null: sent before 0109 or by an older server) with its `wage_percent` for `lower_rate`. Both are written at dispatch and deleted with the snapshot when the dispatch is undone or the driver changes; nothing else changes them. A trip pays its percent while the driver is paid per diem and else its full rates; once on an approved statement, what that line paid (`detail.wagePercent`) (`loweredPay`, src/trips/store.ts), and its per diem follows how it was sent (`wayOf`, src/perDiem/statement.ts).
- **PD-I7.** Out of a fixed total (`from_total`), the `per_diem` line and the `adjustment` line with `perDiemFromPay` add up to nothing, and come to no more than the pay on the statement of the driver's own trips sent that way.

## 60. Minimum pay on a statement

Since migration 0110 (decisions MP1 to MP13, docs/design/minimum-pay.md; operations: docs/operations/minimum-pay.md). `minimum_pay_terms` has at most one row for the company and for each driver; a driver's own counts whole in place of the company's. What it comes to is worked out when a draft is read (`minimumPayOf`, `src/minimumPay/statement.ts`) and stored as statement lines at approval. Implicit states of a draft's `minimumPay`:

| State | When | Approval |
| --- | --- | --- |
| None | no terms, `basis` none, or a period that begins before `startsOn` (which never moves later while a minimum applies) | not held up; earlier top-ups are still given back |
| Met | what counts is the minimum or more | not held up; no line |
| Made up | less counts, and the days on trips are a full week's or `minimum_pay_days_missed` is set | a `minimum_pay` line |
| To review (`needsReview`) | less counts, fewer days on trips, and `minimum_pay_days_missed` is null | refused, 409 `minimum-pay-review` |
| No rate (`rateMissing`) | miles are short, and neither the terms nor the driver has a rate | refused, 409 `minimum-pay-review` |

Invariants:

- **MP-I1.** Every dollar or mile of a trip counts towards one period only. A trip counts by its days: on the statement that pays it, only the days from the statement's first on. An earlier day counts too when its pay was made up under terms with `creditsLaterTrips` off, or was not made up and it is off now. The part driven in the period of an earlier approved statement with a `minimum_pay` line gives back up to that part, in a `minimum_pay_credit` line naming that statement. No day is guaranteed twice: a statement's minimum is for its days after the last approved statement with their pay on it (their own, or that of a driver they settled through), while they were employed.
- **MP-I2.** The credits naming a statement never come to more than its `minimum_pay` line, nor a trip's to more than that part of the trip pays at the full rates. A line's days are `coveredFrom` to `coveredTo` of its `detail`, not its statement's whole period.
- **MP-I3.** What gives back and how is as the earlier line's `detail` has it (basis, rate, what counts, `creditsLaterTrips`), whatever the terms are now.
- **MP-I4.** Only the statement's own driver's work counts and is made up, never that of drivers who settle through them. Per diem and reimbursements never count, and trips count at the full rates, whatever per diem took from their pay.
- **MP-I5.** `minimum_pay_days_missed` changes only on a draft, and is cleared when its period changes.

## 61. Fleet

Since migration 0111 (decisions FL1 to FL9, docs/design/fleets.md; operations: docs/operations/fleets.md). One `fleet` row per group of drivers, trucks and trailers; which one each is in is `fleet_id` on its own row. Rows are never deleted. Writes go through `src/fleets/store.ts`, which takes `FLEET_WRITE_LOCK` first, as driver and asset writes do.

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/fleets` | Active |
| Active | `PATCH` `archived: true` | Archived |
| Active | `PATCH` `archived: true` while an active driver, truck or trailer is in it | refused, 409 `fleet-in-use` |
| Archived | `PATCH` `archived: false` | Active |

- **FL-I1.** A driver, truck or trailer is in at most one fleet, and an active one is never in an archived fleet: creating it in one, moving it to one and restoring it into one are 409 `fleet-unavailable`. The shared lock keeps an archive and a move from crossing.
- **FL-I2.** Names are unique ignoring case (unique index `fleet_name_unique`), archived fleets included: 409 `name-taken`.
- **FL-I3.** `POST /v1/fleets/{id}/members` moves everyone named or no one, each by its own `driver.updated`, `truck.updated` or `trailer.updated` event naming `fleetId`.
- **FL-I4.** A trip keeps no fleet: a list by `fleetId` asks who is in the fleet now.
- **FL-I5.** `companyZone` (`src/fleet/common.ts`) alone decides the company's time zone: the tenant setting `company.time_zone`, else the default terminal's, else UTC. A change writes `company_time_zone.updated`.

## 62. Bonuses: a driver's bonus for one period or event

Since migration 0112, pay periods since 0115 (decisions BN1 to BN23, docs/design/bonuses.md; operations: docs/operations/bonuses.md). What a bonus comes to is not stored: `src/bonuses/results.ts` works it out from the records each time. Stored is what the office decided, one `bonus_award` for a program, a driver and a `key` (`period:<first day>`, `inspection:<record>`, `years:<n>`, `hired:<days>`, `referral:<driver>:<days>`). Implicit: *under way* (the period isn't over), *waiting* (over, `result.amount` null), *to review* (over, worked out, more than 0), *decided* (an award with `undone_at` null), *changed* (decided, and it comes to something other than the award's `computed` now). Written by `src/bonuses/awards.ts` alone, one decision at a time in a tenant (an advisory lock).

| From | Event | To |
| --- | --- | --- |
| Under way | the period ends | To review, Waiting, or nothing earned |
| Waiting | what was missing is filled in | To review, or nothing earned |
| To review | `POST /v1/bonus-awards`, approved, at the amount seen | Decided; a `pay_adjustment` of kind `bonus` dated the period's last day; `bonus.approved` to the driver |
| To review, Waiting | the same with another amount and a reason | the same, at that amount |
| To review, Waiting | declined, with a reason | Decided, amount 0, no adjustment |
| To review, Waiting | either, when it no longer comes to what was seen | refused, 409 `bonus-changed` |
| Decided | `POST /v1/bonus-awards` for it again | refused, 409 `bonus-decided` |
| Decided | a record behind it changes | Changed; nothing paid changes |
| Changed | `POST …/{id}/keep` | Decided, `computed` as it is now |
| Decided, Changed | `POST …/{id}/undo` | as if not decided; the adjustment voided |
| Decided, Changed | the same, with the adjustment on an approved statement | refused, 409 `settled` |

- **BN-I1.** At most one award of a program, driver and key stands (`bonus_award_once`), so nothing is paid twice.
- **BN-I7.** The days of two standing awards of a `pay_period` program and driver never cross: `payPeriodsIn` (`src/bonuses/rules.ts`) cuts the periods of the driver's schedule of today by `from_day` and `to_day` of what was decided. A decided one is worked out again over its own days.
- **BN-I2.** An approved award's amount is its adjustment's: that one's amount, note and day don't change, nor is it voided, but through the award.
- **BN-I3.** The rules of a period are those of the latest `bonus_program_version` begun by its first day, and a version never begins inside a calendar period already under way when it was written. One of a `pay_period` program counts from the day after it was written: a period under way, which began before, keeps its rules, unless a change of pay schedule makes days of it part of a period that begins later. For an installment it is the day of hire.
- **BN-I4.** A decided bonus is worked out for its driver whether or not the program would still mean them. Having worked here on the last day, and long enough, is asked again: without it the bonus comes to 0 (`result.notEmployed`).
- **BN-I6.** An event's key says nothing of its day, so changing a hire date neither pays a sign-on, referral or anniversary bonus again nor asks for it to be decided again.
- **BN-I5.** A `driver_safety_record` with no `finding` never counts against a driver, and a voided one counts for nothing.

## 63. Pay plan

Since migration 0113 (decisions PP1 to PP13, docs/design/pay-plans.md; operations: docs/operations/pay-plans.md). One `pay_plan` row per plan; who names it is `pay_plan_id` on `driver` and `fleet`, and on `terminal` the plan its pay settings became. Rows are never deleted. All writes take `FLEET_WRITE_LOCK` first.

A company:

| From | Event | To |
| --- | --- | --- |
| Pays by terminal (no `is_default` plan) | `POST /v1/pay-plans/from-terminals`, or its first `POST /v1/pay-plans` | Pays by plan |
| Pays by terminal | the same, when any driver's pay would differ | unchanged, 409 `conflict` |
| Pays by plan | `POST /v1/pay-plans/from-terminals` | unchanged, `moved: false` |

A plan:

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/pay-plans` | Active |
| Active | `PATCH` `archived: true` | Archived |
| Active | the same, for the company's plan or one an active driver or fleet names | refused, 409 `pay-plan-in-use` |
| Archived | `PATCH` `archived: false` | Active |

- **PP-I1.** `payBases` (src/payPlans/resolve.ts) alone decides a driver's plan: `driver.pay_plan_id`, else their fleet's, else the one with `is_default`. Once a company has one it always has exactly one (unique index `pay_plan_one_default`; it can't be archived), and its terminals' own pay columns and per diem rows are never read again.
- **PP-I2.** An active driver or fleet never names an archived plan: setting it, and restoring onto it, are 409 `pay-plan-unavailable`.
- **PP-I3.** The move changes no driver's rates, schedule, per diem (first day included) or minimum pay, compared for every driver before it commits, and writes no trip, snapshot or statement.
- **PP-I4.** A change of who is on which plan makes no day before it payable per diem (`keepingFirstDays`): it writes `starts_on` on the driver's own terms where the new plan's differs. Switching a level on moves a first day left from earlier to its own. Days on no approved statement follow the new plan, as with a change of terms.
- **PP-I5.** `trip_pay_snapshot.sources` has the plan's `planId` and `planName` as they were at dispatch.
- **PP-I6.** A preview commits nothing and writes no event.

## 64. Statement from a carrier

Since migration 0116 (decisions CX1 to CX14, docs/design/carrier-statements.md; operations: docs/operations/carrier-statements.md). One `carrier_statement` for a statement a carrier sent a company leased to it, with its lines, a row for each load whose money was decided on (`carrier_statement_load`) and one for each expense behind a deduction (`carrier_statement_expense`). `status` is generated from `recorded_at` and `voided_at`. Written by `src/carrierStatements/store.ts` alone, which takes one lock a company while it records or voids (either may rewrite another statement's opening), then the statement, then as section 42: loads, invoices, payment; then expenses.

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/carrier-statements` | Draft |
| (none) | the same, for the carrier, last day, account and number of one not void | refused, 409 `carrier-statement-exists` |
| Draft | `PATCH`; `lines` and `loads` replace all of them | Draft |
| Draft | `DELETE` | gone; nothing came of it |
| Draft | `POST …/{id}/record` | Recorded; one payment, an approved expense for each cost no named expense covers |
| Draft | the same, with a check that `blocks` | refused, 409 `carrier-statement-blocked` |
| Draft, `historyOnly` | `POST …/{id}/record` | Recorded; nothing else |
| Recorded | `PATCH` `paidOn`, `paymentReference`, `escrowBalance`, `ytdEarnings`, `notes`, `documentId` | Recorded |
| Recorded | `PATCH` anything else, `DELETE` | refused, 409 `carrier-statement-state` |
| Recorded | `POST …/{id}/void` | Void; its payment and the expenses it made are voided |
| Recorded | the same, after a refund of its payment | refused, 409 `payment-refunded` |

- **CX-I1.** A recorded statement adds up: opening balance + lines = net pay + closing balance.
- **CX-I2.** A live bill line or a live `carrier_statement_expense` names an expense, never both, and each at most once. While one does, the expense doesn't change (`assertNotBilled`).
- **CX-I3.** The payment (`payment.carrier_statement_id`) is voided only with its statement: 409 `payment-on-statement`.
- **CX-I4.** For each load, `applied + on_account + extra + counted` is what the statement's earnings for it come to.
- **CX-I5.** `opening_adjustment` is the opening balance less the closing balance of the recorded statement before it on the same account, history left out. Recording and voiding rewrite it for the whole account.
- **CX-I6.** The balance of the `carrier_clearing` account is, for each statement counted, `opening_adjustment` + lines, less the net pay of those paid.
- **CX-I7.** On the cash basis a statement, its payment and the expenses it made post on `paid_on`, or on `period_end` when the net pay is 0, and not at all before there is such a day.

## 65. Tolls

Since migration 0117 (decisions TL1 to TL12, docs/design/tolls.md; operations: docs/operations/tolls.md). One `toll_charge` row per line of a toll company's file. All writes hold the tenant's toll lock (`lockTolls`, `src/tolls/store.ts`) before any row lock. Implicit: *booked* is an `expense_id` whose expense is not voided (`unbooked`, `src/tolls/match.ts`); *unmatched* is open, not disputed, and no truck and no trailer, except the account's own fee (`waitsUnmatched`, `src/tolls/store.ts`); *to check* is open, not unmatched, a flag of `TOLL_HOLDS` and no `review` (`waitsToCheck`).

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/tolls/accounts/{id}/imports` | Matched, unmatched or to check |
| Unbooked | a tag's vehicles change, or `POST /v1/tolls/match` | matched again, flags judged again |
| Unbooked | the same line in a later file, by its id, with another amount | that amount, judged again |
| Booked | the same | unchanged, counted in the file's `differs` |
| Unbooked | `PATCH /v1/tolls/charges/{id}` naming a vehicle, driver or trip | `matched_by` `person`; later matching leaves them |
| Any | the same with `review` `ok` | no longer held back |
| `ok` | its vehicle, driver, trip or amount changes, or a new flag that holds it | `review` null: held back again if flagged |
| Unbooked, or attached | the same with `review` `disputed` | held back |
| Matched, not held back | `POST /v1/tolls/book` | Booked: a submitted `toll` expense per group |
| Matched | the same, where a toll expense without charges may be the same tolls | refused, 409 `toll-state`, unless `evenIfEntered` |
| Unbooked, not held back | `PUT /v1/tolls/expenses/{id}`, coming to its amount | Booked, `attached` |
| Attached | `DELETE /v1/tolls/expenses/{id}` | Unbooked |
| Attached | the same, when they are the only paper behind a pay effect, or a statement counts the expense | refused, 409 `toll-state` or `settled` |
| Booked | its expense is deleted or voided | Unbooked |
| Unbooked | `DELETE /v1/tolls/imports/{id}` | (gone); amounts that file changed go back |

- **TL-I1.** A charge moves no money. The expense does, and its amount is the sum of the charges under it: a change of amount, category or payer is 409 `expense-state`, and so is one of day, driver, vehicle or trip unless they were attached.
- **TL-I2.** A line is in an account once (`toll_charge_once`, by its fingerprint). Lines alike in one file are numbered, not merged.
- **TL-I3.** A tag is in one vehicle at a time (`checkSpans`), and in one account (`toll_tag_key_unique`).
- **TL-I4.** Charges under an expense count as its document in a review that changes pay.
- **TL-I5.** `flags` and `confirmed` are stored, since the positions they were judged by are pruned.

## 66. Lease to a carrier

Since migration 0119 (decisions LE1 to LE14, docs/design/leases.md; operations: docs/operations/leases.md). A `carrier_lease` puts trucks (`carrier_lease_truck`) under the authority of a carrier, a customer that never changes. Every write goes through `src/leases/store.ts`, holds the fleet lock and locks the lease. Nothing is deleted but an entry taken off on the day it went on.

Status is derived when read (`statusSql`), never stored, on the fleet's today:

| Status | When |
| --- | --- |
| Archived | `archived_at` set |
| Upcoming | `starts_on` after today |
| Ended | `ends_on` before today |
| Ending | `ends_on` within the longest `COMPLIANCE_NOTICE_DAYS` |
| Active | otherwise |

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/leases` (`compliance:write`) | by its dates |
| any | `PATCH` `startsOn`, `endsOn` | by its dates, or refused (LE-I1) |
| any | `PATCH` `archived: true` | Archived: counts for nothing |
| any | `PATCH` `agreementInCab: true` without `rates:read` | refused, 403, unless on already |
| Archived | `PATCH` `archived: false` | by its dates, or refused (LE-I1) |
| Archived, or `addedOn` after `ends_on` | `POST …/trucks` | refused, 409 `lease-state` |

- **LE-I1.** A truck is on a lease on a day when the lease isn't archived, the day is in `starts_on` to `ends_on`, and the entry's `added_on` is on or before it and `removed_on` after it. It is on at most one lease a day (`assertAlone`, checked after each write under the fleet lock; 409 `lease-state`).
- **LE-I2.** Who a truck is leased to is answered by `src/leases/on.ts` alone and stored nowhere.
- **LE-I3.** Dispatch refuses by the lease on today; warnings go by the one on the trip's first day, and one says when a lease ends before the last appointment and none with the same carrier follows. One more names a truck on no lease whose last one ended, while no auto liability of the company's own is in force for it.
- **LE-I4.** The permit book prints a lease's `lease_statement` documents, and its `lease_agreement` ones only while `agreement_in_cab`.
- **LE-I5.** `compliance.scan` raises `compliance.expiring` (entity `lease`) before `ends_on` of a lease that a truck not archived is on at its end, unless a lease to the same carrier has the truck the day after.
- **LE-I6.** An entry whose `added_on` is the lease's `starts_on` moves with it. A customer with a lease not over isn't archived (409 `lease-state`).
- **LE-I7.** A carrier's paper stands in for the company's only when either names no jurisdictions or the carrier's include all of the company's.

---

## 67. Driver paid back outside a statement

Since migration 0120 (decisions PO1 to PO14, docs/design/paid-outside.md; operations: docs/operations/expenses.md). One `driver_reimbursement` per payment that paid a driver back for expenses other than by a settlement statement, with a `reimbursed_expense` per expense it covered. It records money already sent and moves none. Every write goes through `src/expenses/reimbursements.ts`.

| From | Event | To |
| --- | --- | --- |
| (none) | `POST /v1/driver-reimbursements` (`driver-settlements:write`) | Recorded |
| Recorded | `POST …/undo` `{reason}` (`driver-settlements:write`) | Undone (*terminal*) |
| Undone | `POST …/undo` | Undone, unchanged (the first reason kept) |

- **PO-I1.** An expense is on at most one payment that stands (`live`, unique index `reimbursed_expense_live`), and never both on one and on an approved statement. Recording locks the expenses in id order, as an approval does, and refuses one an approved statement counts (409 `settled`); a draft leaves out those on a payment that stands (`workOut`), and an approval works the draft out again under the same locks. The trigger `settlement_line_not_paid_outside` refuses the statement line if a server of an older version tries to write it.
- **PO-I2.** Each expense, when recorded, has a pay effect of `reimburse` and a driver, the same driver for all; its `amount` is that effect's, and the payment's is their sum. `paid_on` is not after the fleet's today nor before any of them.
- **PO-I3.** While the payment stands, its expenses refuse the changes an approved statement would (`assertNotSettled`), 409 `expense-state` naming the payment.
- **PO-I4.** Never edited or deleted. `undone_at`, `undone_by` and `undo_reason` are set together (CHECK `driver_reimbursement_undo_whole`), and with them `live` is cleared.
- **PO-I5.** It posts to the ledger only with `in_books`: on `paid_on`, out of the bank, against `driver_clearing` (accrual) and the expense's category (cash). Undoing it reverses that. Without it nothing is posted, and `driver_clearing` and its check go on counting the expenses as unsettled.
- **PO-I6.** Recording and undoing write `expense.updated` on each expense, `changed` naming `reimbursement`. An undo's reason is on the payment alone, since readers of the expense may not be allowed to see its pay.
- **PO-I7.** Recording and undoing each raise `expense.reimbursed` to the driver, once, unless the driver did it, settles through another driver, or `paid_on` is more than 30 days before the fleet's day at `created_at`.
