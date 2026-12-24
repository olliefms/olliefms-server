# In-app per-network rate limiter

Status: built. The client address and proxy trust (`src/core/http/clientAddress.ts`,
`TRUSTED_PROXIES`) and the sign-in lockout requirement below came with the sign-in pages
(#15); the limiter itself, with only the `register` class, came with dynamic client
registration (#17); every other class, `RATE_LIMIT`, the boot and runtime warnings came
with #20. The per-account limiter is `src/idp/LIMITER.md`.

## Why
The per-account failure limiter (`auth_failure`, LIMITER.md) slows guessing on one
identifier. It does nothing about volume from one network, and per-IP limiting was left
to a reverse proxy that stock Caddy cannot provide. In built-in mode the server itself
exposes token, authorize, sign-in, passkey, link and device-unlock endpoints, so it needs
its own. The proxy is still the place for general volume and for multi-instance
deployments.

## Placement
`src/core/http/limiter.ts` (the buckets), applied only by `mountRateLimits` in
`src/app.ts`, the composition root. Each route is declared either by the core
(`CORE_LIMITED_ROUTES` in `src/app.ts`: device unlock and pairing, the public tracking page and
JSON, and the tracking page's sign-ups (`tracking-signup`, a burst of 5 then 10 an hour),
both modes) or by the built-in
identity provider (`BuiltinAccounts.limitedRoutes`, built in `src/idp/limits.ts`, built-in
mode only). `src/idp` names `LimitClass` and `LimitedRoute` only through
`src/core/auth/public.ts` and never imports `limiter.ts`. better-auth's own `rateLimit`
stays disabled.

`mountRateLimits` runs right after the retired paths: after CORS, so a 429 carries CORS
headers (`Retry-After` is exposed), and before every body limit (the unlock and `/v1`
caps, and the module's 64 KiB `/idp/*` cap) and before the credential resolver. A
refused request reads no body and verifies no credential. Each route is registered with
`app.on(method, path)` using the module's own path constants, so the router matches it
exactly as it matches the handler, HEAD through GET.

## Client address and proxy trust
- `TRUSTED_PROXIES`: comma list of addresses and CIDR blocks, or `gateway`
  (the container network's IPv4 gateway, read from `/proc/net/route` at boot). Default empty. No hop count.
- Client address: start at the socket peer (`getConnInfo`). If the peer is trusted, walk
  `X-Forwarded-For` right to left, skipping trusted entries; the first untrusted entry is
  the client. A malformed entry stops the walk at the last trusted hop.
- `X-Forwarded-For` from an untrusted peer is ignored.
- `TRUSTED_PROXY_SECRET` (optional): an address says which host a request came from, not
  which program. With it set, a trusted peer's `X-Forwarded-For` is read only when the
  request also carries the secret in `X-OllieFMS-Proxy-Secret` (compared in constant
  time); otherwise the peer itself is the client, as for an untrusted one, and the server
  warns once. The shipped Caddyfile sends it and replaces a client's own copy. Unset, the
  address alone is trusted, and boot says so.
- Key: the client network, the IPv4 /24 or the IPv6 /56 (a Tailscale IPv6 address
  alone, or a whole tailnet would be one network), the same unit as the sign-in
  limiter's. One key function serves every limiter.
- No usable address (no socket, so an in-process request, or a loopback client): every
  such request shares **one bucket per class**. This is deliberate (fail closed). The
  shipped compose file never produces it for a remote client: it trusts loopback and its
  gateway, and Caddy replaces `X-Forwarded-For`. Its cost: a deployment that misconfigures
  `TRUSTED_PROXIES` gets one instance-wide bucket per class, which any stranger can empty
  (sign-in: a burst of 10 then 20 a minute; unlock and the tracking page: a burst of 30
  then 60 a minute;
  passkeys included). `RATE_LIMIT=off` or correct
  `TRUSTED_PROXIES` is the fix.
- Over-broad trust is worse: a trusted peer the attacker can reach lets them name any
  address per request, which bypasses the limits with fresh buckets and lets them drain a
  victim network's bucket (say the yard NAT's unlock bucket). Never trust a range
  untrusted clients connect from. The in-app limiter is only as good as `TRUSTED_PROXIES`.

## Storage
In memory, per process: a token bucket per (class, key), refilled continuously at its
rate, starting full at its burst, in one `Map` of at most 50 000 entries across every
class (about 200 bytes each, so about 10 MB at worst). Least recently used is evicted
first, by delete-and-set on every take. An evicted bucket comes back full, so eviction
only ever helps its owner: an attacker cannot hurt a victim by evicting the victim's
bucket, and can reset their own only by flooding 50 000 other networks, which already
gives fresh buckets. The clock is `performance.now()`: monotonic, process-local like the
buckets, never stepped by NTP; elapsed time is floored at 0.

No database write per request: the limiter must be cheaper than the work it protects. A
restart empties every bucket, so a crash loop or deploy resets them. N instances behind a
round-robin balancer allow up to N times every limit, and sticky balancing gives
per-instance limits that vary: a multi-instance deployment must limit at its load
balancer and can set `RATE_LIMIT=off`, or set `RATE_LIMIT_STORE=postgres`: the same token
buckets behind the same `take`/`peek` interface (`Limiter`), kept in the unlogged
`rate_limit_bucket` table (src/core/http/pgLimiter.ts). One statement per limited request
locks the bucket's row, refills it on the database clock and spends a token; two requests
that make a new bucket at the same instant may both pass. A row expires once its bucket
would be full again, and every 500 takes a process deletes up to a thousand expired rows.
Since the tenant-aware core every bucket key starts with the tenant
(`bucketKey`), in either store. The sign-in limiter and the registration caps are in Postgres and
stay cross-instance.

## Limits (per network; tokens per window, burst)
| Class | Routes | Rate | Burst | Refusal |
|---|---|---|---|---|
| token | POST /idp/oauth2/token, POST /idp/oauth2/revoke | 60/min | 20 | OAuth JSON |
| token-failure | the same two: checked before, charged after a 400 or 401 whose `error` is `invalid_client` or `invalid_grant` | 20/min | 10 | OAuth JSON |
| authorize | GET /idp/oauth2/authorize, GET /idp/sign-in, GET and POST /idp/consent | 60/min | 30 | HTML page |
| sign-in | POST /idp/sign-in (password and passkey verify) | 20/min | 10 | HTML page |
| passkey | POST /idp/sign-in/passkey-options | 20/min | 10 | page JSON |
| reset | POST /idp/account/reset and /idp/account/enrol | 20/min | 10 | HTML page |
| reset | POST /idp/account/reset/account and /idp/account/enrol/options (same bucket) | | | page JSON |
| unlock | POST /v1/devices/{id}/unlock (core, both modes) | 60/min | 30 | problem+json |
| pair | POST /v1/devices/pair (core, both modes) | 10/min | 10 | problem+json |
| register | POST /idp/oauth2/register (`IDP_DCR=on` only) | 5/h | 2 | OAuth JSON |

Per signed-in caller, not per network (`mountWriteLimit` in `src/app.ts`):

| Class | Routes | Rate | Burst | Refusal |
|---|---|---|---|---|
| write | every `/v1` request but GET, HEAD and OPTIONS, by a person or a truck device | 300/min | 150 | problem+json |
| write-demo | the same by anyone in a demo company ([its code is as good as public](demo-company.md)) | 30/min | 60 | problem+json |
| read-demo | GET and HEAD by anyone signed in there, a stream when it opens | 120/min | 120 | problem+json |
| write-visitor | writes by one person or tablet in [a demo a visitor started](demo-company.md) | 60/min | 60 | problem+json |
| write-visitor-company | all writes in such a demo together | 1200/h | 600 | problem+json |
| read-visitor | GET and HEAD by one person or tablet there | 600/min | 600 | problem+json |
| read-visitor-company | all GET and HEAD in such a demo together | 1500/min | 1500 | problem+json |
| demo-start | POST /idp/demo/start, only with `DEMO_VISITOR_URL` | 12/h | 8 | HTML page |
| write-service | the same by a service account | 1200/min | 600 | problem+json |

The key is the tenant and the principal id. These run after the resolver, which says who
the caller is, and before the handler or the caller's authority check takes a lock: most writes wait on the fleet's one
write lock (`FLEET_WRITE_LOCK`), and one caller sending them without end would make every
other writer queue behind them. A replay under an Idempotency-Key spends too. What a
caller may do inside that budget is bounded where it costs others: check calls (10 on a
trip every 10 minutes), positions (`POSITION_MIN_INTERVAL_SECONDS`,
`POSITION_HOURLY_LIMIT`), defects and scale tickets by a driver or device
(30 an hour each), a stop's late notice (repeated at most hourly), test deliveries (one
waiting per webhook) and the delivery lane (two jobs at a time per webhook, three per
owner). Those hold with `RATE_LIMIT=off`.

Not limited: discovery, JWKS, userinfo, end-session and its confirmation, `/idp/denied`,
`/idp/error`, the link pages' GETs, `/idp/account/done` and the assets: cheap (the company's name,
logo and color on a page, and `GET /v1/brand`, are read at most every 5 seconds), cacheable, or taking no
guessable input.

Password and passkey sign-in share one `sign-in` class: the method is a form field, and
reading the body in the limiter would be an unbounded read before the body limit. Two
buckets would buy nothing against an attacker, who can drain both.

Sizing. An office NAT with 20 dispatchers signing in at shift start makes about 100
`authorize` hits and 20 sign-in posts in two minutes: burst 30 plus 60/min, and 10 plus
20/min, cover them. Access tokens last 15 minutes, so 20 users refresh about 1.3 times a
minute; a multi-tab race of 3 to 5 `invalid_grant`s fits `token-failure`'s burst, and 20
expired refresh tokens on a Monday morning are absorbed in about a minute. A service that
fetches a token per API call will reach 60/min: cache tokens until `exp`. 100 trucks
behind one yard NAT renewing at once clear in about 70 seconds; device clients must
honour `Retry-After`. Unlock and link secrets are 256 bits, so those limits bound cost,
not guessing.

## Spending
- A page post (POST /idp/sign-in, passkey options, POST /idp/consent and the four link
  posts) spends a token only when its `Origin` is the issuer's origin: the same check its
  handler makes first, refusing with 403 before reading the body. A hostile page a user
  visits cannot spend that user's network budget with cross-site form posts; a forged
  `Origin` outside a browser is charged. Registration spends only for a JSON body, which
  the route refuses otherwise.
- Token, revoke, unlock and pair refuse, in their handlers and before any work, an `Origin` a
  hostile browser page could send: an http or https origin that is neither the issuer's
  (or the server's) nor listed in `CORS_ORIGINS`, or `null` (sandboxed frames, data: and
  file: pages), and also a repeated, comma-joined or unparsable value (`foreignOrigin` in
  `src/http/cors.ts`). Token and revoke answer OAuth `invalid_request`, unlock and pair 403
  `forbidden` (also with `RATE_LIMIT=off`), and such a request spends nothing in any class.
  Allowed, and charged as usual: no `Origin` (server and device clients), and any other
  well-formed scheme origin, which is a hybrid app's webview (`capacitor://localhost`,
  `ionic://localhost`, `tauri://localhost`): no web page can send it and no `CORS_ORIGINS`
  can list it. A non-browser attacker can omit `Origin` anyway, so the rule is about pages.
  A webview loading the app from local files sends `null` and is refused: serve the app
  from an https origin listed in `CORS_ORIGINS`, or from an app scheme. A browser always sends `Origin` on a cross-site
  POST, `no-cors` fetches and forms included, so a hostile page cannot spend its
  visitors' `token`, `token-failure` or `unlock` budget.
