# Sign-in and unlock limit

Password sign-in and device unlock do not share a row. A failed password moves the sign-in row. A failed PIN moves that device's row. A successful sign-in deletes the sign-in row. A successful unlock deletes that device's `auth_failure` row and clears the PIN counter. The wait is capped at 15 minutes and it always ends. Per-IP and volume limits belong on the reverse proxy. The API does not read `X-Forwarded-For`.

## Row

Table `auth_failure`.

- `key` text, primary key
- `failures` integer
- `next_allowed_at` timestamptz

Password sign-in keys the row on the normalized identifier that was submitted, for a real account and an unknown one alike. `POST /v1/auth/sign-in` and `POST /v1/auth/sign-in/username` use `name:` plus the username. `POST /v1/auth/sign-in/email` uses `mail:` plus the lowercased address. An email and a username still sign in to the same account. Only the limiter key changed. That split is deliberate. Reset on success is still visible to a client, because a successful sign-in deletes that identifier's row and an unknown identifier never succeeds, and that visibility was accepted. An account's email and username are separate buckets, so a guesser gets about twice the budget. That trade was accepted so the limiter does not reveal which accounts exist.

A username counts only when it matches `^[a-z0-9._-]{3,64}$`. 64 is the longest username the sign-in route and the username plugin accept. An email counts only when it passes the same email check better-auth uses, with no trim, and the lowercased address is at most 254 characters. 254 is the longest mailbox RFC 5321 allows. Anything longer is rejected with 400 before the password check, on every sign-in route. It is not keyed, and it does not write a row. The lowercased address is the rest of a counted `mail:` key. The prefix keeps a submitted identifier off a device id.

Each charge also deletes rows whose `next_allowed_at` is more than 24 hours in the past. The horizon is that long so a row still inside its wait, or only recently expired, is kept. An attacker who retries when the wait ends holds `next_allowed_at` within 15 minutes and is not pruned. One charge deletes at most 32 of those rows, oldest first, and skips a row another request already holds. It does not loop, and there is no job runner. The delete uses the index on `next_allowed_at` and `key`, so rows that share a timestamp need no separate sort. Rows newer than the horizon stay until a later charge. The proxy is still what limits how fast new keys arrive.

Unlock uses `dev:` plus the device session id stored on the device row. The spelling sent by the client is not part of the key, so two spellings of one id share a row. A password failure does not move that row, and a PIN failure does not move a sign-in row. The device PIN lockout is unchanged. Five counted wrong PINs still lock the device for 15 minutes, and twenty still revoke it.

A username the plugin rejects before lookup, a body better-auth rejects before it checks a password, an empty password, and a body that cannot be parsed do not touch a row. An unparseable body is a 400 problem.

## The write

One statement admits the attempt. It locks the existing row, and it inserts one when the key is new. A row already inside its wait is left unchanged, and the statement returns no row. A returned `failures` value is the attempt that was charged. The caller hashes only in that case. A crash after that return keeps the failure.

```sql
with previous as (
  select failures, next_allowed_at
  from auth_failure
  where key = $key
  for update
),
charged as (
  insert into auth_failure (key, failures, next_allowed_at)
  select
    $key,
    coalesce(previous.failures, 0) + 1,
    now() + make_interval(secs => least(900, power(2, least(coalesce(previous.failures, 0), 10))::int))
  from (select 1) as one
  left join previous on true
  where previous.failures is null or previous.next_allowed_at <= now()
  on conflict (key) do update set
    failures = auth_failure.failures + 1,
    next_allowed_at = now() + make_interval(secs => least(
      900,
      power(2, least(auth_failure.failures, 10))::int
    ))
  where auth_failure.next_allowed_at <= now()
  returning failures
)
select charged.failures, previous.failures, previous.next_allowed_at
from charged
left join previous on true
```

The first admitted failure waits 1 second, because `2^0` is 1. Each later admitted failure waits `min(900, 2^(old failures))` seconds. The exponent stops at 10, so the 11th admitted failure and every one after it waits 900 seconds. The wait is never permanent. A refused request does not push the deadline out. Two requests serialize on the row. Only the one that gets `failures` back checks a password or a PIN.

## What counts

