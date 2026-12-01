# olliefms-server

The TypeScript rewrite of the olliefms trucking TMS (v3). A self-hosted freight
transportation management API under `/v1`, with OpenAPI at `/openapi.json`.

## Quick start

```bash
cp .env.example .env
# Set AUTH_SECRET in .env, e.g. to the output of: openssl rand -base64 32
docker compose up
```

`AUTH_LOCAL_SIGNIN=false` refuses password sign-in on `/v1/auth/sign-in`,
`/v1/auth/sign-in/username`, and `/v1/auth/sign-in/email`. The response is 403
with problem type `local-sign-in-disabled`, and those routes charge no limiter
row. A direct sign-in body that fails schema validation still returns that
validation error, and it is not charged. The default is true. Passkey routes
stay available.

`OIDC_SCOPE_PREFIX` is the prefix on scope names as an identity provider or
client sees them. Unset means `olliefms:`, and an empty value means plain
names. Any other value must match `^[a-z0-9][a-z0-9._-]*:$`, or the server
does not start. Names carry the prefix in `GET /v1/me`,
`GET /v1/system/version`, `GET /v1/system/actions`, `x-required-scopes` in
`/openapi.json`, and any 403 detail that names a missing scope. Sign-in
(`scopes` and `user.scopes`), API key creation, and the database use names
without it. The committed `openapi.json` uses the default prefix. The scopes
are listed in `docs/scopes.md`.

Authorization reads scopes. `POST /v1/auth/sign-in` takes an optional `scopes`
list that narrows the session, and `GET /v1/events` and `/v1/events/stream`
need `events:read`. Upgrading from a version that narrowed sessions by role
deletes those sessions and revokes narrowed devices, along with any devices
they enrolled and the API keys and passkeys they created, so those clients
sign in or enrol again. API keys keep their stored scope list: a driver's key
that lists plain scopes such as `trips:read` loses them and has to be
recreated.

Removing all of a user's roles no longer signs them out or blocks credential
management. They keep only their extra scopes, and a credential they create can
gain access if roles return. To cut access off, set the user's `status` to
anything other than `active`, for example `disabled`. No API sets it yet, so
change it in the database. Nothing is deleted: setting it back to `active`
restores the credentials.

A response stored under an `Idempotency-Key` is replayed only to a caller that
holds every scope the first caller held, with the same driver link. Any other
caller sharing the key gets 422 `idempotency-mismatch`. The full rule is in
section 7 of `docs/STATE_MACHINES.md`.

## Self-hosting

`docker compose up` starts Postgres, the API, and a Caddy proxy. The proxy
uses the host network. Its Caddyfile binds `0.0.0.0` and `::` on port 3000,
so it accepts the client connection itself. The site address matches any
Host header and does not choose the interface. A published container port is
served by docker-proxy, and every client then looks like the bridge gateway.
The API is bound to `127.0.0.1:13000` for that proxy. That port is not the
public one, and it must stay on loopback. The API does not read
`X-Forwarded-For`. There is no hop count. A leftover `TRUSTED_PROXY_HOPS`
value is ignored. Host networking is Linux-only. Docker Desktop on macOS or
Windows will not show the proxy the real client address.

`npm run dev` and `docker run --env-file .env` have no proxy in front of the
API. The old example hop count of 1 was wrong for those runs, because it
trusted a header the client can write. A hop count set higher than the number
of proxies used to put every client on one shared key. That setting is gone.

Per-IP limiting is not in effect. The `caddy:2` image has no rate limit module.
Stock Caddy also replaces an incoming `X-Forwarded-For` with the peer it
accepted, so a CDN or load balancer in front of it hides the client. Raising a
hop count cannot recover that address. Put the limit on the proxy that sees
the client, or configure that proxy with the CDN ranges (`trusted_proxies` in
Caddy, `real_ip` in nginx).

`nginx.conf.example` is an `limit_req` config keyed on `$binary_remote_addr`.
To use Caddy instead, build an image with the module and add a zone. The
global `order` option and the `/v1/auth/*` matcher are required for the
snippet to load. The shipped image does not load it. The numbers are a
starting point.

```
xcaddy build --with github.com/mholt/caddy-ratelimit
```

```
{
	order rate_limit before reverse_proxy
}

:3000 {
	rate_limit /v1/auth/* {
		zone auth_ip {
			key {remote_host}
			events 30
			window 1m
		}
	}
}
```

The proxy is on the host network, so on Linux it can accept IPv4 and IPv6
clients directly. Per-IP limiting is not verified until you run this check
from a machine other than the server. Loopback is not that check. Run both
commands from that machine, over IPv4 and over IPv6. Replace SERVER with
the server's address.

```bash
curl -4 -s -o /dev/null -w '%{http_code}\n' http://SERVER:3000/v1/system/health
curl -6 -s -o /dev/null -w '%{http_code}\n' 'http://SERVER:3000/v1/system/health'
docker compose logs proxy
```

The proxy log is JSON. `request.remote_ip` for those two requests must be
that machine's IPv4 address and its IPv6 address. A bridge gateway address,
or the same address for both, means the proxy is not seeing the client.
Until this check has been run, per-IP limiting is not verified.

## Development

```bash
npm install
npm run dev
```

Commands:

```bash
npm test          # needs Docker (testcontainers Postgres with pgvector)
npm run typecheck
npm run lint
npm run build
npm run openapi    # writes openapi.json to the repo root
npm run scopes     # writes docs/scopes.md
npm run db:generate
```

## Reference

`openapi.json` in the repo root is the API contract, and `src/llms.txt` is the short overview served to
agents at `/llms.txt`.
