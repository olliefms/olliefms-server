# Sign-in and unlock limiter

Sign-in and unlock share one failure budget. The budget is there to stop password and PIN guessing, and to stop one caller from pinning the CPU or the database pool. A success gives its slots back. A guess that fails keeps them. Work that is only in flight is a separate cap, and a refund does not release that cap.

## Identity

One account has one identifier key, whether the client sent the username or the email. A well-formed username or email is looked up first. A row that exists uses `acct:` plus that user's id. A well-formed value that matches no row uses `miss:` plus a hash of the spelling. The hash cannot equal a user id, so an unknown or mistyped value cannot spend a real account's slots. Malformed values, including a username the plugin would reject before lookup, take no identifier slot. They only take the address slot.

The same spelling gets the same limits either way, so the status sequence for one spelling does not say whether an account exists. Two spellings share a budget only when the lookup says they are the same account.

## Address

`TRUSTED_PROXY_HOPS=0` uses the socket peer and ignores `X-Forwarded-For`. At `N`, the key is the Nth entry from the right. A shorter header falls back to the socket peer. Entries further left are whatever the client sent.

IPv4 keeps the full address. IPv6 uses the `/64` prefix, because one network hands out the whole prefix. An IPv4-mapped address (`::ffff:a.b.c.d`, including the hex form) uses the IPv4 address. A value that is not an address shares one `invalid` key, so it cannot open a new key per request.

## What counts

Each scope, `sign-in` or `unlock`, has three buckets over 15 minutes.

- Address, 30 failures.
- Address plus identifier, 10 failures.
- Identifier from every address, 100 failures.

The address bucket is counted first. A full address bucket does not open identifier keys.

Sign-in counts all three before the password check when the identifier is well formed. A correct password gives every slot from that request back, including a correct password whose requested roles are refused. A wrong password keeps them. The role check happens before a session row is inserted, so a 403 leaves no session.

Unlock counts the address bucket before any bcrypt and before the device lookup. The device buckets are counted only after the device secret matches. A wrong secret keeps the address slot, runs one dummy bcrypt, and does not touch the device buckets, so someone who knows the device session id but not the secret cannot lock the owner out. A wrong PIN keeps the slots it counted. A locked device (423) gives them back, because the PIN was not read. A successful unlock gives them back.

A request that is refused because a bucket is already full gives back only the slots that same request just took.

## In-flight work

Failure slots are not a cap on work that is still running. A refund brings a slot back while the request may still hold a database connection or a bcrypt call. The pool max is 10 and `pg` waits forever for a connection, so auth work has its own caps.

At most 4 sign-in or unlock attempts may hash or hold the auth query at once. At most 1 unlock per device session may hold the row lock, with at most 64 waiting behind it. A device id that is not already tracked is refused when 256 devices are in flight. Past these caps the request is 429 and its failure slots are given back. The caps are released when the attempt finishes, not when a bucket is refunded.

## Store

`MemoryHotState` keeps at most 10,000 keys. Expired windows are dropped first. A new key at the cap is refused and the map does not grow. A key that is already stored still counts. The refusal is a 429.

## better-auth

better-auth enables its own router limiter when `NODE_ENV` is `production`, unless `rateLimit.enabled` is set on `betterAuth()`. That flag is not the `rateLimit` object inside the api-key plugin. The router limiter allows 3 requests per 10 seconds on `/sign-in`, successes included, and it does not see the socket. With hop count 0 it falls back to one shared bucket. Its 429 is not a successful sign-in, so our failure budget would keep it.

`createAuth` sets `rateLimit.enabled` to false. Our buckets are the only sign-in limit.

## Deployment

The compose stack puts Caddy in front of the API and publishes only the proxy. Caddy sets `X-Forwarded-For`, and the stack sets `TRUSTED_PROXY_HOPS=1`. Any other deployment needs a proxy that appends the client address and a hop count equal to the number of those proxies. Hop count 0 is for a client that connects directly. That client can write the header, so the header is ignored.
