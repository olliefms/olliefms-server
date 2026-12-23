# Sign-in limit

Password sign-in has a limit per identifier and client network. A failed password moves that network's row for the identifier, and a successful sign-in deletes it. The wait is capped at 15 minutes and it always ends. Failures from one network never delay another network beyond a 2-second pace per identifier, so a stranger guessing at the owner's name cannot lock the owner out. Volume per client network is the in-app per-network limiter's (`docs/design/rate-limiter.md`: the `sign-in` class on `POST /idp/sign-in`, 20 a minute with a burst of 10), with general volume still on the reverse proxy. The API reads `X-Forwarded-For` only from a peer in `TRUSTED_PROXIES`.

It covers the one password path there is: the IdP sign-in page's password form (`POST /idp/sign-in`). The legacy routes under `/v1/auth` were removed in #18 (migration `0029` deleted their `mail:` rows). Passkey sign-in never reads or writes a row: the owner always keeps a way in.

Device unlock (`POST /v1/devices/{id}/unlock`) has no row here, no counter and no lockout. Its secret is 256 random bits, so guessing it is not a threat, and a wrong one is answered like an unknown device. The per-network limiter's `unlock` class (60 a minute, burst 30) bounds its cost. Disable or revoke a device to cut it off. The PIN limiter's `dev:` rows were deleted by migration `0021` with the device sessions they counted for.

The IdP page lowercases the username before the limiter key and the lookup, as the username plugin normalises it (`Dana` is `dana`).

## Row

Table `auth_failure`.

- `key` text, primary key
- `failures` integer
- `next_allowed_at` timestamptz

The identifier is the normalized username that was submitted, for a real account and an unknown one alike: `name:` plus the username. No sign-in takes an email. Reset on success is still visible to a client, because a successful sign-in deletes that identifier's row and an unknown identifier never succeeds, and that visibility was accepted.

A username counts only when it matches `^[a-z0-9._-]{3,64}$`. 64 is the longest username the username plugin accepts. Any other name, or a password over 1,024 characters, gets the wrong-password answer with no row and no hash.

Each charge also deletes rows whose `next_allowed_at` is more than 24 hours in the past. The horizon is that long so a row still inside its wait, or only recently expired, is kept. An attacker who retries when the wait ends holds `next_allowed_at` within 15 minutes and is not pruned. One charge deletes at most 32 of those rows, oldest first, and skips a row another request already holds. It does not loop, and there is no job runner. The delete uses the index on `next_allowed_at` and `key`, so rows that share a timestamp need no separate sort. Rows newer than the horizon stay until a later charge. The per-network `sign-in` class, and the proxy, limit how fast new keys arrive.

An empty username or password is asked for again (400) before any row or hash. A post that fails the page's Origin or CSRF check never reaches the limiter.

## Order with the per-network limiter

The per-network limiter (`docs/design/rate-limiter.md`) runs before the page's handler: before the Origin and CSRF checks, the form parse, the charge, the password hash and the known-network write. A per-network 429 therefore never creates, charges, resets or undoes a failure or pace row and writes no known network. A post whose Origin is not the issuer's spends no per-network token (the handler refuses it first anyway). The per-account 429 still spends one `sign-in` token, because the per-network limiter counts every request in its class. Passkey sign-in posts are in the same `sign-in` class, and still never read or write a row here.

## Client network

`src/core/http/clientAddress.ts` finds the client address. The socket peer is the client unless it is in `TRUSTED_PROXIES` (a comma list of addresses and CIDR blocks, default empty). From a trusted peer, `X-Forwarded-For` is walked right to left: trusted entries are skipped and the first untrusted one is the client; a malformed entry stops the walk at the last trusted hop. From any other peer `X-Forwarded-For` is ignored, whatever it says, and with `TRUSTED_PROXY_SECRET` set so is a trusted peer's without that secret in `X-OllieFMS-Proxy-Secret`. The network is the address's /24 for IPv4 and its /56 for IPv6: the smallest prefix providers commonly delegate to one customer, who could otherwise move between 256 /64s at will. A Tailscale IPv6 address (`fd7a:115c:a1e0::/48`) counts alone: a device has one at a time, given by Tailscale, and a /56 would hold a whole tailnet. Someone who can add devices to the tailnet gets a budget for each; the pace per username still holds. A hop may carry a port (`203.0.113.9:443`, `[2001:db8::1]:443`). IPv4 written as IPv6 (mapped, `::ffff:203.0.113.9` or `::ffff:cb00:7109`, or the old IPv4-compatible `::203.0.113.9`) is its IPv4 address, so a mapped loopback is loopback.