- The authorize pages (GET authorize, sign-in and consent) refuse, with the `forbidden`
  page and before any work, a request another site's page made without navigating to it:
  `Sec-Fetch-Site: cross-site` with a `Sec-Fetch-Mode` other than `navigate` or a
  `Sec-Fetch-Dest` other than `document` (an image, script, fetch or frame), and any
  request with `Sec-Purpose: prefetch` or `prerender` from anywhere, so speculation rules
  cannot drain the bucket (`unwantedPageFetch` in `src/idp/csrf.ts`); it spends nothing.
  Framing loses nothing that worked: the pages forbid it, and the SameSite=Lax IdP cookie
  is never sent to a cross-site frame, so a hidden iframe doing silent renewal
  (`prompt=none`) never had a session; it now gets the forbidden page instead of
  `login_required`. A top-level navigation from another site (a client's
  redirect) spends as usual, and so does a request from a browser that sends no Fetch
  Metadata.
- Every other request spends. What remains, and is accepted: a hostile page can still
  spend `authorize` tokens by navigating its visitor's top-level window (each navigation
  leaves the page, so it cannot loop), and an old browser without Fetch Metadata can be
  made to spend them with images. A sender on the network itself, or one stuck client
  there, can keep any class of its own network empty for as long as it keeps sending:
  one request per refill interval (one second for `token`, `authorize` and `unlock`,
  three for `token-failure` and `sign-in`) holds a drained bucket at empty. That is the
  price of keying by network; a fleet's devices must back off on errors, and an operator
  finds the sender from the first-refusal log line.
