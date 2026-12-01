# In-app per-IP rate limiter (standalone deployments)

Status: design only, except three parts. Built with the sign-in pages (#15): the
client address and proxy trust (`src/core/http/clientAddress.ts`, `TRUSTED_PROXIES`),
and the sign-in lockout requirement below. Built with dynamic client registration
(#17): the limiter itself (`src/core/http/limiter.ts`, token buckets with an
injected clock in a map of at most 10 000 keys) with only the `register` class
wired, by the registration route; it is always on, and tests inject their own. The
other classes, `RATE_LIMIT` and the boot warning are not built. Its key is the
client network (an IPv4 /24 or IPv6 /56, as the sign-in limiter's); every request
with no usable network (no socket, or a loopback client address) shares one
bucket. The per-account limiter is `src/idp/LIMITER.md`.

## Why
The per-account failure limiter (`auth_failure`, LIMITER.md) slows guessing on one
identifier. It does nothing about volume from one address, and per-IP limiting was left
to a reverse proxy that stock Caddy cannot provide. In built-in mode the server itself
exposes token, authorize, passkey, reset and device-unlock endpoints, so it needs its own.

## Placement
`src/core/http/limiter.ts`, applied by `src/app.ts` (composition root) to path patterns.
`src/idp` does not import it (boundary rule). Device unlock is a core route, so the
limiter is active in both modes; IdP paths exist only in built-in mode. better-auth's
own `rateLimit` stays disabled.

## Client address and proxy trust
- New `TRUSTED_PROXIES`: comma list of CIDRs. Default empty. No hop count (LIMITER.md).
- Client IP: start at the socket peer (`getConnInfo`). If the peer is in a trusted CIDR,
  walk `X-Forwarded-For` right to left, skipping trusted entries; the first untrusted
  entry is the client. Malformed entries stop the walk and use the last trusted hop.
- `X-Forwarded-For` from an untrusted peer is ignored.
- The shipped compose file sets `TRUSTED_PROXIES=127.0.0.1/32,::1/128` (Caddy on the host
  network replaces incoming XFF with the peer it saw).
- Boot warning when the limiter is on, `TRUSTED_PROXIES` is empty and the API binds a
  loopback address: every client would share one bucket.
- Key: the IPv4 address, or the IPv6 /56 (the sign-in limiter's network unit).

## Storage
In memory, per process: token bucket per (endpoint class, key) in a bounded LRU
(50 000 entries; least-recent eviction; idle buckets dropped on access). No database
write per request, because the limiter must be cheaper than the work it protects. A
restart resets the counters; that is accepted. A multi-instance deployment must limit at
its load balancer; a Postgres store is a later option behind the same interface.

## Limits (per key; refill per minute / burst)
| Class | Routes | Rate / burst |
|---|---|---|
| token | POST /idp/oauth2/token, /idp/oauth2/revoke | 60 / 20 |
| token-failure | token responses with invalid_client or invalid_grant | 10 / 5 |
| authorize | GET/POST /idp/oauth2/authorize, /idp/oauth2/consent | 30 / 10 |
| password | password sign-in routes | 20 / 10 |
| passkey | passkey authenticate options and verify | 20 / 10 |
| reset | one-time reset and enrol link redemption | 10 / 5 |
| unlock | POST /v1/devices/{id}/unlock | 30 / 15 |
| register | POST /idp/oauth2/register (#17) | 5 per hour / 2 |
Discovery, JWKS and userinfo are not limited (cacheable, cheap).
Overrides: `RATE_LIMIT=off` (tests, or a proxy that limits); no per-route env knobs.
Unlock: the secret is 256 bits, so this limit bounds cost, not guessing. 100 trucks
behind one yard NAT renewing hourly is about 2/min.

## Responses
429 with `Retry-After`. API routes: problem+json `rate_limited`. OAuth JSON endpoints:
`{"error":"temporarily_unavailable"}`. Authorize: an HTML error page, never a redirect
(the client and redirect_uri are not validated yet).

## Order with the per-account limiter
The per-IP check runs first, before the body is parsed, before any `auth_failure` write
and before any password hash. A per-IP 429 never charges or resets an account row. The
per-account limiter is unchanged: it counts failures; the per-IP limiter counts all
requests in its class.

## Sign-in lockout denial of service
Today one failure per 15 minutes keeps a known username (the owner) at the 900 s wait
forever, from anywhere. Per-IP limiting does not stop that slow, targeted attack.
Requirement for the sign-in pages item:
1. Key the exponential wait on (identifier, client network): /24 for IPv4, /56 for IPv6.
   An attacker's failures delay only attempts from their own network.
2. Keep a per-identifier ceiling that only slows (at most 1 attempt per 2 s) and never
   locks, as a backstop against distributed guessing.
3. Passkey sign-in never consults the password limiter (already true); the owner keeps
   a way in.
4. Break-glass: `olliefms user unlock <user>` clears the rows and writes `admin_audit`.
Network keying depends on correct proxy trust, so (1) falls back to identifier-only
keying when the address is the shared-bucket case above.
Built in #15 as stated, for the IdP sign-in page and the legacy password routes, with
IPv6 keyed on its /56, and a network on which the identifier completed a password
sign-in in the last 90 days skipping the pace (LIMITER.md states the guess budget). The
fallback applies when there is no socket or the client address is loopback. Boot warns
whenever `TRUSTED_PROXIES` is empty (the server cannot tell which address it binds
behind a container's port proxy). The shipped compose file trusts loopback and Docker's
private ranges, because the API sees the host-network Caddy through Docker's port proxy.

## Tests
Injected clock; XFF parsing table (trusted chain, spoofed XFF from an untrusted peer,
IPv6 /56); bucket refill; per-IP 429 does not touch `auth_failure`; lockout from network
A does not delay network B; `RATE_LIMIT=off` passes everything.