There is no usable address when the request has no socket (an in-process request) or the address is loopback: a local proxy the server was not told to trust, which every client would share, or a local development run. Then the limiter keys on the identifier alone, exactly as before network keys.

Boot warns when `TRUSTED_PROXIES` is empty: then `X-Forwarded-For` is ignored, and behind a proxy on loopback the limiter keys on the identifier alone. The warning is the core's (`limitWarnings`), one for this limiter and the per-network one. Proxy trust that is wrong otherwise fails silently, so the server also warns, once per process, when a loopback peer or a peer on a private or link-local range that is not trusted sends `X-Forwarded-For` (most likely a proxy nobody listed), and when a trusted peer sends a hop that is not an address. The shipped compose file trusts loopback and its own network's gateway only: the API sees the shipped Caddy through Docker's port proxy, as that gateway.

## Keys

With a network, one password attempt is counted in two rows:

- the failure row `name:<username> net:<network>`: the exponential wait below;
- the pace row `pace:name:<username>`: at most one admitted attempt per 2 seconds for the identifier, from every network together. It slows and never locks: an attempt it refuses changes no row, and the next one 2 seconds later is admitted.

Both rows are read first, and an attempt that either would refuse writes nothing (`waitLeft`). Then the failure row is charged. An attempt its own network's wait refuses never touches the pace row, so a locked-out network cannot use up the identifier's pace. When the pace, taken by another attempt since that read, refuses an attempt the failure row admitted, the failure row is put back (`undoCharge`) and the answer is 429. Without a network there is no pace row: the identifier's own row is the exponential wait, as it always was.

A network on which the identifier completed a **password** sign-in in the last 90 days is a known network: an attempt from it neither checks nor takes the pace row, and stays under its own failure row (the exponential wait). Known networks are rows of `auth_known_network`, keyed like the failure rows (`name:<username> net:<network>`), with the user id and the time of the last password sign-in from it. A password success with a network writes or refreshes the row; each such write also deletes at most 32 rows older than 90 days (`skip locked`), and a row older than that no longer counts even before it is pruned. Passkey sign-ins and sign-ins without a network write none. A change of the user's username or email, by any path, deletes the user's rows (a trigger, migration `0026`): the new identifier has signed in from nowhere. `revokeUserCredentials` (`user password set`, `user disable`, `user sessions revoke`, a principal disable) deletes the user's rows; `olliefms user unlock` keeps them.

A success deletes the failure row it was counted in and the identifier's pace row, not other networks' rows (a guesser never succeeds, so lifting the pace on a success only spares the owner). Every other outcome after a charge that is not a wrong password (a 401) puts the pace row back to its state before the charge. The failure row then depends on the answer. A 4xx keeps the charge on the attempt's own network row: a network that keeps sending refused attempts backs off like one guessing, and once it is waiting its attempts are refused by its own row and never touch the pace. A 5xx or an error (the server's fault) puts the failure row back too. Without a network (identifier-only keying) the rule from before network keys holds: any outcome that is neither a success nor a 401 puts the identifier's row back. A restore matches a row only while it is still exactly what that charge wrote (its count and its deadline to the microsecond), so it never undoes a later attempt's charge.

Known networks leak a little: from a network an identifier has signed in from, a second attempt within 2 seconds of another attempt on that identifier is not refused by the pace, where it would be from any other network, so an attacker on that very network can tell that the identifier is a real account that signed in from there. Only someone sharing that /24 or /56 can observe it.

## Holding a short wait

Every attempt is charged before its password is looked at, so two devices signing in with one name at the same moment meet each other's charge though both passwords are right. An attempt refused for a wait that ends within 2.5 seconds is therefore held, looks again every 250 ms (one read), and is charged like one that arrived then (`admitSignIn`). The rows admit it, so the guess budget below is the same. At most 32 are held at once per process; one more, or a longer wait, gets the 429 at once, which says how long is left (`Retry-After` too). The time left is the same for a real username and an unknown one.