- Token-failure: before a token or revoke request, `peek` the network's failure bucket
  (spending nothing); when it is empty, refuse. After the answer, charge one failure token
  when the answer is a 400 or 401 JSON body with `invalid_client` or `invalid_grant`
  (`tokenFailure` in `src/idp/limits.ts`; RFC 7009 revoke answers 200 for an unknown
  token, so only `invalid_client` counts there). Not counted: `invalid_request`,
  `invalid_target`, `unauthorized_client`, 5xx, and the limiter's own 429. A request spends
  at most one token in its class and one in `token-failure`; a refused one spends nothing
  more. Concurrent in-flight failures can slip past the check before any is charged; they
  are still bounded by `token`'s bucket, so under concurrency the effective failure rate
  is the `token` rate (60 a minute, burst 20), not `token-failure`'s. The bucket never
  goes below empty, so an honest client never waits longer after a race.

## Responses
Always 429, `Retry-After` (whole seconds, at least 1) and `Cache-Control: no-store`, set
by the core on a new response.
- OAuth JSON (token, revoke, register): `{"error":"temporarily_unavailable"}`. Never a
  redirect.
- HTML page (authorize, the sign-in and consent pages, the sign-in post, the reset and
  enrol posts): the error page `rate_limited`, "Too many requests came from your network.
  Wait a minute and try again." Never a redirect: on authorize the client and redirect URI
  are not validated yet. Not logged and given no reference.
