# olliefms-server

The TypeScript rewrite of the olliefms trucking TMS (v3). A self-hosted freight
transportation management API under `/v1`, with OpenAPI at `/openapi.json`.

## Quick start

```bash
cp .env.example .env
# Set AUTH_SECRET in .env, e.g. to the output of: openssl rand -base64 32
docker compose up -d
# Create the first owner. It asks for a password twice.
docker compose exec server olliefms create-owner --username ops
```

To pass the password without a prompt, pipe it to stdin. `-T` turns off the
terminal, and `--password-file -` reads stdin:

```bash
docker compose exec -T server olliefms create-owner --username ops \
  --password-file - < owner-password.txt
```

Passwords are never taken from arguments. One trailing newline is removed, and
the length must be 8 to 128 characters. The server applies database migrations
when it starts. A command run before that finishes exits 5, so run it again.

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
gain access if roles return. To cut access off, run
`olliefms user disable <user>`. It also deletes their sessions and revokes
their devices; API keys stay and are refused until
`olliefms user enable <user>`, which signs a disabled user out everywhere again
before making them active. No HTTP API disables a user yet.

Each user has a principal, the identity that events and other records name, and
each of the two has a status. A user can sign in and use a credential only while
both are active, and `disable` and `enable` write both. Changing the user's
`status` in the database instead deletes nothing: any value other than `active`
cuts access off, and setting it back restores every credential, unless the
principal is disabled too. Upgrading creates a principal for every existing
user, active only if the user was, so re-enable a user who was already inactive
with `olliefms user enable`, not in the database. Adding principals takes
nothing from active users: their sessions, devices, passwords, passkeys and API
keys keep working.

A response stored under an `Idempotency-Key` is replayed only to a caller that
holds every scope the first caller held, with the same driver link. Any other
caller sharing the key gets 422 `idempotency-mismatch`. The full rule is in
section 7 of `docs/STATE_MACHINES.md`.

Upgrading: idempotency keys recorded before keys were scoped to the principal
(whatever credential it presents) are not matched, so a retry of such a request
within its 24 hours runs again.

## Admin CLI

`olliefms` manages users from the host. It ships in the server image, reads the
server's configuration, connects to the same database, and starts no listener.

```bash
docker compose exec server olliefms --help
```

Access to the host, or to `docker exec`, is the authority: the CLI asks for no
sign-in, and it can grant the owner role and re-enable a disabled owner. Every
command that changes something writes one row to the append-only `admin_audit`
table, as does one that is refused or names a missing user, and none writes an
event. The row's `os_user` is the account the process ran as in
the container (`olliefms`, unless `docker compose exec -u` chose another), not
the person on the host.

`<user>` is a username or a user id.

| Command | What it does |
| --- | --- |
| `create-owner --username U [--name N] [--email E] [--password-file F \| --prompt] [--if-none]` | Create the first owner. Refused when any user, active or disabled, holds `owner`; with `--if-none` that is a silent success. |
| `user add --username U --role R... [--scope S...] [--name N] [--email E [--email-verified]] [--password-file F] [--allow-privileged]` | Create a user. Repeat `--role` and `--scope` for each value. Roles: `owner`, `fleet_manager`, `dispatcher`, `driver`. |
| `user list [--status active\|disabled] [--role R]` | List users. `active` means the user and the principal are both active; `disabled` matches every other user. |
| `user show <user>` | One user, with counts of their credentials. When the user's status and the principal's differ, both are shown. |
| `user disable <user> [--reason T]` | Disable and sign out everywhere. The reason goes in the audit row, so put no secrets in it. |
| `user enable <user>` | Sign out everywhere and set the user active. API keys that stayed work again. |
| `user role set\|add\|remove <user> <role>...` | Change roles. Applies to the user's next request. |
| `user scope grant <user> <scope>... [--allow-privileged]` | Add extra scopes. |
| `user scope revoke <user> <scope>...` | Remove stored extra scopes, including invalid ones. Quote `'*'`. |
| `user scope list <user>` | Scopes from roles, and extra scopes. |
| `user password set <user> [--password-file F]` | Set a password and sign out everywhere. |
| `user passkey list <user>` | Passkey ids, names and dates. |
| `user passkey reset <user> [--credential ID]` | Delete one or all passkeys and sign out everywhere. |
| `user sessions revoke <user>` | Sign out everywhere. |

Without `--password-file`, a command that needs a password prompts on a
terminal and is a usage error otherwise. With `AUTH_LOCAL_SIGNIN=false` the
password is stored, with a warning that it cannot be used to sign in.