An admitted sign-in charges that identifier's row before the password hash. A wrong password leaves the charge. An unknown username or email still runs one hash, so the 401 does not say whether the account exists. Forwarded `sign-in/username` also runs one hash when the account has no password and the submitted password is non-empty. The username plugin would otherwise return 401 without that work, and a wrong password runs one verify, so the three paths do the same amount of password work. An empty password is rejected with 400 before a charge or a hash, on forwarded `sign-in/username` and forwarded `sign-in/email`, matching the direct route. A correct password deletes that same row after the session is stored. It does not delete the account's other identifier. A 403 for an empty scope list, or for scopes the user does not hold, puts the row back to the state from before that charge, and it writes no session. A forwarded sign-in that is neither a success nor a 401 does that same undo. A direct username that fails the plugin pattern is a 401 with no hash and no row. The email is not trimmed before that decision, so a leading space is not this address.

An admitted unlock charges the `dev:` row in the same transaction that increments the device PIN counter. That transaction commits before the PIN hash. A wrong PIN leaves both. A correct PIN deletes the `dev:` row for the stored device session id and clears the device counter inside the session transaction.

A 429 does not hash. Unlock answers 423 for a device that is already PIN-locked before it consults the `dev:` row, and that answer does not count. A wrong device secret is a 401 with one dummy PIN hash and does not count. An inactive user does not count.

## Device PIN

Five counted wrong PINs lock the device for 15 minutes. The lock is written in the charge transaction, so a crash after that count still leaves the device locked. A correct PIN on that attempt clears the lock when it clears the counter. Twenty counted wrong PINs revoke the device. The revoke is written after the compare says the PIN is wrong. If a crash lands between that count and the revoke, the next unlock revokes the device and does not compare another PIN. That request sets `revoked_at` and deletes the device's sessions before it charges the `dev:` row, so a row still inside its wait cannot answer 429 and leave the old session working. It does not add another failure.

The PIN counter is separate from the `dev:` row. That row only decides whether the next PIN is admitted.

## Unlock and revoke

Prune does not run inside the admit transaction. It deletes expired rows first, and that statement ends before the device row is locked. The admit transaction takes `SELECT FOR UPDATE` on the device row, then locks the one `dev:` row, charges it, increments `pin_failures`, and commits before the PIN compare. A correct PIN takes the device lock again and then deletes that same `dev:` row. It clears the device counters and inserts the session on that later transaction with `device_session_id` already set. It then locks the device row again and, if `revoked_at` is set, rolls the insert back. Revoke takes the device lock first, then sets `revoked_at` and deletes that device's sessions in the same transaction. A retry on a device that is already revoked still deletes the sessions. Sign-in does not lock a device row. It prunes and then locks its own key. Two unlocks cannot each hold an expired key the other still needs.

`resolvePrincipal` reads `revoked_at` from the database on every request. It does not keep a copy on the session. `GET /v1/auth/get-session` returns the signed-out body when that read says the device is revoked.

## Enrol

Enrol does not use this row. A signed-in user can create device sessions with no per-account wait. That limit is a PM backlog item.

## Local password sign-in

`AUTH_LOCAL_SIGNIN=false` refuses `POST /v1/auth/sign-in`, `POST /v1/auth/sign-in/username`, and `POST /v1/auth/sign-in/email` before any limiter write. The status is 403. The problem type is `https://olliefms.org/problems/local-sign-in-disabled`. The same body is returned for a correct password and a wrong one. A direct sign-in body that fails schema validation still returns that validation error, and it is not charged. Passkey routes are not affected. The default is true.

## better-auth

`createAuth` sets `rateLimit.enabled` to false. better-auth's router limiter is not a second budget.

## Proxy

The shipped compose file runs Caddy on the host network. The Caddyfile binds `0.0.0.0` and `::` on port 3000, and the API is bound to `127.0.0.1:13000` for that proxy. A published container port would show every client as the bridge gateway. The API does not trust a forwarded address. Stock Caddy has no rate limit. `nginx.conf.example` is an `limit_req` config, and the README shows a `caddy-ratelimit` snippet for a custom Caddy build. Per-IP limiting is not in effect until one of those is enabled and the self-hosting check shows the proxy the real client address.

There is no hop count. A no-proxy run (`npm run dev`, or `docker run --env-file .env`) has nothing in front of the API, and a leftover `TRUSTED_PROXY_HOPS` value does nothing. A hop count that used to be higher than the real number of proxies collapsed every client onto the socket peer. Behind a CDN, stock Caddy replaces an incoming `X-Forwarded-For` with the peer it accepted, so the client address cannot be recovered by counting hops. The limiter has to run on the proxy that sees the client, or that proxy has to be configured with the CDN ranges (`trusted_proxies` in Caddy, `real_ip` in nginx).