## Guess budget

Per identifier (`name:<username>`) and network, the exponential wait admits 11 attempts in the first 1,023 seconds (waits 1, 2, 4 … 512 s) and then one every 900 seconds: about 105 in the first day, 96 a day after that. A row is pruned only 24 hours after its wait ends, so stopping and starting again does not buy a new burst sooner.

Per identifier across every network, the pace admits one attempt every 2 seconds: at most 43,200 a day from networks that are not known. Each known network (one where the account's owner signed in with a password in the last 90 days, so a guesser shares it only by sharing that /24 or /56) adds its own exponential budget, about 105 a day. Without a usable client address (no socket or loopback, so only from the host itself) the identifier's own row adds about 105 a day.

Per account there is one identifier, the username: at most about 43,200 guesses a day in all, plus about 105 a day per known network. A password guessed at that rate still has to be guessed: these numbers are the ceiling the limiter allows, not what it expects.

What remains possible: an attacker holding many networks (about 450 /24s or /56s at the 900-second steady state, fewer during each network's first burst) can keep an identifier's pace busy, so the account's owner, trying from a network that is not known, gets 429 on most attempts and has to retry. That slows and never locks. Passkey sign-in never consults the limiter, a known network skips the pace, and `olliefms user unlock` clears the failure and pace rows (the attacker can refill them).

## Break-glass

`olliefms user unlock <user>` deletes every row the user's username is counted in, on every network, and its pace row, in one audited transaction (`admin_audit` command `user unlock`, detail `rowsCleared`). It keeps the user's known networks.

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

An admitted sign-in charges the identifier's row before the password hash. A wrong password leaves the charge. An unknown username still runs one hash, so the 401 does not say whether the account exists, and an account with no password or a disabled one answers the same, with one password operation each. A correct password deletes that same row once the IdP session is stored.

A 429 does not hash.

## Local password sign-in

`AUTH_LOCAL_SIGNIN=false` removes the password form from the IdP sign-in page. A password post (after the Origin and CSRF checks) gets one 403 page, the same for any username and password, before any limiter write or hash. Passkey sign-in works. Boot warns when an active owner has no passkey. The default is true.

## better-auth

The authorization server and the account store set `rateLimit.enabled` to false. better-auth's router limiter is not a second budget.

## Proxy

The shipped compose file runs Caddy on the host network. The Caddyfile binds `0.0.0.0` and `::` on port 3000, and the API is bound to `127.0.0.1:13000` for that proxy. Caddy replaces any incoming `X-Forwarded-For` with the peer it accepted, and the API reaches it through Docker's port proxy, so the compose file pins its network's subnet and gateway (`10.247.13.0/24` and `10.247.13.1` unless `OLLIEFMS_NETWORK_SUBNET` and `OLLIEFMS_NETWORK_GATEWAY` say otherwise) and sets `TRUSTED_PROXIES` to loopback and that gateway alone; a `TRUSTED_PROXIES` line in `.env` does not change it. A client that could reach the API port directly through the gateway could name any address; the port is bound to loopback for that reason, and `TRUSTED_PROXY_SECRET` closes it to the host's other programs (with Caddy's admin API off, as the shipped Caddyfile has it, since that API would hand the secret out). Stock Caddy has no rate limit. `nginx.conf.example` is an `limit_req` config, and the README shows a `caddy-ratelimit` snippet for a custom Caddy build. Per-IP limiting is not in effect until one of those is enabled and the self-hosting check shows the proxy the real client address.

There is no hop count. A no-proxy run (`npm run dev`, or `docker run --env-file .env`) has nothing in front of the API, and a leftover `TRUSTED_PROXY_HOPS` value does nothing. A hop count that used to be higher than the real number of proxies collapsed every client onto the socket peer. Behind a CDN, stock Caddy replaces an incoming `X-Forwarded-For` with the peer it accepted, so the client address cannot be recovered by counting hops. The limiter has to run on the proxy that sees the client, or that proxy has to be configured with the CDN ranges (`trusted_proxies` in Caddy, `real_ip` in nginx).