"Sign out everywhere" deletes the user's sessions and revokes their device
sessions. Revoking a device also deletes the passkeys and API keys that device
created. Other API keys are left alone, and the command prints how many remain.
A request already in progress can still finish after the command and leave a
new credential behind; see [Account compromise](#account-compromise).

No command takes away the last active owner.

Scopes are the names in `docs/scopes.md`, alone or with the configured
`OIDC_SCOPE_PREFIX`. `system:admin` comes only with the `owner` role.
`users:write` needs `--allow-privileged`. Scopes marked backlog, held by
nobody, or for service accounts only cannot be granted.

Every command takes `--json` for machine output, errors included, and
`--migrate` to apply pending database migrations first.

| Exit code | Meaning |
| --- | --- |
| 0 | Done |
| 1 | Error |
| 2 | Usage error |
| 3 | Not found |
| 4 | Refused (owner protection, a scope that cannot be granted, a duplicate or reserved username or email) |
| 5 | Migrations are pending, or the database is newer than this build |

### Account compromise

When someone else may hold a user's password, passkey or session, run these in
this order. The last active owner cannot be disabled, so for that user first
give another account the `owner` role (`user add --role owner` or
`user role add <user> owner`).

1. `olliefms user disable <user>`. The user is signed out everywhere, and from
   here their credentials are refused and new requests cannot create more.
2. `olliefms user password set <user>`, `olliefms user passkey reset <user>`,
   or both, for whatever may be known to someone else. An intruder who was
   signed in may have added a passkey, so reset passkeys then too. Doing this
   while the user is disabled means the old password or passkey is never usable
   again.
3. Check the user's API keys: the CLI keeps them, and they work again once the
   user is active. `user show` counts them. Delete any you cannot account for
   with `DELETE /v1/users/{id}/api-keys/{keyId}`
   (`GET /v1/users/{id}/api-keys` lists them).
4. `olliefms user enable <user>`.

The order matters because a request already in flight when credentials are
revoked can still commit one: a session, a device session, a passkey or an API
key. `user enable` signs the user out everywhere once more, which removes a
late session or device session, with anything that device created. A late
passkey goes only with `passkey reset`, and a late API key only when deleted,
which is why steps 2 and 3 come after `disable`.

## External identity provider

By default the server keeps its own accounts (the built-in mode above). Set
`OIDC_ISSUER` to trust one external OpenID Connect provider instead. The
server then accepts only that provider's JWT access tokens, as a resource
server: it never signs anyone in, never sees a password, and never calls the
provider's token or userinfo endpoints. Exactly one provider is trusted, and
never both modes at once.

| Variable | Default | Meaning |
| --- | --- | --- |
| `OIDC_ISSUER` | unset | The provider's exact `iss`, compared character for character (a trailing slash matters). https, or http on a loopback host, written with a lowercase `https://` or `http://` and no whitespace or control characters. Setting it turns external mode on |
| `API_RESOURCE` | `PUBLIC_BASE_URL` | This API's resource identifier: an origin, with no path and no trailing slash |
| `OIDC_AUDIENCE` | `API_RESOURCE` | Comma list. A token's `aud` must contain one. For a provider that sets `aud` to the client id, set the client id here |
| `OIDC_CLIENT_IDS` | any | Comma list of accepted `client_id` (or `azp`) values. `*` means any, and is refused when `OIDC_AUDIENCE` is set to anything but `API_RESOURCE` |
| `OIDC_ALGORITHMS` | `RS256,ES256,PS256,EdDSA` | Accepted signing algorithms, from RS, PS and ES 256/384/512 and EdDSA. `none` and `HS*` are refused at boot |
| `OIDC_JWKS_URI` | from discovery | The key set URL, when it is not the one `{issuer}/.well-known/openid-configuration` names. Written like `OIDC_ISSUER`. This and a discovered `jwks_uri` must be https when the issuer is |
| `OIDC_CLOCK_TOLERANCE_SECONDS` | `60` | Leeway on `exp` and `nbf`, and on an `iat` in the future |
| `OIDC_REQUIRE_AT_JWT` | `false` | Require the header `typ: at+jwt` (RFC 9068). Many providers send `JWT` |
| `OIDC_SCOPE_CLAIM` | unset | One more claim to read scopes from, besides `scope` and `scp` (for example `permissions`) |
| `OIDC_SCOPE_PREFIX` | `olliefms:` | The prefix on every scope name a provider or client sees, in both modes |

Boot fails on any other `OIDC_*` name, on an `OIDC_*` value without
`OIDC_ISSUER` (except `OIDC_SCOPE_PREFIX`), and on any `IDP_*` value with it.
Boot never contacts the provider: its discovery document and keys are fetched
when the first token arrives and are fresh for five minutes. Older keys are
refetched in the background and stay in use until they are ten minutes old, so a
provider that is slow or unreachable delays no request they can judge. After
that, requests that need a token answer 503 `dependency_unavailable` until it is
back.

What to configure at the provider:

- Register the API with `API_RESOURCE` as its identifier, and have clients
  send `resource=<API_RESOURCE>` on every token request. Without it, many
  providers issue a token with no audience, which is refused.
- Issue JWT access tokens (opaque tokens are not supported) carrying `sub`,
  `exp`, `client_id` or `azp`, and the scopes in `scope` or `scp`.
- Name the scopes with the prefix: `olliefms:trips:read`. The catalog is in
  `docs/scopes.md`. Scopes without the prefix, unknown names and wildcards
  are ignored. Roles and groups are never read: give each role its scopes at
  the provider.
- Machine access is a client-credentials client. Its token's `sub` equals its
  client id, and the server labels it `service` in audit records.

Each person or service needs a principal here, found by (`OIDC_ISSUER`,
`sub`). A valid token with no principal is answered 403
`principal_not_provisioned`. Disabling a principal here answers 403
`principal_disabled` from the next request, whatever the token's expiry. In
external mode `olliefms create-owner` and the `olliefms user` commands exit 4
(`managed_by_idp`): accounts are managed at the provider. The sign-in,
session, passkey, device-session and API-key routes do not exist in this mode.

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
node --env-file=.env --import tsx src/cli/index.ts --help   # the admin CLI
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
