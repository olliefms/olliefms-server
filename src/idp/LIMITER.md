# Sign-in limit

Password sign-in has a limit per identifier and client network. A failed password moves that network's row for the identifier, and a successful sign-in deletes it. The wait is capped at 15 minutes and it always ends. Failures from one network never delay another network beyond a 2-second pace per identifier, so a stranger guessing at the owner's name cannot lock the owner out. Per-IP and volume limits belong on the reverse proxy (`docs/design/rate-limiter.md` is a design, not built). The API reads `X-Forwarded-For` only from a peer in `TRUSTED_PROXIES`.

The same limit covers the IdP sign-in page's password form (`POST /idp/sign-in`) and the legacy password routes (`POST /v1/auth/sign-in`, forwarded `sign-in/username` and `sign-in/email`). Passkey sign-in, at the IdP page or the legacy routes, never reads or writes a row: the owner always keeps a way in.

Device unlock (`POST /v1/devices/{id}/unlock`) has no row here, no counter and no lockout. Its secret is 256 random bits, so guessing it is not a threat, and a wrong one is answered like an unknown device. It sits behind the proxy's per-IP limit like any other route. Disable or revoke a device to cut it off. The PIN limiter's `dev:` rows were deleted by migration `0021` with the device sessions they counted for.

The IdP page lowercases the username before the limiter key and the lookup, as the username plugin normalises it (`Dana` is `dana`). The legacy routes are unchanged: the plugin's validator refuses a username that is not lowercase before any lookup, and that body is not charged.

## Row

Table `auth_failure`.

- `key` text, primary key
- `failures` integer
- `next_allowed_at` timestamptz

The identifier is the normalized one that was submitted, for a real account and an unknown one alike. `POST /v1/auth/sign-in` and `POST /v1/auth/sign-in/username` use `name:` plus the username. `POST /v1/auth/sign-in/email` uses `mail:` plus the lowercased address. An email and a username still sign in to the same account. Only the limiter key changed. That split is deliberate. Reset on success is still visible to a client, because a successful sign-in deletes that identifier's row and an unknown identifier never succeeds, and that visibility was accepted. An account's email and username are separate buckets, so a guesser gets about twice the budget. That trade was accepted so the limiter does not reveal which accounts exist.

A username counts only when it matches `^[a-z0-9._-]{3,64}$`. 64 is the longest username the sign-in route and the username plugin accept. An email counts only when it passes the same email check better-auth uses, with no trim, and the lowercased address is at most 254 characters. 254 is the longest mailbox RFC 5321 allows. Anything longer is rejected with 400 before the password check, on every sign-in route. It is not keyed, and it does not write a row. The lowercased address is the rest of a counted `mail:` key.

Each charge also deletes rows whose `next_allowed_at` is more than 24 hours in the past. The horizon is that long so a row still inside its wait, or only recently expired, is kept. An attacker who retries when the wait ends holds `next_allowed_at` within 15 minutes and is not pruned. One charge deletes at most 32 of those rows, oldest first, and skips a row another request already holds. It does not loop, and there is no job runner. The delete uses the index on `next_allowed_at` and `key`, so rows that share a timestamp need no separate sort. Rows newer than the horizon stay until a later charge. The proxy is still what limits how fast new keys arrive.

A username the plugin rejects before lookup, a body better-auth rejects before it checks a password, an empty password, and a body that cannot be parsed do not touch a row. An unparseable body is a 400 problem. Before any limiter write, a forwarded request is refused, uncharged, wherever the library would refuse it ahead of the password check (`src/idp/forwardedChecks.ts`), with the library's own answer:

- a media type the route does not take (`sign-in/username`: `application/json` only; `sign-in/email`: `application/json` or `application/x-www-form-urlencoded`): forwarded unparsed, and the library answers 415;
- with a Cookie header, an Origin (else Referer) that is missing, `null` or not a trusted origin (403 `MISSING_OR_NULL_ORIGIN` or `INVALID_ORIGIN`);
- a `callbackURL`, in the body or the query, that is not a trusted origin or a relative path (403 `INVALID_CALLBACK_URL`);
- on `sign-in/email` without a Cookie: Fetch Metadata saying cross-site navigation (403 `CROSS_SITE_NAVIGATION_LOGIN_BLOCKED`), and any other Fetch Metadata, Origin or Referer that fails the origin rule.

These honour the library's own switches as it does (off in a test environment, or with `disableOriginCheck` / `disableCSRFCheck`). Then the body is checked against the library's schema for that route (field names and types: `rememberMe` a boolean, `callbackURL` a string), its username validator, its address check and its password maximum (128); one that fails is forwarded as it is, uncharged, and the library refuses it before any password work. A body that passes is forwarded rebuilt from the checked fields only, in the media type it arrived in (a form stays a form; no content type is converted), so the library never acts on a field that was not checked. No other forwarded route's body is rewritten, except that `passkey/verify-registration` loses `createSession`.

## Client network