- Page JSON (passkey options, reset/account, enrol/options): `{"error":"rate_limited"}`.
  The page scripts say "Too many requests from your network. Wait a minute and try again."
- API (unlock): problem+json `https://olliefms.org/problems/too-many-requests` (kebab-case
  like every other problem slug), declared in OpenAPI.

Logging: no line per refusal. One line per class per process, on its first refusal ("rate
limit: first refusal in class unlock; later ones are not logged"), so an operator learns
when legitimate users reach a limit.

## RATE_LIMIT
Exactly `on` or `off`; unset or empty is `on`; anything else fails boot. Valid in both
modes; in external mode it governs unlock alone. `off` mounts no class at all, `register`
included, whatever limiter a test passes. It does not touch the sign-in limiter
(`auth_failure`, pace, known networks), the registration database caps (30 an hour, 1000
live) or the body limits. Set it off only when the reverse proxy or load balancer limits
every route in the table, or across several instances.

## Warnings
At boot (`limitWarnings` in `src/core/http/clientAddress.ts`, one function for both
limiters):
1. `TRUSTED_PROXIES` empty, in built-in mode or with `RATE_LIMIT=on`: one warning naming
   what applies (the sign-in limiter keys on the identifier alone behind a loopback proxy;
   every client shares one bucket per class).
2. `RATE_LIMIT=off`: one line saying the reverse proxy must limit these routes.
3. An entry with prefix 0 (`0.0.0.0/0`, `::/0`): every peer may name any client.

The server cannot tell what address it binds behind a container's port proxy, so it does
not warn about that. At runtime, once per process each: a loopback peer that is not
trusted sending `X-Forwarded-For` (a local proxy nobody listed: every client shares the
bucket), a private-range peer that is not trusted sending it, and a trusted peer sending a
hop that is not an address.

## Order with the per-account limiter
The per-network check runs before the handler: before the Origin and CSRF checks (except
that a page post failing Origin is uncharged), the form parse, the sign-in charge, the
password hash and the known-network write. A per-network 429 therefore never creates,
charges, resets or undoes an `auth_failure` row or a pace row and writes no
`auth_known_network` row. The per-account limiter is unchanged: it counts failures; the
per-network limiter counts every request in its class, so the per-account 429 also spends
a `sign-in` token.

## Sign-in lockout denial of service
Before #15 one failure per 15 minutes kept a known username (the owner) at the 900 s wait
forever, from anywhere. Per-network limiting does not stop that slow, targeted attack.
Requirement for the sign-in pages item:
1. Key the exponential wait on (identifier, client network): /24 for IPv4, /56 for IPv6.
   An attacker's failures delay only attempts from their own network.
2. Keep a per-identifier ceiling that only slows (at most 1 attempt per 2 s) and never
   locks, as a backstop against distributed guessing.
3. Passkey sign-in never consults the password limiter (already true); the owner keeps
   a way in.
4. Break-glass: `olliefms user unlock <user>` clears the rows and writes `admin_audit`.
Network keying depends on correct proxy trust, so (1) falls back to identifier-only
keying when there is no usable address.
Built in #15 as stated, with IPv6 keyed on its /56, and a network on which the identifier
completed a password sign-in in the last 90 days skipping the pace (LIMITER.md states the
guess budget). The fallback applies when there is no socket or the client address is
loopback. The shipped compose file trusts loopback and its network's gateway, because the
API sees the host-network Caddy through Docker's port proxy.

## Tests
`test/unit/limiter.test.ts` (each class's numbers, refill and exact `Retry-After`, `peek`,
clock steps, the bound, the shared key, the monotonic default), `test/unit/
limited-routes.test.ts` (the class table, no route twice, every path mounted, the Origin
rule, the failure predicate), `test/unit/limit-warnings.test.ts`,
`test/integration/rate-limits.test.ts` (unlock in both modes, before the body, off, the
default, logging) and `test/idp/rate-limits.test.ts` (every IdP class's refusal, keys,
spending, token-failure, the per-account limiter untouched, off). Each drains a bucket
through an injected limiter with an injected clock: no sleeps.
