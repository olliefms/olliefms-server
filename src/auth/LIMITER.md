# Sign-in and unlock limit

Sign-in and unlock share one Postgres row per account. A failed password or PIN moves that row forward. A successful sign-in or unlock deletes it. The wait is capped at 15 minutes and it always ends. Per-IP and volume limits belong on the reverse proxy. The API does not read `X-Forwarded-For`.

## Row

Table `auth_failure`.

- `key` text, primary key
- `failures` integer
- `next_allowed_at` timestamptz

A known account uses `acct:` plus the user id. Username and email for that account are the same key, on `POST /v1/auth/sign-in`, `POST /v1/auth/sign-in/username`, and `POST /v1/auth/sign-in/email`.

An unknown username that matches `^[a-z0-9._-]{3,64}$` uses `name:` plus that string. An unknown email that passes the same email check better-auth uses, with no trim, uses `mail:` plus the lowercased address. The prefix keeps those rows off a real user id. There is no cap on how many unknown rows exist. The proxy is what limits how fast new keys arrive.

A username the plugin rejects before lookup, a body better-auth rejects before it checks a password, and a body that cannot be parsed do not touch a row.

## The write

One statement inserts or updates the row.

```sql
insert into auth_failure (key, failures, next_allowed_at)
values ($key, 1, now() + make_interval(secs => 1))
on conflict (key) do update set
  failures = case
    when auth_failure.next_allowed_at > now() then auth_failure.failures
    else auth_failure.failures + 1
  end,
  next_allowed_at = case
    when auth_failure.next_allowed_at > now() then auth_failure.next_allowed_at
    else now() + make_interval(secs => least(900, power(2, least(auth_failure.failures, 10))::int))
  end
```

The `on conflict` expressions see the old row. A row already inside its wait is left unchanged, so a refused request does not push the deadline out. The admit check is a separate `select next_allowed_at > now()`. Two requests that both pass that read can both check a password. Their writes then serialize, and only the first one moves the row.

The first admitted failure waits 1 second. Each later admitted failure waits `min(900, 2^(old failures))` seconds. The exponent stops at 10, so the 11th admitted failure and every one after it waits 900 seconds. The wait is never permanent.

## What counts

A wrong password on an admitted sign-in counts. A wrong PIN counts only after the device secret matches and the attempt was admitted. Both run one password or PIN hash, including an unknown username or email, so the 401 does not say whether the account exists. A locked key returns 429 and does not hash.

A successful sign-in deletes the row. A successful unlock deletes it too. A 403 for roles the user does not hold does neither, and it writes no session. A 400 or 422 does not count. The email is not trimmed before that decision, so a leading space is not this account. A direct username that fails the plugin pattern is a 401 with no hash and no row.

Unlock answers 423 for a device that is already PIN-locked before it consults this row, and that answer does not count. A wrong device secret is a 401 with one dummy PIN hash and does not count. An inactive user does not count.

## Device PIN

Five counted wrong PINs lock the device for 15 minutes. Twenty revoke it. That counter is separate from this row. The account row only decides whether the next PIN is admitted.

## Unlock and revoke

Unlock and revoke both take `SELECT FOR UPDATE` on the device row first. Unlock checks the PIN outside that transaction. Inside it, a right PIN clears the device counters, deletes the account row, and inserts the session on the same transaction with `device_session_id` already set. It then locks the device row again and, if `revoked_at` is set, rolls the insert back. Revoke sets `revoked_at` and deletes that device's sessions in the same transaction, after the same lock. A retry on a device that is already revoked still deletes the sessions.

`resolvePrincipal` reads `revoked_at` from the database on every request. It does not keep a copy on the session. `GET /v1/auth/get-session` returns the signed-out body when that read says the device is revoked.

## Enrol

Enrol does not use this row. A signed-in user can create device sessions with no per-account wait. That limit is a PM backlog item.

## better-auth

`createAuth` sets `rateLimit.enabled` to false. better-auth's router limiter is not a second budget.

## Proxy

The shipped compose file runs Caddy on the host network. The Caddyfile binds `0.0.0.0` and `::` on port 3000, and the API is bound to `127.0.0.1:13000` for that proxy. A published container port would show every client as the bridge gateway. The API does not trust a forwarded address. Stock Caddy has no rate limit. `nginx.conf.example` is an `limit_req` config, and the README shows a `caddy-ratelimit` snippet for a custom Caddy build. Per-IP limiting is not in effect until one of those is enabled and the self-hosting check shows the proxy the real client address.

There is no hop count. A no-proxy run (`npm run dev`, or `docker run --env-file .env`) has nothing in front of the API, and a leftover `TRUSTED_PROXY_HOPS` value does nothing. A hop count that used to be higher than the real number of proxies collapsed every client onto the socket peer. Behind a CDN, stock Caddy replaces an incoming `X-Forwarded-For` with the peer it accepted, so the client address cannot be recovered by counting hops. The limiter has to run on the proxy that sees the client, or that proxy has to be configured with the CDN ranges (`trusted_proxies` in Caddy, `real_ip` in nginx).