`src/core/http/clientAddress.ts` finds the client address. The socket peer is the client unless it is in `TRUSTED_PROXIES` (a comma list of addresses and CIDR blocks, default empty). From a trusted peer, `X-Forwarded-For` is walked right to left: trusted entries are skipped and the first untrusted one is the client; a malformed entry stops the walk at the last trusted hop. From any other peer `X-Forwarded-For` is ignored, whatever it says. The network is the address's /24 for IPv4 and its /56 for IPv6: the smallest prefix providers commonly delegate to one customer, who could otherwise move between 256 /64s at will. A hop may carry a port (`203.0.113.9:443`, `[2001:db8::1]:443`). IPv4 written as IPv6 (mapped, `::ffff:203.0.113.9` or `::ffff:cb00:7109`, or the old IPv4-compatible `::203.0.113.9`) is its IPv4 address, so a mapped loopback is loopback.

There is no usable address when the request has no socket (an in-process request) or the address is loopback: a local proxy the server was not told to trust, which every client would share, or a local development run. Then the limiter keys on the identifier alone, exactly as before network keys.

Boot warns when `TRUSTED_PROXIES` is empty: then `X-Forwarded-For` is ignored, and behind a proxy on loopback the limiter keys on the identifier alone. Proxy trust that is wrong otherwise fails silently, so the server also warns, once per process, when a peer on a private or link-local range that is not trusted sends `X-Forwarded-For` (most likely a proxy nobody listed), and when a trusted peer sends a hop that is not an address. The shipped compose file trusts loopback and its own network's gateway only: the API sees the shipped Caddy through Docker's port proxy, as that gateway.

## Keys

With a network, one password attempt is counted in two rows:

- the failure row `name:<username> net:<network>` (or `mail:<email> net:<network>`): the exponential wait below;
- the pace row `pace:name:<username>` (or `pace:mail:<email>`): at most one admitted attempt per 2 seconds for the identifier, from every network together. It slows and never locks: an attempt it refuses changes no row, and the next one 2 seconds later is admitted.

The failure row is charged first. An attempt its own network's wait refuses never touches the pace row, so a locked-out network cannot use up the identifier's pace. When the pace refuses an attempt the failure row admitted, the failure row is put back (`undoCharge`) and the answer is 429. Without a network there is no pace row: the identifier's own row is the exponential wait, as it always was.

A network on which the identifier completed a **password** sign-in in the last 90 days is a known network: an attempt from it neither checks nor takes the pace row, and stays under its own failure row (the exponential wait). Known networks are rows of `auth_known_network`, keyed like the failure rows (`name:<username> net:<network>`), with the user id and the time of the last password sign-in from it. A password success with a network writes or refreshes the row; each such write also deletes at most 32 rows older than 90 days (`skip locked`), and a row older than that no longer counts even before it is pruned. Passkey sign-ins and sign-ins without a network write none. A change of the user's username or email, by any path, deletes the user's rows (a trigger, migration `0026`): the new identifier has signed in from nowhere. `revokeUserCredentials` (`user password set`, `user disable`, `user sessions revoke`, a principal disable) deletes the user's rows; `olliefms user unlock` keeps them.

A success deletes the failure row it was counted in and the identifier's pace row, not other networks' rows (a guesser never succeeds, so lifting the pace on a success only spares the owner). Every other outcome after a charge that is not a wrong password (a 401) puts the pace row back to its state before the charge, at the IdP page, the direct route and the forwarded routes alike. The failure row then depends on the answer. A 4xx (a 403 for scopes, any refusal of the library's that is not mirrored above) keeps the charge on the attempt's own network row: a network that keeps sending refused attempts backs off like one guessing, and once it is waiting its attempts are refused by its own row and never touch the pace. That is the backstop for a refusal nobody mirrored: while such an attempt is in flight it holds the pace, but only once per wait of its network. A 5xx or an error (the server's fault) puts the failure row back too. Without a network (identifier-only keying) the rule from before network keys holds: any outcome that is neither a success nor a 401 puts the identifier's row back. A restore matches a row only while it is still exactly what that charge wrote (its count and its deadline to the microsecond), so it never undoes a later attempt's charge.

Known networks leak a little: from a network an identifier has signed in from, a second attempt within 2 seconds of another attempt on that identifier is not refused by the pace, where it would be from any other network, so an attacker on that very network can tell that the identifier is a real account that signed in from there. Only someone sharing that /24 or /56 can observe it.

## Guess budget

Per identifier (`name:<username>` or `mail:<email>`) and network, the exponential wait admits 11 attempts in the first 1,023 seconds (waits 1, 2, 4 … 512 s) and then one every 900 seconds: about 105 in the first day, 96 a day after that. A row is pruned only 24 hours after its wait ends, so stopping and starting again does not buy a new burst sooner.

Per identifier across every network, the pace admits one attempt every 2 seconds: at most 43,200 a day from networks that are not known. Each known network (one where the account's owner signed in with a password in the last 90 days, so a guesser shares it only by sharing that /24 or /56) adds its own exponential budget, about 105 a day. Without a usable client address (no socket or loopback, so only from the host itself) the identifier's own row adds about 105 a day.

Per account, the username and the email are separate identifiers with separate paces: at most about 86,400 guesses a day in all, plus about 105 a day per known network of each identifier. All password routes (the IdP page, `POST /v1/auth/sign-in`, forwarded `sign-in/username` and `sign-in/email`) share these rows. A password guessed at that rate still has to be guessed: these numbers are the ceiling the limiter allows, not what it expects.

What remains possible: an attacker holding many networks (about 450 /24s or /56s at the 900-second steady state, fewer during each network's first burst) can keep an identifier's pace busy, so the account's owner, trying from a network that is not known, gets 429 on most attempts and has to retry. That slows and never locks. Passkey sign-in never consults the limiter, a known network skips the pace, and `olliefms user unlock` clears the failure and pace rows (the attacker can refill them).

## Break-glass

`olliefms user unlock <user>` deletes every row the user's username and real email are counted in, on every network, and both pace rows, in one audited transaction (`admin_audit` command `user unlock`, detail `rowsCleared`). It keeps the user's known networks.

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

The first admitted failure waits 1 second, because `2^0` is 1. Each later admitted failure waits `min(900, 2^(old failures))` seconds. The exponent stops at 10, so the 11th admitted failure and every one after it waits 900 seconds. The wait is never permanent. A refused request does not push the deadline out. Two requests serialize on the row. Only the one that gets `failures` back checks a password.

## What counts

An admitted sign-in charges that identifier's row before the password hash. A wrong password leaves the charge. An unknown username or email still runs one hash, so the 401 does not say whether the account exists. Forwarded `sign-in/username` also runs one hash when the account has no password and the submitted password is non-empty. The username plugin would otherwise return 401 without that work, and a wrong password runs one verify, so the three paths do the same amount of password work. An empty password is rejected with 400 before a charge or a hash, on forwarded `sign-in/username` and forwarded `sign-in/email`, matching the direct route. A correct password deletes that same row after the session is stored. It does not delete the account's other identifier. A 403 for an empty scope list, or for scopes the user does not hold, puts the row back to the state from before that charge, and it writes no session. A forwarded sign-in that is neither a success nor a 401 does that same undo. A direct username that fails the plugin pattern is a 401 with no hash and no row. The email is not trimmed before that decision, so a leading space is not this address.

A 429 does not hash.

## Local password sign-in

`AUTH_LOCAL_SIGNIN=false` refuses `POST /v1/auth/sign-in`, `POST /v1/auth/sign-in/username`, and `POST /v1/auth/sign-in/email` before any limiter write. The status is 403. The problem type is `https://olliefms.org/problems/local-sign-in-disabled`. The same body is returned for a correct password and a wrong one. A direct sign-in body that fails schema validation still returns that validation error, and it is not charged. Passkey routes are not affected. The default is true.

At the IdP sign-in page the same setting removes the password form. A password post (after the Origin and CSRF checks) gets one 403 page, the same for any username and password, before any limiter write or hash. Passkey sign-in works. Boot warns when an active owner has no passkey.

## better-auth

`createAuth` sets `rateLimit.enabled` to false. better-auth's router limiter is not a second budget.

## Proxy

The shipped compose file runs Caddy on the host network. The Caddyfile binds `0.0.0.0` and `::` on port 3000, and the API is bound to `127.0.0.1:13000` for that proxy. Caddy replaces any incoming `X-Forwarded-For` with the peer it accepted, and the API reaches it through Docker's port proxy, so the compose file pins its network's subnet and gateway (`10.247.13.0/24` and `10.247.13.1` unless `OLLIEFMS_NETWORK_SUBNET` and `OLLIEFMS_NETWORK_GATEWAY` say otherwise) and sets `TRUSTED_PROXIES` to loopback and that gateway alone; a `TRUSTED_PROXIES` line in `.env` does not change it. A client that could reach the API port directly through the gateway could name any address; the port is bound to loopback for that reason. Stock Caddy has no rate limit. `nginx.conf.example` is an `limit_req` config, and the README shows a `caddy-ratelimit` snippet for a custom Caddy build. Per-IP limiting is not in effect until one of those is enabled and the self-hosting check shows the proxy the real client address.

There is no hop count. A no-proxy run (`npm run dev`, or `docker run --env-file .env`) has nothing in front of the API, and a leftover `TRUSTED_PROXY_HOPS` value does nothing. A hop count that used to be higher than the real number of proxies collapsed every client onto the socket peer. Behind a CDN, stock Caddy replaces an incoming `X-Forwarded-For` with the peer it accepted, so the client address cannot be recovered by counting hops. The limiter has to run on the proxy that sees the client, or that proxy has to be configured with the CDN ranges (`trusted_proxies` in Caddy, `real_ip` in nginx).
