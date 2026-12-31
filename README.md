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

The server now answers at `http://localhost:3000`, on this machine only. For other
computers, phones and tablets, set up https:
[docs/operations/https.md](docs/operations/https.md).

On a Mac without Docker, use Apple's `container`:
[docs/operations/macos-containers.md](docs/operations/macos-containers.md).

To pass the password without a prompt, pipe it to stdin. `-T` turns off the
terminal, and `--password-file -` reads stdin:

```bash
docker compose exec -T server olliefms create-owner --username ops \
  --password-file - < owner-password.txt
```

Or let the server create the owner unattended on its first boot: set
`IDP_BOOTSTRAP_OWNER_USERNAME` and `IDP_BOOTSTRAP_OWNER_PASSWORD_FILE` (a file
the container can read, such as a Docker secret). They are honoured only while
the server has no users at all; after that they are ignored with one log line
and the file is never opened, so delete it and unset both. A problem with the
file or the username fails boot, naming the setting. The owner can enrol a
passkey later from a one-time link (`olliefms user passkey reset ops --link`).

Passwords are never taken from arguments. One trailing newline is removed, and
the length must be 8 to 128 characters. The server applies database migrations
when it starts. A command run before that finishes exits 5, so run it again.

Upgrading past migration `0025` deletes duplicate passkeys: where two or more
passkey rows share one credential id, every row but the oldest is removed
(oldest by creation time, a row with none counting as newest), so that a
credential id can be unique. The users who held the removed rows sign in with
that passkey as the user who kept it, or register another. Check for them
first with `select credential_id, count(*) from passkey group by credential_id
having count(*) > 1;`.

Upgrading past migration `0029` removes the legacy session bearer (see
[Upgrading past migration 0029](#upgrading-past-migration-0029)): stop servers
running an older version before migrating.

Upgrading past migration `0035` builds an index on `events` (`entity_id`, `id`).
Event writes wait while it builds, which takes seconds for most journals; on a
very large one, run the upgrade at a quiet time.

`AUTH_LOCAL_SIGNIN=false` turns password sign-in off at the authorization
server's sign-in page (`/idp/sign-in`), the only place a password is accepted:
it removes the password form and refuses a password post before any limiter
write. Passkey sign-in still works there, and boot warns when an active owner
has no passkey. The default is true.

`OIDC_SCOPE_PREFIX` is the prefix on scope names as an identity provider or
client sees them. Unset means `olliefms:`, and an empty value means plain
names. Any other value must match `^[a-z0-9][a-z0-9._-]*:$`, or the server
does not start. Names carry the prefix in `GET /v1/me`,
`GET /v1/system/version`, `GET /v1/system/actions`, `x-required-scopes` and the
`openIdConnect` requirements in `/openapi.json`, `scopes_supported` in the
protected-resource metadata, and a 403 `insufficient_scope` (its
`WWW-Authenticate`, `detail`, `requiredScope` and `alsoAccepted`), and in every
`scope` a client asks the authorization server for. The database uses names
without it. The
committed `openapi.json` uses the default prefix. The scopes are listed in
`docs/scopes.md`.

Authorization reads scopes. A client narrows what an access token carries by
the `scope` it asks the authorization server for, and `GET /v1/events` and
`/v1/events/stream` need `events:read`. A stream's frames carry the event's
payload, masked per field as `GET /v1/events` masks it. One caller may hold
`STREAMS_PER_PRINCIPAL` open streams (events, notifications and a truck tablet's changes
together, default 20) on each instance; one more ends the caller's oldest, which reconnects if its page is still open.

Two settings keep one company's long lists from holding every database
connection of an instance (it has 10). `LIST_TIMEOUT_SECONDS` (default 10, 0 to
600, 0 for no limit) is how long one query of a list may run: a longer one is
stopped and answered 422 `list-too-slow`. `LISTS_AT_ONCE` (default 4, 1 to 100)
is how many lists one company reads at once on an instance: more wait their
turn, and one that waits 8 seconds is answered 429 with `Retry-After`. Raise
the time if a large company's lists are stopped; it replaces a
`statement_timeout` of the database or its role for lists only. Reports,
single records, writes, exports, imports, migrations and jobs are not limited
(`docs/design/list-limits.md`).

Removing all of a user's roles no longer signs them out or blocks credential
management. They keep only their extra scopes, and a credential they create can
gain access if roles return. To cut access off, run
`olliefms user disable <user>`. It also deletes their sessions.
`olliefms user enable <user>` signs a disabled user out
everywhere again before making them active. No HTTP API changes a user's
status; the admin API disables the user's principal (see
[Principals over HTTP](#principals-over-http)).

Each user has a principal, the identity that events and other records name, and
each of the two has a status. A user can sign in and use a credential only while
both are active, and `disable` and `enable` write both. Changing the user's
`status` in the database instead deletes nothing: any value other than `active`
cuts access off, and setting it back restores every credential, unless the
principal is disabled too. Upgrading creates a principal for every existing
user, active only if the user was, so re-enable a user who was already inactive
with `olliefms user enable`, not in the database. Adding principals takes
nothing from active users: their sessions, passwords and passkeys keep
working. Disabling or enabling a principal (`olliefms principal
disable` and `enable`, or the HTTP routes) writes the principal's status and
leaves the user's: a built-in user is usable only when both are active, and
`user enable` writes both. For a built-in account it also signs the user out
everywhere, on disable and on enabling a disabled one (see
[Principals](#principals)).

A response stored under an `Idempotency-Key` is replayed only to a caller that
holds every scope the first caller held, with the same driver link and, for a
device, the same truck. Any other
caller sharing the key gets 422 `idempotency-mismatch`. The full rule is in
section 6 of `docs/STATE_MACHINES.md`.

In `/openapi.json`, every operation that takes an `Idempotency-Key` carries
`x-idempotent: true` and declares the header, so client generators (such as
[olliefms-sdk](https://github.com/olliefms/olliefms-sdk)) can send one on each write.
An `operationId` is stable: the SDKs name their methods after it, so renaming one breaks them.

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
| `user add --username U --role R... [--scope S...] [--name N] [--email E [--email-verified]] [--password-file F] [--allow-privileged]` | Create a user. Repeat `--role` and `--scope` for each value. Roles: `owner`, `fleet_manager`, `dispatcher`, `billing`, `safety`, `driver` (see Roles below). |
| `user list [--status active\|disabled] [--role R]` | List users. `active` means the user and the principal are both active; `disabled` matches every other user. |
| `user show <user>` | One user, with counts of their credentials. When the user's status and the principal's differ, both are shown. |
| `user disable <user> [--reason T]` | Disable and sign out everywhere. The reason goes in the audit row, so put no secrets in it. |
| `user enable <user>` | Sign out everywhere and set the user active. |
| `user role set\|add\|remove <user> <role>...` | Change roles. Applies to the user's next request. |
| `user scope grant <user> <scope>... [--allow-privileged]` | Add extra scopes. |
| `user scope revoke <user> <scope>...` | Remove stored extra scopes, including invalid ones. Quote `'*'`. |
| `user scope list <user>` | Scopes from roles, and extra scopes. |
| `user password set <user> [--password-file F]` | Set a password and sign out everywhere. |
| `user password reset-link <user> [--ttl D]` | Print a one-time link where the user chooses a new password (there is no mailer). |
| `user passkey list <user>` | Passkey ids, names and dates. |
| `user passkey reset <user> [--credential ID] [--link [--ttl D]]` | Delete one or all passkeys and sign out everywhere; `--link` also prints a one-time link to enrol a new passkey. |
| `user sessions revoke <user>` | Sign out everywhere. |
| `user unlock <user>` | Clear the user's sign-in limiter rows on every network (break-glass after failed sign-ins). |
| `document purge --archived-before YYYY-MM-DD [--dry-run]` | Delete for good documents archived before the date, with their files, except any backing a live invoice, and files no record names that are a day old. See [Documents](#documents-and-driver-resources). |

Without `--password-file`, a command that needs a password prompts on a
terminal and is a usage error otherwise. With `AUTH_LOCAL_SIGNIN=false` the
password is stored, with a warning that it cannot be used to sign in.

"Sign out everywhere" deletes the user's sessions and their Web Push
subscriptions, so a lost phone stops showing notifications. Passkeys are left alone,
and so are the truck devices the user enrolled: a device belongs to its truck
(see [Truck devices](#truck-devices)). A request already in progress can still finish after the command and leave a
new credential behind; see [Account compromise](#account-compromise).

No command takes away the last active owner.

A one-time link (`reset-link`, `passkey reset --link`, or the admin API) is
printed once: hand it to the user. It works once, expires after `--ttl`
(default `1h`, `5m` to `72h`), is replaced by a newer link of its kind, and
stops working when the user is signed out everywhere. The token is in the
link's `#` fragment, which browsers never send to a server, so it reaches no
access log; the page needs JavaScript. Only its hash is stored, and the audit
row records the link's id and expiry, never the link. Redeeming a reset link
sets the password, signs the user out everywhere (as `user password set`) and
clears their sign-in limiter rows; an enrolment link adds one passkey without
signing anyone in or out.

Scopes are the names in `docs/scopes.md`, alone or with the configured
`OIDC_SCOPE_PREFIX`. `system:admin` comes only with the `owner` role.
`users:write` needs `--allow-privileged`. Scopes marked backlog, held by
nobody, for service accounts only or for the operator only cannot be granted.

### Roles

A role is a named bundle of scopes; a user may hold several, and gets the union.
The bundles are fixed in the code (`src/idp/roles.ts`) and listed scope by scope
in `docs/scopes.md`.

| Role | For | Holds |
|---|---|---|
| `owner` | The person who administers the company | Everything a person can hold, including `system:admin` |
| `fleet_manager` | Running the fleet | The owner's bundle without `system:admin` |
| `dispatcher` | Planning and running loads and trips | Loads, invoicing, customers, trips, drivers and equipment, expenses and their review; no delete, pay, user or settlement scope |
| `billing` | Accounts receivable and driver pay | Reading loads (and trips, to see deliveries), invoicing, revenue lines and customers, reading expenses to bill them back, and driver settlements; no driver, equipment or pay-rate changes |
| `safety` | Safety and compliance | Drivers, trucks and trailers (read and write, including rosters), compliance and maintenance; no loads, rates or pay |
| `driver` | A driver's own app | Only the driver's own records (`:self` scopes) |

Dispatchers keep invoicing, since in a small fleet one person does both; give a
dedicated biller `billing` instead of `dispatcher`. Owners and fleet managers
hold every scope the other roles do, so either can create and change billing
and safety accounts. With an external identity provider, create the same roles
there and map their scopes as `docs/identity-providers.md` shows.

`system:admin` administers one company: its settings, email, brand, modules,
clients and owners. What reaches the whole server (adding or suspending
tenants) is the operator's: the CLI on the host, or the separate
`instance:read`, `instance:provision`, `instance:support` and `instance:write`
scopes, which no role holds.
[docs/operations/operator-access.md](docs/operations/operator-access.md) lists
who controls what.

An owner can download everything the company has, records and documents, at any
time (`company:export`, which only the `owner` role holds):
[docs/operations/company-export.md](docs/operations/company-export.md).

### Principals

A principal is who someone is: one row per (issuer, `sub`), named by events
and records. These commands work in either mode. `<principal>` is a principal
id.

| Command | What it does |
| --- | --- |
| `principal list [--issuer I] [--orphaned] [--status active\|disabled] [--kind user\|service]` | List principals with their labels (`name`, else `preferred_username`, else `sub`). `--orphaned` lists those whose issuer is not the configured one, unlinked ones included: they match no token. |
| `principal show <principal>` | One principal. |
| `principal add --issuer I --subject S [--name N]` | Register a person or service, active, so that provisioning `off` admits them. A service account's subject is its token's `sub` (the client id at Hydra-based issuers; check with `oidc verify`). Refused (4) when that issuer and subject exist. |
| `principal relink <principal> --issuer I --subject S` | Point a principal at another issuer and subject, keeping its id and history. Refused (4) when another principal holds them. |
| `principal relink --map FILE [--issuer I]` | The same for many: FILE (`-` reads stdin) is a JSON list of `{"principal": "<id>", "subject": "<sub>"}`; `--issuer` defaults to the configured one. All or nothing. |
| `principal unlink <principal>` | Detach a principal from its subject: it matches no token and is never linked by email again. |
| `principal disable <principal>`, `principal enable <principal>` | The local kill switch: the principal's credentials are refused from the next request and its streams end. A built-in account's sessions, or a device's bearers, are removed on disable, and again on enabling a disabled one. The user's own status is not written, and no account at an identity provider is changed. A revoked device's principal is not enabled (4, `device-revoked`). |
| `device list [--truck T]` | Truck devices with their truck and status (`active`, `disabled`, `revoked`). Never a secret or a hash. |
| `device revoke <device>` | Revoke a device for good: its bearers stop at once, its streams end within a heartbeat, its secret stops unlocking and its principal is disabled. Again on a revoked device changes nothing. There is no enrol or rotate command: the CLI never handles a device secret. |
| `oidc verify <token-file\|->` | External mode. Run an access token through the real verifier: each check, the claims, the effective scopes, and the principal it maps to, or what provisioning would do. Nothing is written. Exit 4 when the token is refused. |
| `oidc check [--issuer I]` | Fetch an issuer's discovery document and keys as the verifier would, confirm its `issuer`, and list key algorithms and `scopes_supported`. |
| `tls check [<address>...]` | Connect to each https address (default `PUBLIC_BASE_URL`) and say whether its encryption is post-quantum, and what keys its certificates have. Sends nothing. Exit 4 when one is not, 1 when one could not be checked ([encryption](docs/operations/encryption.md)). |

`--issuer` takes the configured `OIDC_ISSUER`, or the built-in issuer's URL
(`IDP_ISSUER`; `PUBLIC_BASE_URL` followed by `/idp` while `OIDC_ISSUER` is set), or any other https issuer (http on a
loopback host), with a warning that its principals match no token until it is
configured. The stored markers `builtin`, `device` and `unlinked` are refused.
Device principals cannot be added, relinked or unlinked.

In built-in mode `principal disable`, `relink` and `unlink` refuse (4) a change
that leaves no active owner. In external mode roles live at the provider, so
there is no such guard: the command warns, and `principal enable` or `relink`
undoes a mistake. Relinking or unlinking a built-in account's principal leaves
that account unable to sign in until a principal is linked to it again.

A token is never accepted as an argument: `oidc verify` reads it from a file
or stdin, and an argument that looks like one is a usage error.

Every command takes `--json` for machine output, errors included, and
`--migrate` to apply pending database migrations first.

| Exit code | Meaning |
| --- | --- |
| 0 | Done |
| 1 | Error |
| 2 | Usage error |
| 3 | Not found |
| 4 | Refused (owner protection, a scope that cannot be granted, a duplicate or reserved username or email, a principal or subject that exists, a refused token in `oidc verify`) |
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
3. Wait at least one access-token lifetime (`IDP_ACCESS_TOKEN_TTL`, 15 minutes
   by default) after step 1, then `olliefms user enable <user>`. Disabling
   refuses every access token of the user at once, but does not revoke them:
   one issued before step 1 works again once the user is enabled, until it
   expires. `principal enable` alone is refused while the user is disabled
   (409 `user-disabled`, CLI exit 4).

The order matters because a request already in flight when credentials are
revoked can still commit one: a session or a passkey. `user enable` signs the
user out everywhere once more, which removes a late session. A late passkey
goes only with `passkey reset`, which is why step 2 comes after `disable`.
Truck devices are not the user's: if the user may have enrolled one, or
learned a device's secret, `olliefms device list` and `device revoke` (or
rotate its secret over HTTP).

Over HTTP, deleting the credentials of a user who holds `owner` (passkeys)
takes `system:admin`, for every caller, that owner included; `users:write`
alone is refused (403 `insufficient_scope`).

## Upgrading past migration 0029

Built-in mode no longer has a session bearer (`/v1/auth`). A person's client
signs in at the authorization server (`IDP_ISSUER`, found through
`/.well-known/oauth-protected-resource`) with the authorization code flow and
PKCE, and sends the access token. Stop servers running an older version before
migrating: the migration deletes every `/v1/auth` session, and the grants made
in one, and a session an older server writes afterwards fails the database's
check.

| A client did | It now gets |
| --- | --- |
| `POST /v1/auth/sign-in`, or any `/v1/auth` path, any method, any credential | 404 `not-found`, naming the protected-resource metadata, in both modes |
| `Authorization: Bearer <session token>` | 401 `invalid_token` (`malformed token`): start the code flow |
| `Bearer olld_...` (the removed API keys) | 401 `invalid_token`, as in external mode |
| The `better-auth.session_token` cookie on `/v1` | Ignored: 401 `unauthenticated` where a caller is needed. The cookie is harmless and is not cleared |
| An open event stream on a session | Ends when the old server stops. Reconnect with a token and `Last-Event-ID` |
| `/v1/me` | No `scopedDown` |
| `/openapi.json` | No `auth.signIn` operation and no `x-own-session-without-scope` |

What stays: passwords, passkeys (registered through the old routes too: the
same table and `RP_ID`), IdP browser sessions and the refresh tokens and
consents made through `/idp`, principals, devices and the username limiter
rows. The email limiter rows go: no sign-in takes an email. One grant can
outlive the migration: an `offline_access` grant made in a legacy session that
was already signed out before the upgrade has no session left, so it cannot be
told from an IdP grant whose browser signed out, and it keeps refreshing. If a
client ever got refresh tokens through a `/v1/auth` session, run `olliefms user
sessions revoke <user>` for its users. `RP_ORIGIN` is no
longer read; a deployment that still sets it boots as before.

**Self-service passkey management is gone.** A user without `users:write` can
no longer add, list, rename or delete their own passkeys. An administrator
issues a one-time passkey enrolment link (`olliefms user passkey reset <user>
--link`, or `POST /v1/idp/users/{id}/links` with `purpose: "passkey-enrol"`),
lists passkeys with `GET /v1/users/{id}/credentials` (`users:read`) and removes
one with `DELETE /v1/users/{id}/credentials/{credId}` (`users:write`, judged by
the same dominance rule for every caller, the user included). A passkey has no
rename. A password was never self-service: an administrator sets one or issues
a password-reset link.

A demotion (fewer roles or extra scopes) reaches a new token at once, and one
already issued when it expires: at most one access-token lifetime
(`IDP_ACCESS_TOKEN_TTL`, 15 minutes by default) for data routes and event
streams. Writes that administer accounts or create something durable judge the
caller's current entitlement. A user with no roles gets no token at all
(`access_denied`). For an immediate cut-off, disable: `olliefms user disable`,
`principal disable` or the admin API refuse every token of that principal on
its next request and end its streams within a heartbeat. `password set` and
`sessions revoke` end the sessions and refresh tokens, not access tokens
already issued.

<a id="new-permissions"></a>A promotion, or a permission an upgrade adds to a role, reaches people when they next
sign in. Renewing a token only ever keeps or narrows what the sign-in was
given, so someone who stays signed in goes without it until they sign out and
in again. To move everyone along after an upgrade, sign them out
(`olliefms user sessions revoke <user>`, or `POST /v1/idp/users/{id}/sign-out`).

For a lost phone, sign the user out everywhere: `olliefms user sessions revoke
<user>` or `POST /v1/idp/users/{id}/sign-out` (`users:write`, the same rules as
every change to a user). The account stays active and keeps its password,
passkeys and consents. If whoever has the phone could sign in again, first set a
new password and remove the phone's passkey (`user passkey reset` removes them
all), and sign out last: removing a passkey ends no session. `user show` and `GET
/v1/idp/users/{id}` then say whether anybody is still signed in: `sessions`
counts the browsers signed in now, and `signIns` those and every app
sign-in that can still renew its access although the session it was made in is over
(an app that signed in twice counts twice). Both
leave out what has run out. `signIns` 0 means signed in nowhere, once the last
access token has expired. Signing out also deletes their push
subscriptions, so the phone stops showing notifications.

## Machine access

There are no API keys. An integration uses a service account: an OAuth client
using the client credentials grant, for exactly the scopes it needs. With an
external identity provider, register it there, as
[External identity provider](#external-identity-provider) describes. In
built-in mode, register it here ([Service accounts](#service-accounts)).

Upgrading from a version with API keys drops the `apikey` table, so every
`olld_` key stops working and cannot be recovered. Stop servers running the
older version first. A bearer with that prefix is
an invalid credential like any other (401). Events and `admin_audit` rows that
keys wrote are kept as they were written, with `apikey` as the actor or
credential kind.

## Truck devices

A device is the tablet in a truck's cab. It belongs to the truck, not to a
driver or to whoever enrolled it, and it works the same in both modes
(capability `auth.device-credentials`). There is no PIN and no lockout: the
device holds a 256-bit secret.

| Route | Scope | What it does |
| --- | --- | --- |
| `POST /v1/devices` | `devices:write` | Enrol `{truckId, name}` for a truck that exists and is not archived (409 `asset-unavailable` otherwise). Answers 201 `{device, secret}`; the secret is shown this once. A truck with a device not revoked cannot be archived. |
| `GET /v1/devices` | `devices:read` | List, ordered by id, `limit` and `cursor` paged, filtered by `truckId`. |
| `GET /v1/devices/{id}` | `devices:read` | One device. |
| `POST /v1/devices/{id}/rotate-secret` | `devices:write` | A new secret, shown once. The old one stops unlocking and every bearer stops working. 409 `device-revoked` for a revoked device. |
| `POST /v1/devices/{id}/revoke` | `devices:write` | Final: bearers stop, streams end within a heartbeat, the principal is disabled. Idempotent. |
| `POST /v1/devices/pairing-codes` | `devices:write` | A one-time code that pairs a tablet within 15 minutes: `{truckId, name}` for a new device, `{deviceId}` for a new secret on one that exists. `GET` (`devices:read`) and `DELETE` `/v1/devices/pairing-codes/{id}` watch and cancel it. |
| `POST /v1/devices/pair` | public | `{code}` gives the tablet `{device, truck, secret}`, once. |
| `GET /v1/settings/support-access` | `system:admin` | When the server's operator looked at how the company is set up, and why ([guide](docs/operations/operator-access.md#helping-a-company)). |
| `GET`, `PATCH /v1/settings/features` | `system:admin` | Which features the company uses ([guide](docs/operations/feature-switches.md)). |
| `GET`, `PATCH /v1/settings/chrome` | `system:admin` | Whether the office app shows the company's own menu and bars ([guide](docs/operations/chrome-modules.md)). |
| `GET`, `PATCH /v1/settings/truck-tablets` | `devices:read`, `devices:write` | What the company's tablets may do, and how often they send their location. |
| `GET`, `PATCH /v1/trucks/{id}/tablet-settings` | `devices:read`, `devices:write` | One truck's own choices over the company's. |
| `GET /v1/me/changes`, `/v1/me/changes/stream`; `PUT /v1/me/health` | the device itself | What has changed of what it shows; and its battery, power, app version and unsent items, shown to the office on the device. |
| `POST /v1/devices/{id}/unlock` | public | `{secret}` gives `{token, expiresAt}`, an `olldv_` bearer for `DEVICE_CREDENTIAL_MINUTES` (default 60). |

Only owners and fleet managers hold `devices:write`; dispatchers can read.
Enrolling or pairing also needs every scope a truck device may hold, the
truck-device bundle (`me:read` and the operational `:self` scopes in
`docs/scopes.md`, column `T`). The device holds the part of that bundle that
the company's settings, or its truck's own, switch on, from its next request
after a change; tablets are never paired again for an upgrade. Settings,
pairing and upgrade notes:
[docs/operations/truck-tablets.md](docs/operations/truck-tablets.md). A device
can never enrol, pair, rotate or revoke a device, or change these settings,
whatever it holds. Enrol, rotate and pairing-code creation refuse an
`Idempotency-Key` (400) and answer with `Cache-Control: no-store`: a secret is
never stored, logged, audited or replayed, and only its SHA-256 is kept.

The device unlocks with its secret and sends `Authorization: Bearer olldv_…`,
unlocking again before the bearer expires. Unlock is limited per client
network (60 a minute, burst 30, before the body is read): a refused unlock is
429 `too-many-requests` with `Retry-After`, which a device must honour, so a
yard of trucks powering on together spreads out over about a minute. A device
must back off on 401 as well (an exponential wait, not a tight retry): the
allowance is the whole client network's, so one device retrying hard empties
it for every truck behind the same yard address. An unlock whose `Origin` a
web page on another site could send (an http or https origin that is neither
this server's nor listed in `CORS_ORIGINS`, `null`, or a repeated or malformed
value) is 403 `forbidden`, and the token and revoke endpoints refuse the same
with `invalid_request`. A device sends no `Origin`, and a hybrid app's webview
sends its own scheme (`capacitor://localhost`, `ionic://localhost`,
`tauri://localhost`), which is allowed. A webview that loads the app from local
files sends `null` and is refused: serve the app from an https origin listed in
`CORS_ORIGINS`, or from an app scheme. An unknown device, a wrong secret,
a revoked device and a disabled one all get the same 401 `unauthorized`. A
bearer that stops working is 401 `invalid_token`. To cut a device off, revoke
it, or disable its principal (`POST /v1/principals/{id}/disable` or
`olliefms principal disable`), which deletes its bearers until it is enabled
and unlocks again. `GET /v1/me` on a device shows its truck and the drivers
seated in it now by name (`roster`, set with `PUT /v1/trucks/{id}/roster`; see
Drivers, trucks and trailers). Enrol, pair, rotate, revoke and
settings changes write `admin_audit` rows and no events.

Upgrading removes the previous per-user device sessions: their table, the
sessions they unlocked, the passkeys they registered and their PIN limiter
rows are deleted, and `/v1/auth/device-sessions` and `/v1/auth/unlock` are
gone. Enrol each tablet again as a truck device. Stop servers running the
older version before migrating.

## Terminals and facilities

Terminals are the fleet's home bases; facilities are the places loads are
picked up and delivered (`/v1/terminals`, `/v1/facilities`; `src/llms.txt` has
the API detail). Who may do what, by role:

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver |
|---|---|---|---|---|---|---|
| Read terminals and facilities | yes | yes | yes | yes | yes | no |
| Create and change facilities | yes | yes | yes | no | no | no |
| Delete facilities | yes | yes | no | no | no | no |
| Create and change terminals | yes | yes | no | no | no | no |

Set up at least one terminal before adding drivers and equipment: the first
terminal created becomes the default, which new drivers, trucks and trailers
get when none is named. The default can be moved to another terminal but never cleared or
archived. A terminal's time zone sets its drivers' pay periods. Put the
terminal at its yard's facility and it takes the facility's time zone, and
follows it when the facility's changes, so set the time zone on the facility,
or let it come from the facility's coordinates once its address is geocoded.
A terminal also holds the default driver pay rates (see Drivers, trucks and
trailers). A terminal that active drivers, trucks or trailers are based at
cannot be archived: move or archive them first.

A facility's address is geocoded in the background (see Background jobs and
geocoding below); coordinates can also be entered by hand. A facility
that a terminal uses cannot be deleted, or archived while that terminal is
active; archive facilities rather than deleting them once loads exist.

A facility can hold its hours (shipping and receiving apart, with holidays),
whether it takes trucks by appointment only, and a drawn outline of its site in
place of the geofence circle. Loads and trips then show a stop booked for when
its facility is closed, dispatch warns of it, hours of service plans wait for a
facility to open, and a truck a few minutes late for a gate that shuts is
reported at once. Its street address and coordinates, with the directions and
phone numbers you mark for drivers, show on each stop of a driver's own trips.
Nothing is refused for them, and no setting is needed:
[docs/operations/facilities.md](docs/operations/facilities.md).

Drivers can leave tips about a stop for the next driver: the right gate,
restrooms, overnight parking, a low wire. Others confirm them or say they are out
of date, a hazard is pushed to trucks already on the way, and the office can
correct or hide any. Tips stay inside the company:
[docs/operations/stop-tips.md](docs/operations/stop-tips.md).

Every create, change and delete is checked against the caller's account as it
is now, not just the access token, so taking a role away or disabling an
account stops that person's terminal and facility changes at once, even with
a token that has not expired. Reading still works until the token expires.

## Drivers, trucks and trailers

Drivers are the people who drive (`/v1/drivers`); trucks and trailers are the
equipment (`/v1/trucks`, `/v1/trailers`). `src/llms.txt` has the API detail
and `docs/operations/drivers-and-assets.md` the admin guide. Who may do what,
by role:

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver |
|---|---|---|---|---|---|---|
| Read drivers, trucks and trailers | yes | yes | yes | no | yes | no |
| Create and change them, seat drivers, hook trailers | yes | yes | yes | no | yes | no |
| Delete them (only before they have any history) | yes | yes | no | no | no | no |
| See and set pay rates (drivers' and terminals') | yes | yes | no | no | no | no |
| See drivers' date of birth and licence number (`compliance:read`) | yes | yes | yes | no | yes | own only |
| See their own driver profile, change its driver-editable fields | - | - | - | - | - | yes |

A truck seats one driver or a team of two (`PUT /v1/trucks/{id}/roster`) and
pulls up to three trailers (`PUT /v1/trucks/{id}/trailers`). Every change is
kept as dated history, and a truck device's actions are credited to the
drivers seated at the time. Link a driver to the person's user account
(`principalId`) so that the driver app shows them their own trips.

Pay rates (per loaded and empty mile, extra stop, detention per hour, free
dwell minutes) are set on each terminal as defaults, and on a driver only
where that driver is paid differently. So is the pay method: by the mile (the
default), a percent of the loads' revenue, by the hour, or flat per trip
(`docs/operations/trips.md`, "Pay methods"). They are hidden from anyone without
`pay:read` (dispatchers and drivers), and only `pay:write` sets them.

A driver profile holds contact and licence details, CDL class and
endorsements, medical card expiry, classification (company driver,
owner-operator or lease-purchase), hire and termination dates and date of
birth, and two things
the driver declares: whether they travel with a pet and whether they smoke.
The driver, signed in with their own account, may change only the
driver-editable fields (phone, email, pet, smoking, emergency contact,
mailing address) through `PATCH /v1/me/driver`; everything else is the fleet's. `GET /v1/me/driver`
shows the driver their profile and lists the fields they may edit in
`editableFields`, so an app can tell which to offer. The list is one constant
in the code (`src/drivers/editable.ts`) and is not a setting.

Drivers and truck devices also hook and drop trailers on their own truck
(`PUT /v1/me/equipment/trailers`), adding a third party's trailer the fleet
has never recorded on the spot for the office to check, and see their truck,
its trailers, open defects and maintenance due at `GET /v1/me/equipment`.
Each person may set an optional time zone, distance unit and language
(`PATCH /v1/me`); apps use the device's own otherwise, and the server uses
the person's zone, then their home terminal's, then the company's for what it
writes them. With the built-in sign-in, `POST /v1/me/sign-out-everywhere`
signs a person out of OllieFMS on every device and stops push messages to
them; with an external identity
provider that route does not exist. Migration 0053 adds this; no setting.
Since migration 0054 a trailer's unit number is unique per owner, so a
Landstar trailer may share a number with one of your own; no setting.
Guide: [docs/operations/drivers-and-assets.md](docs/operations/drivers-and-assets.md#drivers-hooking-trailers).

A driver's date of birth and licence number are shown only to callers holding
`compliance:read` (owners, fleet managers, dispatchers and safety), and to the driver
on their own profile. A service account or external identity provider token
with `drivers:read` alone gets drivers without them.

A driver's termination date is kept apart from archiving, because a driver's
file must be kept three years after employment ends; from that date the driver
cannot be seated in a truck. Trucks record who owns them (the fleet, a leasing
company or an owner-operator); trucks and trailers record when their annual
inspection is due and their registration runs out, and
`?complianceDueBy=<date>` lists those falling due. Dropping a trailer can name
the facility it was left at, so pool and drop-and-hook trailers can be found
(`GET /v1/trailers?droppedFacilityId=`). A seat or hitch change entered late
can take effect up to 7 days back (`effectiveAt`), so device actions are
credited to the right drivers. `docs/operations/drivers-and-assets.md` has the
detail.

Archive drivers and equipment you no longer use; delete is only for a record
created by mistake that has no history. Archiving a driver does not disable
their user account: it reaches none of the driver's records, but it can still
sign in. When someone leaves, disable their account too (`olliefms user
disable <user>`, or `POST /v1/principals/{id}/disable`). Writes are checked against the
caller's account as it is now, as for terminals. This feature adds no setting.

## Customers, loads and invoices

Customers are the bill-to parties (`/v1/customers`), with their billing
terms; loads are their orders, with planned pickups and deliveries and the
revenue lines (`/v1/loads`); invoices bill loads (`/v1/invoices`).
`src/llms.txt` has the API detail and `docs/operations/loads-and-customers.md`
the admin guide. Who may do what, by role:

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver |
|---|---|---|---|---|---|---|
| Read loads | yes | yes | yes | yes | no | no |
| Create and change loads | yes | yes | yes | no | no | no |
| See the load number and driver instructions of loads on own trips | yes | yes | yes | no | no | yes |
| Read and change customers | yes | yes | yes | yes | no | no |
| See and set revenue lines (`rates:read`, `rates:write`) | yes | yes | yes | yes | no | no |
| Issue, correct and void invoices; mark one paid in full (`loads:invoice`) | yes | yes | yes | yes | no | no |
| See invoice and customer totals (`rates:read`) | yes | yes | yes | yes | no | no |
| Cancel and reinstate loads | yes | yes | yes | no | no | no |
| Delete loads (not once invoiced, nor once on a trip) | yes | yes | no | no | no | no |

A load's status is open, cancelled or invoiced. Whether it is on a trip and
when it was delivered come from its trips (each stop shows the trip carrying
it and the actual times there, and the load shows `deliveredAt`), so they can
never disagree. A TONU (truck ordered, not used) is a cancellation reason;
a load cancelled as a TONU can still be invoiced for the TONU fee. An
administrative load can be invoiced any time. A freight load is invoiced once
every delivery stop has been departed on a trip. An invoiced load is closed
except for its notes, its tags and new revenue lines until the invoice is
voided. A load a trip still
carries cannot be cancelled until that trip is cancelled or its stops are
taken off it.

An invoice is its own record: a number unique for ever (`INV-<year>-<n>` unless
you give your own, which suits numbering carried on from an accounting
system), an invoice date, a due date from the customer's payment terms, and
the bill-to details and revenue lines copied in when it is issued, so editing
the customer later never changes an invoice that went out. Voiding keeps the
invoice under its number and frees the load to be corrected and billed again.
One invoice can bill several loads of a customer (a summary invoice), and a
charge found after billing (detention, a lumper, a layover) is added to the
load as a new revenue line and billed on a supplemental invoice numbered after
the original (`1001-S1`), without voiding what went out. Every revenue line
shows the live invoice that bills it, and a billed line never changes while
that invoice stands. An invoice owed in part or in full past its due date shows
as overdue; see [Receivables](#receivables) for payments. A customer may require documents (a POD, a BOL) before its loads
are invoiced; see [Documents](#documents-and-driver-resources). Customers carry payment terms (net days), invoice email
addresses, MC and DOT numbers and a credit limit, which is shown against what
the customer owes and has booked but never blocks a load.

Each invoice is rendered as a PDF with the company's name and logo when it is
issued, and again when its number, dates or notes change; every version is
kept. Each customer says how its invoices go: by email (one PDF of the invoice
and the documents the customer requires, or each file apart), through the
customer's portal or by mail (uploaded or posted by hand, then recorded with
the confirmation or tracking number), or not at all (`none`: a record of what
is owed, for a carrier paid on its own settlement after the paperwork goes
in). Sending is by hand (`POST /v1/invoices/{id}/send`), in one call with
issue, or automatically on issue for a customer set to. Every sending is
recorded on the invoice, and a refused email raises
`invoice.delivery_failed`. Email needs a sender set up (see
[Email and branding](#email-and-branding)); this adds no setting. Migration
0057 adds the PDF and delivery tables and the delivery columns on customers.
Migration 0058 links invoices to their loads through a table of their own
(summary and supplemental invoices) and adds no setting; see the operations
guide for upgrading.
The admin guide:
[docs/operations/invoice-delivery.md](docs/operations/invoice-delivery.md).

Every change to a load changes only the fields it names. Changing a stop's
notes, for instance, never touches the load's miles or its other stops, and a
stop keeps its id through every edit. Revenue lines work the same way: an
edit names lines by id, and a line keeps its id through edits, cancelling and
reinstating. Reinstating a cancelled load whose lines were replaced while it
was cancelled (by a TONU fee, say) puts the booked lines back, so it needs
`rates:write` as well as `loads:cancel`. Appointment times are kept in each
stop's time zone, the facility's by default, so a pickup in Texas and a
delivery in Georgia show their local times.

Load numbers left out are given as `LD-<year>-<n>`. A load number is unique
per customer among loads that are not cancelled, so a cancelled load can be
tendered again under its number. Customers are archived, never deleted; an
archived one keeps its loads and gets no new ones. Writes are checked against
the caller's account as it is now, as for terminals. This feature adds no
setting. Upgrading past migration 0040 moves every invoiced load's number and
date onto an invoice record and the single billing email into the invoice
email list; see the operations guide.


## Receivables

Money received is recorded as payments (`/v1/payments`): one check, ACH or
wire, put against one or many invoices of its customer, with any short pay,
discount, write-off or bad debt the remittance shows (each with a reason). An
invoice is issued, partial or paid from what is still owed; what a payment
does not pay stays on account as the customer's credit, to apply later or
refund. Nothing is edited or deleted: a bounced check is voided, a wrong
application reversed, and the record stays. A remittance (pasted as CSV or
sent as lines) is matched to invoices still owed by invoice number, load
number, the customer's reference or a pickup or delivery number, ignoring
case and punctuation, with a suggestion for each line. Aging is worked out as
of any day from the dated records (money is never dated before its invoice). Each customer has an
account (owed, credit, aging, how fast it pays, its short pays) and statements
that are kept as sent. Collection notes record each call, with a promised day
and a follow-up day; `receivables.follow_up` reminds billing once a day when
either comes due.

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver |
|---|---|---|---|---|---|---|
| Read payments, aging, accounts and statements (`revenue-settlements:read`) | yes | yes | no | yes | no | no |
| Record, apply, void and refund payments; adjust invoices; collection notes; statements (`revenue-settlements:write`) | yes | yes | no | yes | no | no |

The one-invoice shortcut (`PUT /v1/invoices/{id}/payment`) stays with
`loads:invoice` and records a payment for the invoice's balance; it never
takes a recorded payment off. `revenue-settlements:read` shows invoice
amounts in receivables reports even without `rates:read`. Migration
0059 turns every invoice recorded as paid into such a payment and adds no
setting; statements are emailed through the email sender (see
[Email and branding](#email-and-branding)). The admin guide:
[docs/operations/receivables.md](docs/operations/receivables.md).

### Statements from a carrier

A company leased to a carrier records the statements it gets
(`/v1/carrier-statements`, with the scopes above): what each load really paid
beside what it was booked at, and what was taken off. Recording one pays the
invoices, enters the costs as approved expenses and posts to the books;
voiding takes it back. Delivered loads that no statement paid are pointed out.
Migration `carrier_statements` adds the tables and, where the books are open,
three accounts; there is no setting. The admin guide:
[docs/operations/carrier-statements.md](docs/operations/carrier-statements.md).

## Factoring

Factoring companies are records (`/v1/factors`) with their remit-to and the
terms you expect (advance, fee, reserve, recourse days). A customer is
factored, no-buy or direct; a factored customer's invoices are assigned to
the factor when issued, print the factor's remit-to with a notice of
assignment, and go to the factor on schedules of accounts instead of to the
customer. A schedule is submitted by email (the schedule PDF and each invoice
with its required documents), recorded as uploaded to the factor's portal, or
handed to a module that connects the factor's own system. Funding is recorded
against the deposit, which must balance to the cent, and writes advance, fee
and reserve entries to the factor's ledger; reserve releases, chargebacks and
fees follow, and a chargeback hands the invoice back for direct collection.
`factoring.recourse_due` warns 15 days before a recourse factor may charge an
unpaid invoice back. Notices of assignment are tracked per customer and
factor, and each factor has a cost summary (what factoring really costs, per
customer).

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver |
|---|---|---|---|---|---|---|
| Read factors, schedules, the ledger (`revenue-settlements:read`) | yes | yes | no | yes | no | no |
| Set up factoring, build, submit and fund schedules, ledger entries (`revenue-settlements:write`) | yes | yes | no | yes | no | no |

No environment variable. Migration 0060 adds the tables; nothing existing
changes. A factor's own system is connected through a module with a
factoring backend (module interface 0.3.0, see [Modules](docs/operations/modules.md)).
The admin guide: [docs/operations/factoring.md](docs/operations/factoring.md).
## Trips

A trip is one run of a truck and its driver (or team) through a list of stops
(`/v1/trips`). A trip stop is either one of a load's planned stops, so one trip
can carry several loads and one load can be relayed across trips, or a stop of
the trip's own (relay, empty move, fuel, terminal, maintenance, waypoint). The
load keeps the plan; the trip stop records what happened: ETA, arrival,
departure, or that it was skipped. `src/llms.txt` has the API detail and
`docs/operations/trips.md` the admin guide. Who may do what, by role:

| | Owner | Fleet manager | Dispatcher | Driver or truck device |
|---|---|---|---|---|
| Read every trip and its stops | yes | yes | yes | own trips only |
| Create and change trips, change stops, dispatch, cancel, complete | yes | yes | yes | no |
| Record ETA, arrival and departure at stops | yes | yes | yes | own trips only |
| See and set trip pay rates and pay (`pay:read`, `pay:write`) | yes | yes | no | no |
| Delete a trip never dispatched | yes | yes | no | no |

A trip's status follows from what has been recorded: planned, assigned (a
truck and a driver), dispatched, in transit (the first pickup departed),
delivered (every stop departed or skipped), completed (closed by the office)
or cancelled. A TONU is a trip cancelled with reason `tonu` after dispatch,
before the truck has left any stop; it does not cancel the load, which is cancelled as a
TONU on its own. A trip that names the trip before it (`previousTripId`) is
dispatched by itself when that trip delivers, if it has the same truck or
driver. The stop list can be edited in place at any time: stops already
reached stay first, and the rest can be added, removed, reordered, relabelled
or skipped. Miles are entered by hand, and pay is worked out per driver from
the trip's, else the driver's, else the terminal's rates; detention counts at
pickups and deliveries from the later of arrival and appointment, and a TONU
pays a flat `tonuPay` with no loaded miles. A truck later than
`lateGraceMinutes` for its appointment earns no detention there. Set
`tonuPay` and `lateGraceMinutes` on each terminal after upgrading. Rates are
copied onto a trip when it is dispatched, so a later raise never reprices it.
Drivers paid by percent share each load's revenue by line type (a relay by
loaded miles), drivers paid hourly are paid the trip's hours or the hours
the office enters, and flat pay is an amount per trip.
A stop's appointment can be left to be scheduled; a trip is dispatched once
its first stop is booked. A driver or truck
on a dispatched or moving trip cannot go out on another, and one on any open
trip cannot be archived. This feature adds no setting.

## Positions and check calls

Trucks and drivers send positions (`/v1/positions`): a truck device its
truck, a driver's own app the driver (credited to the truck they sat in), a
telematics integration any truck it names. Positions live in their own table
and never in the event journal. Check calls (`/v1/trips/{id}/check-calls`)
are status reports on a moving trip (en route, at a stop, delayed with a
reason, issue), with a place, notes, a reefer reading, the driver's hours of
service and an ETA that is also
written to the stop; they are a log and never change. When a truck stays
inside its current stop's facility geofence, the stop records its arrival at
the moment the truck entered, and its departure when it leaves; a time a
person entered always wins, and clearing one keeps the geofence off that
stop. A stop whose ETA is past its appointment shows `runningLateMinutes`, unless it
is within the grace a loose customer, a load or a stop was given
(`arrivalGraceMinutes`). A
new facility without coordinates takes its state's time zone at once when
the state lies in one zone (`timezoneSource: state`), until geocoding gives
the zone at its coordinates.

| | Owner | Fleet manager | Dispatcher | Driver or truck device |
|---|---|---|---|---|
| Read positions and the fleet map | yes | yes | yes | no |
| See where the truck of a trip is now | every trip | every trip | every trip | own trip, while under way |
| Send own positions | with a driver profile | with a driver profile | no | yes |
| Record and read check calls | every trip | every trip | every trip | own trips only |

Sending positions for any truck (`positions:write`) is for a service account
only. Settings, with their defaults:

| Variable | Default | |
|---|---|---|
| `GEOFENCE` | `on` | `on` records arrivals and departures, `arrival` arrivals only, `off` neither |
| `GEOFENCE_RADIUS_METERS` | `400` | For a facility that sets no `geofenceRadiusMeters` (50 to 5000) and has no `geofencePolygon` |
| `GEOFENCE_DWELL_SECONDS` | `120` | How long inside (or outside) before it counts |
| `POSITION_RETENTION_DAYS` | `180` | Older positions are deleted daily; `0` keeps them. A fleet with an IFTA profile keeps its own trucks' positions 52 months |
| `POSITION_MIN_INTERVAL_SECONDS` | `5` | Of a sender's points for one truck or driver closer together than this (0 to 60), one is kept; `0` keeps them all |
| `POSITION_HOURLY_LIMIT` | `20000` | Points stored per hour from one truck device or driver's app, then 429; `0` for no limit. Service accounts are not limited |

The three geofence settings are the instance's values; a tenant may set its own
(`PATCH /v1/settings/fleet` or `olliefms tenant settings set`,
docs/operations/tenancy.md).

The geofence and pruning are background jobs, so some instance needs
`JOBS=on`. Migration 0041 marks every actual time already recorded as
entered by hand. Set `GEOFENCE=arrival` or `off` before upgrading if drivers
should keep recording departures themselves. The admin guide, with how to
look into a stop that did not arrive by itself:
[docs/operations/positions-and-check-calls.md](docs/operations/positions-and-check-calls.md).

## Notifications, push and webhooks

The server tells people what they need to know: the office when a stop is
running late or a check call reports a delay or an issue, a driver when a
trip is dispatched to them or changes (and what changed), and safety staff (and each driver, for
their own licence and medical card) when a compliance date is coming up, and
whoever keeps the maintenance when a truck or trailer's service falls due.
Each person reads theirs in the app (`/v1/notifications`), chooses per type
whether it also comes by push or webhook (`/v1/me/notification-settings`),
can register browsers and phones for Web Push (`/v1/push/subscriptions`), and
can register their own HTTPS webhooks (`/v1/webhooks`), which get the same
notifications as signed JSON ([Standard Webhooks](https://www.standardwebhooks.com)).

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver |
|---|---|---|---|---|---|---|
| Running late, check call delayed or issue | yes | yes | yes | yes | no | no |
| Trip dispatched or changed | no | no | no | no | no | own trips |
| Compliance expiring | yes | yes | yes | no | yes | own licence and medical card |
| Maintenance due soon or overdue | yes | yes | yes | no | yes | no |
| A driver reported a defect | yes | yes | yes | no | yes | no |
| An inspection report lists a new defect | yes | yes | yes | no | yes | no |
| A driver added a trailer nobody recorded | yes | yes | yes | no | yes | no |
| A driver hooked a trailer recorded on another truck | yes | yes | yes | yes | no | no |
| Settlement statement approved | no | no | no | no | no | own |
| Settlement pay due, escrow interest or return due | yes | yes | no | yes | no | no |
| Own webhooks | yes | yes | yes | yes | yes | yes |
| Every webhook (list, turn off) | yes (`system:admin`) | no | no | no | no | no |

Truck devices get no notifications; the driver seated in the truck does.

Push needs `VAPID_SUBJECT` set; webhooks are on unless `WEBHOOKS=off`, and
never reach private addresses. Dispatch now refuses a trip whose driver,
truck or trailer has an expired compliance date, or while a blocking permit,
filing or policy has run out (409 `compliance-expired`).
Settings, egress, upgrade notes and how to look into a notification or a
webhook that did not arrive, with the `olliefms webhook` and
`olliefms push rotate-key` commands:
[docs/operations/notifications-and-webhooks.md](docs/operations/notifications-and-webhooks.md).

## Email and branding

The server sends email as a core service: broker tracking is its first user,
and notifications, dispatch messages and invoice delivery will use it too.
The operator sets the default SMTP relay (`EMAIL_PROVIDER`, `EMAIL_FROM`,
`SMTP_*`); each company (tenant) can use its own SMTP server instead and set
its display name, Reply-To and logo, which email and the public tracking page
show. A message is queued with the change that wants it and sent by a
background job, retried for about a day, logged without its body, and an
address refused for good is suppressed.

| | Owner | Others |
|---|---|---|
| Own SMTP server, brand, logo and [theme](docs/operations/email-and-branding.md#the-companys-own-theme) (`COMPANY_THEMES`), test message, email log, suppressions (`/v1/system/email`, `/v1/system/brand`) | yes (`system:admin`) | no |

Settings, egress (SMTP is plain TCP, not through `HTTPS_PROXY`), upgrade
notes and how to look into a message that did not arrive, with the
`olliefms email` commands:
[docs/operations/email-and-branding.md](docs/operations/email-and-branding.md).

## Broker tracking

A load can be shared with the customer (a broker or shipper) through tracking
links: a public page and its JSON on the company's own address, showing the
carrier's name and logo, the load and reference numbers, a status, each stop's
appointment, ETA, arrival and departure, and where the truck is while the load
is under way (the town it is near, "Near Jackson, TN", and a point rounded to
about 1 km unless the load's precise switch is on). Town names ship with the
server, so no outside service learns where a truck is.
Never the driver, the truck, rates, documents or notes. A customer's defaults
(share or not, precise or not, and who gets a link) are copied onto each new
load; the office turns a load's tracking off and on (off pauses every link),
adds and revokes links, copies a link's URL at any time, and emails a link
with a one-click unsubscribe.

Changes are also pushed: on dispatch, each arrival and departure, check calls,
ETA moves of 30 minutes or more, delivery and cancellation (and, if asked, the
truck's position at an interval), a customer's webhooks get a signed POST with
the load's view and a link, and each email link gets a message, combining
updates into at most one every 10 minutes and stopping on unsubscribe.
Whoever holds a shared link can also sign up on the page for that load's
updates by email (confirmed by the address's owner first) or webhook (which
must pass a signed check first); revoking the link ends those sign-ups.

The town names are public domain data: the U.S. Census Bureau's places (2025
TIGER/Line® shapefiles and the 2020 census) as published by the U.S. Geological
Survey, a few island towns from the USGS Geographic Names Information System,
and Natural Earth for Canada and Mexico. None of them endorses OllieFMS.

| | Owner, dispatcher | Others |
|---|---|---|
| A load's tracking (`/v1/loads/{id}/tracking`) | read and change (`loads:read`, `loads:write`) | with those scopes |
| A customer's tracking defaults (`/v1/customers/{id}/tracking`) | read and change (`customers:read`, `customers:write`) | with those scopes |
| A customer's tracking webhooks (`/v1/customers/{id}/tracking/webhooks`) | read and change (`customers:read`, `customers:write`) | with those scopes |
| The page `/track/{token}` and `/v1/tracking/{token}` | anyone with the link | anyone with the link |
| Sign-up for a load's updates (`/track/{token}/updates`, `/v1/tracking/{token}/subscriptions`, `/v1/tracking/{token}/webhooks`) | anyone with an active link | anyone with an active link |

Settings (`TRACKING_EXPIRE_AFTER_DELIVERY_DAYS`, `TRACKING_MAX_DAYS`, both per
tenant; webhooks follow `WEBHOOKS`, `WEBHOOK_ALLOW_HTTP`,
`WEBHOOK_ALLOWED_CIDRS` and `WEBHOOK_LOG_RETENTION_DAYS`), egress, limits,
privacy and how to look into a link or a webhook:
[docs/operations/tracking.md](docs/operations/tracking.md).

## Documents and driver resources

Documents (`/v1/documents`) are the papers of the business: rate
confirmations, BOLs, PODs, lumper, scale, fuel, toll and parking receipts,
receipts for repairs and parts, permits, registrations, insurance cards,
manuals and policies. A document has one or more pages (PDF, JPEG, PNG, HEIC,
WebP or TIFF, told by their bytes) and links to the loads, stops, trips,
drivers, trucks, trailers and customers it is about. Files are stored once by
their SHA-256, on local disk or in an S3-compatible bucket. A document with
an audience is a driver resource: shown to every driver, one driver, a
terminal's drivers, whoever is seated in a truck now, or whoever has a trailer
hitched now, so access follows the roster. Every page served is logged. The list
says what each is about by name, and `?linked=false` finds the ones no record uses
([decisions](docs/design/document-lists.md)).

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver or truck device |
|---|---|---|---|---|---|---|
| Read and download | all | all | all | all | all but money documents | own trips and resources |
| Upload and change | yes | yes | yes | yes | yes, but no money documents | receipts, BOLs, PODs on own trips |
| Archive | any | any | own upload, within a day | own upload, within a day | own upload, within a day | own upload, within a day |

Money documents (rate confirmations, accessorials, invoice backup) also need
`rates:read`. A customer's `requiredDocuments` (with a fleet default at
`/v1/settings/required-documents`) must be on a delivered freight load before
it can be invoiced; a waiver with a reason issues anyway. Documents are
archived, not deleted, through the API; `olliefms document purge
--archived-before YYYY-MM-DD [--dry-run]` deletes old archived ones for good.
Settings, with their defaults:

| Variable | Default | |
|---|---|---|
| `DOCUMENT_STORE` | `fs` | `fs` (local disk) or `s3` (an S3-compatible bucket, with `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE`) |
| `DOCUMENT_STORE_PATH` | `./data/documents` (image: `/var/lib/olliefms/documents`) | `fs` only. Mount a volume here and back it up with the database |
| `DOCUMENT_MAX_MB` | `25` | One upload, every page together (1 to 200). A proxy in front must allow it, and the server holds up to about twice this in memory per upload |
| `DOCUMENT_LINK_TTL_SECONDS` | `300` | How long a signed page link works (30 to 3600) |
| `DOCUMENT_ACCESS_LOG_RETENTION_DAYS` | `365` | Older access log rows are deleted daily; `0` keeps them |

With `fs`, every instance must share the directory; use `s3` across hosts.
docker-compose.yml mounts a `documents` volume. Migration 0042 adds the
tables and requires no documents of existing customers. The admin guide,
with S3 permissions, backups and purging:
[docs/operations/documents.md](docs/operations/documents.md).

## Expenses

Expenses (`/v1/expenses`) are one ledger for everything the fleet and its
drivers pay for: fuel, tolls, scales, lumpers, parking, repairs, parts,
supplies, permits, washes. Each records who paid (the company or the driver),
who carries the cost (the fleet or the driver: an owner-operator's own fuel on
the fleet card is theirs, from their classification), and what it belongs to
(driver, truck, trailer, trip, load). Receipts are linked
[documents](#documents-and-driver-resources). A driver records their own from
the road, and the server fills in the trip and truck they were on; the office
approves, partly approves or rejects each one, and a rejected one is fixed and
resubmitted. What an expense does to the driver's pay (a reimbursement or a
deduction) follows from that and is never typed in; a review that changes pay
needs a receipt or a waiver with a reason. `/v1/expenses/totals` adds up a
period by category, truck, trailer, trip, driver or load; reviewed expenses
with a pay effect go on the driver's settlement statement, and one the driver was
paid back for some other way is recorded as such
(`/v1/driver-reimbursements`). Trips and loads show their
approved expenses, and a load lists the billable ones (a lumper to bill back)
with whether a revenue line bills each.

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver |
|---|---|---|---|---|---|---|
| Read expenses and totals | yes | yes | yes | yes | no | own |
| Record and change | yes | yes | yes | no | no | own, until approved |
| Approve, reject, void | yes | yes | yes | no | no | no |
| See reimbursements and deductions (`pay:read`) | yes | yes | no | no | no | own |
| Record a driver paid back outside a statement | yes | yes | no | yes | no | no |
| Delete a submitted expense | yes | yes | no | no | no | own |

This feature adds no setting. Migration 0044 adds the `expense` table and a
document link to it. The `fuel:*` and `tolls:*` scopes are gone from the
catalog (fuel and tolls are expense categories); remove them from an external
identity provider's role mappings. Migration 0120 adds the payments outside
statements. The admin guide:
[docs/operations/expenses.md](docs/operations/expenses.md).

### Tolls plaza by plaza

A toll company's CSV file (Bestpass, PrePass, an E-ZPass agency) becomes toll
charges (`/v1/tolls`), each matched to its truck, driver and trip by transponder,
plate or unit number, and checked for duplicates and against where the truck was.
What looks wrong waits for a person; the rest becomes one toll expense per trip.
Whoever records expenses handles tolls. No setting and no outside service;
migration 0117 adds the tables. The admin guide:
[docs/operations/tolls.md](docs/operations/tolls.md).

## Driver settlements

A settlement statement (`/v1/settlements`) is what a driver is paid for a pay
period: their trips' pay (per mile, percent, hourly or flat, as worked out on
each trip), reimbursed and charged-back expenses, one-off pay adjustments
(`/v1/pay-adjustments`: bonuses, advances, chargebacks, escrow withdrawals) and
recurring deductions (`/v1/pay-deductions`: insurance, ELD, truck lease,
loans, escrow deposits), with escrow accounts (`/v1/escrow-accounts`) kept
alongside. Pay periods come from each terminal's pay schedule, else the
fleet's (`/v1/settings/pay-schedule`). The office starts drafts (one driver,
or every driver at once), holds items over, and approves: the statement gets
its number, its lines are stored, the driver is told, and what it counts is
locked until it is reopened. A shortfall carries to the next statement; a paid
statement is corrected by an adjustment on the next one. A driver an
owner-operator hired can be paid on that owner-operator's statement.

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver |
|---|---|---|---|---|---|---|
| Read statements, adjustments, deductions, escrow | yes | yes | no | yes | no | own approved statements, deductions and escrow |
| Draft, approve, reopen, pay; keep adjustments, deductions, escrow and the fleet pay schedule | yes | yes | no | yes | no | no |

This feature adds one tenant setting (the fleet's pay schedule) and no
environment variable. Migration 0056 adds the settlement, adjustment,
deduction and escrow tables and the pay schedule columns on terminals. The
`driver-settlements:*` scopes are now enforced and the `billing` role holds
`driver-settlements:read` and `:write`; map them in an external identity
provider's roles. A statement downloads as a PDF
(`GET /v1/settlements/{id}/pdf`), with the rated freight bill behind percent
pay. The admin guide:
[docs/operations/settlements.md](docs/operations/settlements.md).

Drivers, trucks and trailers can be grouped in fleets, and the company can set its
own time zone (`PUT /v1/settings/time-zone`, `terminals:write`):
[docs/operations/fleets.md](docs/operations/fleets.md).

How drivers are paid is kept in pay plans, for the company, a fleet or one driver:
[docs/operations/pay-plans.md](docs/operations/pay-plans.md).

Company drivers can be paid per diem, by the day or by the mile, for the days
they are away overnight. The server counts the days from truck locations and
trips and splits what is over the IRS limit off as taxable pay. Off until a
company sets its terms (`PUT /v1/settings/per-diem`, `pay:write`):
[docs/operations/per-diem.md](docs/operations/per-diem.md).

A company can guarantee its drivers a minimum for each week or pay period, in
dollars or in miles. A statement that falls short is made up, days the driver
wasn't available lower it, and a trip paid later gives back what was already
made up for its days. Off until a company sets its terms
(`PUT /v1/settings/minimum-pay`, `pay:write`):
[docs/operations/minimum-pay.md](docs/operations/minimum-pay.md).

Bonus programs pay drivers for safety, on-time stops, paperwork, fuel economy, clean
inspections, referrals, anniversaries and more, by the mile, a set amount or a percent of
trip pay. The server keeps score from the trips, a new driver safety record and monthly
measures; the office approves what is paid. Nothing is paid until a company sets up a
program (`POST /v1/bonus-programs`, `pay:write`). `compliance:read` and `:write` now also
cover the safety record: [docs/operations/bonuses.md](docs/operations/bonuses.md).

## Maintenance

Maintenance (`/v1/maintenance`) keeps work orders on trucks and trailers: open
one, start it, complete or cancel it, or record work already done. A record
can hold its unit out of service until the work is done, and completing an
annual inspection moves the unit's inspection due date on a year. What the
work cost is the expenses that name the record (parts, labour, a tow), so
money stays in one ledger; `/v1/maintenance/costs` adds it up by truck or
trailer, with cost per mile, or by category. Programs
(`/v1/maintenance/programs`) are preventive maintenance schedules shared by
many units, each service due every so many miles, engine hours or days;
`/v1/maintenance/due` lists what is due soon or overdue, the office is told
once a day (`maintenance.due`), and dispatch warns of an overdue service
without blocking. Drivers and truck devices report defects from the road
(`POST /v1/me/defects`, with photos); an unsafe one takes the unit out of
service at once and the office is told. A work order naming the defect
resolves it, the office can close one that needs no repair, and the next
driver acknowledges open defects before driving. Drivers also sign whole
pre-trip and post-trip inspection reports for the truck and its trailers
(`/v1/me/inspections`), with or without signal, and the next driver reviews and
signs them: [docs/operations/inspection-reports.md](docs/operations/inspection-reports.md).

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver |
|---|---|---|---|---|---|---|
| Read records, programs, what is due | yes | yes | yes | no | yes | no |
| Open, work, complete, cancel; manage programs | yes | yes | yes | no | yes | no |
| Delete a record entered by mistake | yes | yes | no | no | no | no |
| See costs (`expenses:read` too) | yes | yes | yes | no | no | no |
| Sign and review inspection reports (with a driver profile) | yes | yes | yes | no | yes | yes |
| Report a defect on own equipment; see its defects and what is due | yes | yes | yes | no | yes | yes |

Settings: `MAINTENANCE_DUE_SOON_DAYS` (14), `MAINTENANCE_DUE_SOON_MILES`
(1000) and `MAINTENANCE_DUE_SOON_ENGINE_HOURS` (50) say how early a service
is due soon; a tenant may set its own. Migration 0052 adds the maintenance
tables and an expense and document link to records. The admin guide:
[docs/operations/maintenance.md](docs/operations/maintenance.md).

## Permits, filings and insurance

Compliance records (`/v1/compliance/records`) keep every paper a carrier
holds and renews: permits (oversize and overweight, trip and fuel permits,
the Kentucky, New York, New Mexico, Oregon and Connecticut weight-distance
and highway-use permits, CARB Clean Truck Check, TWIC), filings (UCR, the
IFTA licence, IRP cab cards, the 2290 Schedule 1, hazmat registration, SCAC)
and insurance policies with their coverage lines and limits. Each is held by
the company, a truck, a trailer, a driver or a carrier the trucks are leased to, carries its scans as documents,
and has a status worked out from its dates. Renewing one records the next
term as a new record and keeps the old one as history. The compliance scan
says when one is about to run out, dispatch refuses a trip while a blocking
paper (UCR, IFTA licence, 2290, auto liability) has run out, and warns of the
rest, including a stop in a weight-distance state with no permit on file.
A company policy can list the units and drivers it covers, loads carry a
cargo value and a hazmat flag, and customers their insurance requirements;
dispatch warns of a unit off the schedule, an owner-operator without their
own cover, freight worth more than the cargo cover, hazmat without a
registration or an endorsed driver, and a customer requirement not met. A
policy's certificate of insurance can be emailed to a customer, or asked of
the agent, from the policy. Drivers and truck devices read their permit
book at `/v1/me/permit-book` (or as one PDF): the cab's papers for the truck
they are in now, and what an inspector would find missing.

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver |
|---|---|---|---|---|---|---|
| Read records (`compliance:read`) | yes | yes | yes | no | yes | no |
| Create, change, renew, archive, schedules, certificates (`compliance:write`) | yes | yes | no | no | yes | no |

No settings of its own (`COMPLIANCE_NOTICE_DAYS` sets the reminders; sending
certificates needs email). Migration 0061 adds the tables, a document link
kind and an `insurance` expense category; 0062 adds schedules, customer
requirements, the load's cargo value and hazmat flag, the
`certificate_of_insurance` document type and the `certificate` email purpose. The admin guide:
[docs/operations/compliance.md](docs/operations/compliance.md).

### Leases to a carrier

A company whose trucks run under another carrier's authority records the lease
(`/v1/leases`, with the scopes above): the carrier with its address and MC and
DOT numbers, the trucks on it with their dates, and the signed agreement. The
carrier's permits, filings and insurance are entered once and count for every
truck leased to it, in the crew's permit book and at dispatch, for as long as
the lease lasts. Migration 0119 adds the tables; there is no setting. The admin
guide: [docs/operations/leases.md](docs/operations/leases.md).

## IFTA fuel tax

Once a fleet sets up IFTA (`PUT /v1/ifta/profile`: the base state and the
IFTA licence record), the server works out every truck's miles in each state
and province, every hour, from its positions: a truck device, the driver app
or a telematics integration. State and province boundaries ship with the
server (public domain: the U.S. Census Bureau's state lines as published by
the U.S. Geological Survey, and Natural Earth for Canada and Mexico), so
nothing is looked up outside.
Odometer readings, when the positions carry them, give the totals; GPS gives
the split. Gaps in the positions are counted and marked, border crossings are
logged, and a trip sheet entered by hand replaces the GPS days it covers, with
exempt miles and the reason. Each truck says who reports its fuel tax: this
fleet (`own`), the carrier it is leased onto (`carrier`), or nobody (`none`).

The quarterly return is worked out live from those miles, fuel expenses and
the tax rates the operator loads for the whole instance (`olliefms ifta rates
import <csv>`): MPG per fuel type, taxable and tax-paid gallons, tax and
surcharge per state and province, and warnings to clear first (fuel bought
where the truck never was, missing rates, estimated miles). Recording a
filing freezes it; later changes show as "changed since filed" with the
difference, and filing again records an amendment. A filing's confirmation
number, amount paid and notes can be corrected later; its figures can't. For owner-operators
leased to a carrier that files, the carrier check sets the fuel tax their
own miles and fuel come to against what the carrier charged (`fuel_tax`
expenses). The return prints as CSV or PDF, the audit package bundles the
GPS days, crossings, trip sheets and fuel purchases as CSV files in one ZIP,
each truck's raw GPS readings download as CSV, and `ifta.due` reminds the
office 15 days before an unfiled return is due.

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver |
|---|---|---|---|---|---|---|
| Read profile, miles, days, trip sheets (`ifta:read`) | yes | yes | no | yes | yes | no |
| Read returns, filings, rates, carrier check (`ifta:read`) | yes | yes | no | yes | yes | no |
| Set the profile, keep trip sheets, recompute, record and correct filings (`ifta:write`) | yes | yes | no | yes | yes | no |

No settings. With a profile, positions of trucks reported in the fleet's own
return are kept 52 months (the IFTA record period) whatever
`POSITION_RETENTION_DAYS` says, and a quarter filed late until 4 years after
its filing. Migration 0064 adds the distance tables and three truck columns;
0065 adds the rate table, filings and the `fuel_tax` expense category. Load
each quarter's rates with `olliefms ifta rates import`. The admin guide: [docs/operations/ifta.md](docs/operations/ifta.md).

## Hours of service planning

A driver, a truck device or the office enters the hours a driver has left, as
read off the ELD or paper log (`POST /v1/hos/hours`): driving, the 14-hour
window, the 60 or 70 hour cycle and, if known, the time to the next break and
the hours coming back each midnight. `GET /v1/hos/available` then shows what
each driver has now, and `GET /v1/trips/{id}/hours-plan` plans a trip against
it: every break, 10-hour rest, wait and restart, when each stop is reached,
the hours left on arrival, how late the driver can leave, and whether the
appointments are made. It counts from the truck's last position once under
way, starts after the trip the driver is on, plans teams, and never says "on
time" when hours or miles are missing. `POST /v1/hos/plan` does the same for a
load not booked yet, at facilities on file or not, and a plan waits where a
facility's hours have it closed. A plan that full 10-hour rests make late says
when a split sleeper berth would make every appointment, and plans one when
asked or when the driver is already splitting. A check call can carry the
driver's hours too. Dispatch warns when the hours entered can't make an
appointment, and never refuses for it.

This is a planning aid under the US property-carrier rules, **not a record of
duty status and not an ELD**: the driver's log decides. Adverse
conditions and short-haul exceptions are not worked out.

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver |
|---|---|---|---|---|---|---|
| See hours, plan trips (`hos:read`, `hos:read:self`) | yes | yes | yes | no | yes | own |
| Enter hours (`hos:write`, `hos:write:self`) | yes | yes | yes | no | yes | own |

Planning a trip needs to see the trip and its stops too, which safety does
not; safety can still plan stops with `POST /v1/hos/plan`. Settings:
`HOS_CYCLE` (`70_8`), `HOS_AVERAGE_SPEED_MPH` (50), `HOS_SERVICE_MINUTES`
(120), `HOS_PRE_TRIP_MINUTES` (15), `HOS_SPLIT_SLEEPER` (`suggest`, or
`off`) and `HOS_FROM_POSITIONS` (`on`, or `off`: whether breaks and rests are
estimated from how long the truck was parked); a tenant may set its own. Migration 0066 adds one table, and 0074 a few
empty columns. An external identity provider needs the
`hos:*` scopes added. The admin guide:
[docs/operations/hours-of-service.md](docs/operations/hours-of-service.md).

## What needs attention

`GET /v1/attention` lists the work that needs the caller now, most urgent
first: late, silent, held or uncrewed trips and those the drivers' hours, or
even a fully rested driver, can't make; loads with no trip near pickup, missing papers or never priced; loads
ready to invoice, invoices overdue or paid short; service due and open defects;
papers and fuel tax returns running out; truck tablets gone quiet; and what
waits for the office: expenses, pay statements and bonuses to review, invoices never sent, vendor
bills, bank lines to match, trailers drivers added and stop tips. `GET /v1/attention/counts` gives the
numbers per section for a menu.

It is worked out from the records at each call, so an item goes when its cause
does. Scopes decide who gets it: an item reaches whoever may read it and could
call an operation that puts it right, and names those operations. Settings:
`ATTENTION_SILENT_MINUTES` (240), `ATTENTION_FREE_MINUTES` (120) and
`ATTENTION_PICKUP_HOURS` (48); a tenant may set its own. Migration
0075 adds one index. The admin guide:
[docs/operations/attention.md](docs/operations/attention.md).

## How the company did

`GET /v1/performance` gives trips, loaded and empty miles, on-time pickups and
deliveries, revenue and spending over some days (the last 28 unless told),
beside the same number of days before, in parts for a chart, by truck and for
the biggest customers. Each group needs the scopes its records need, and
drivers get none. No setting, no migration. The admin guide:
[docs/operations/performance.md](docs/operations/performance.md).

## Scale tickets

A driver, a truck device or the office enters the weights off a scale ticket
(`POST /v1/scale-tickets`): the gross, or each axle group. The answer says at
once whether the truck is within the federal limits and, if not, what to do:
which way to slide the tandems and by how many pounds and about how many
holes, how much to take off, or that it must be reloaded. The trip, truck,
driver and trailers fill in by themselves, a reweigh names the ticket it
replaces, the fee can go on the expense ledger and the photo with the trip's
papers in the same step, and an empty weighing gives later tickets the cargo's
weight. The office is told of a truck weighed over.

Only federal Interstate limits are checked: **not state limits, kingpin
distances or a permit's own weights**.

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver |
|---|---|---|---|---|---|---|
| Read tickets (`scale-tickets:read`, `scale-tickets:read:self`) | yes | yes | yes | no | yes | own |
| Enter, correct, void (`scale-tickets:write`, `scale-tickets:write:self`) | yes | yes | yes | no | yes | own, changed within a day |

Migration 0067 adds three tables; there are no settings. Truck tablets
enter tickets once `scaleTickets` is switched on for them
([docs/operations/truck-tablets.md](docs/operations/truck-tablets.md)), and an
external identity provider needs the `scale-tickets:*` scopes added. The admin guide:
[docs/operations/scale-tickets.md](docs/operations/scale-tickets.md).

## Accounting

The books keep themselves. Open them with the day they start
(`POST /v1/accounting/books`) and every invoice, payment, short pay, reviewed
expense, driver statement, advance, escrow and factoring entry posts to a
general ledger with a chart of accounts for trucking, on the accrual and the
cash basis at once. Change or void a record and the books follow, with the
old entry reversed, never edited. Closing a month accrues loads delivered and
not billed and driver pay not on a statement yet, and dates later changes in
the next month. Reports: trial balance, balance sheet, profit and loss by
month, customer, truck or driver with figures per mile, an account's lines,
and a check of the books against the records behind them. For books kept
elsewhere, export each entry once as journal CSV.

Vendors, their bills and what is paid on them are kept there too. A bill can
name expenses recorded before, so a shop invoice or fuel card statement is
counted once. Payables age as of any day, and a year's payments are totalled
for Form 1099, owner-operators included.

Bank and card accounts are proved to their statements: load the bank's CSV,
confirm the suggested matches, and close at a difference of zero. A record
corrected later shows as a change, and the reconciliation stands. There is no
live bank feed, and payroll taxes are not part of it.

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver |
|---|---|---|---|---|---|---|
| Read the books (`accounting:read`) | yes | yes | no | yes | no | no |
| Keep the books (`accounting:write`) | yes | yes | no | yes | no | no |

Migration 0068 adds nine tables and triggers on the money tables, 0069 five
tables for payables, and 0070 six for bank accounts; nothing posts until the books are opened, and there are no
settings. An external identity
provider needs the two scopes added. The admin guide:
[docs/operations/accounting.md](docs/operations/accounting.md).

## Modules

A module is an npm package the server loads at boot to add work behind the
core's API: its own tables (schema `mod_<name>`), the journal events it
subscribes to, background jobs, settings (some secret), a sign-in to an outside
system, CLI commands, and its own scopes (`<name>.<resource>:<action>`, held
by the `owner` role and the built-in roles the module names), event kinds and
notification types. A module adds no routes: every module is listed,
switched on and off, configured and connected through `/v1/modules`
(`system:admin`), or `olliefms module list|enable|disable`; one that provides
tenancy is shown to the server's operator only. Modules start
disabled, and enabling one delivers events from then on. They run in the server
process, so install only modules you trust. None ships with the server;
`examples/modules/hello` shows how one is written, against
`@olliefms/module-api` (`src/module-api/`, Apache-2.0).

| Setting | Default | |
|---|---|---|
| `OLLIE_MODULES` | empty | Comma list of package names or absolute paths to load. A module that does not load fails boot. |
| `MODULES_SECRET_KEY` | none | 32 random bytes in base64 (`openssl rand -base64 32`), the same on every instance. Encrypts secret settings and connect credentials; required when a loaded module has either. Also tenants' SMTP passwords and the secret of a [company's own sign-in server](docs/operations/company-sign-in.md). |

Migration 0045 adds the `module_state` and `module_connect_state` tables and
changes nothing without modules. Installing, connecting, event delivery and
its failures, several instances and upgrades:
[docs/operations/modules.md](docs/operations/modules.md). A module's tables
carry `tenant_id` and row-level security, and a module may supply the tenancy
provider that lets one server serve several companies
([docs/operations/tenancy.md](docs/operations/tenancy.md)).

## Built-in authorization server

In built-in mode (`OIDC_ISSUER` unset) the server is also an OAuth 2.1 /
OpenID Connect authorization server at `IDP_ISSUER`. Its discovery document is
served at `{IDP_ISSUER}/.well-known/openid-configuration` and at
`/.well-known/oauth-authorization-server/idp` (RFC 8414), its public keys at
`{IDP_ISSUER}/jwks`. The API accepts the access tokens it signs (JWT,
`typ: at+jwt`, `aud` = `API_RESOURCE`) through the same rules as an external
provider's. In built-in mode they are the only credential a person presents to
`/v1`: no session is a `/v1` credential.

On a server with more than one tenant, each tenant with its own base URL has
its own authorization server at `<base URL>/idp`, with its own keys, users and
clients; `IDP_ISSUER`, `PUBLIC_BASE_URL`, `API_RESOURCE` and `RP_ID` describe
only the tenant with no base URL. See
[docs/operations/tenancy.md](docs/operations/tenancy.md#addresses-and-sign-in).
What a change of address asks of you is in
[docs/operations/changing-address.md](docs/operations/changing-address.md).

It offers the authorization code flow with PKCE (S256 only), refresh tokens
(issued only with `offline_access`, rotated on every use; reusing one revokes
the client's whole grant for that user), userinfo, RFC 7009 revocation of
refresh tokens and RP-initiated logout (`end_session_endpoint`; see below). Every request
must name `resource=<API_RESOURCE>`: the server issues no other kind of access
token. `<API_RESOURCE>/mcp`, the MCP server's address, is a second name for the
same resource, and its tokens are the same (`aud` names `API_RESOURCE`;
[docs/operations/agents.md](docs/operations/agents.md)). A token carries the scopes requested, less any the user's roles and
extra scopes do not give and any the client may not ask for (`scope` and
`scp`, with the prefix); a request left with no API scope is refused with
`access_denied`, and so is an account that is not active. A refresh re-checks all of this, so a demotion reaches the next token. It never adds a scope the sign-in was not given: that takes a new sign-in ([new permissions](#new-permissions)).
The address of a user who has none is never in a token or in userinfo.

### Sign-in, consent and sign-out pages

A browser signs in at `/idp/sign-in` with a username and password, or with a
passkey (a discoverable credential, user verification required, for `RP_ID`
from the issuer's origin). A client not marked first party then gets a consent
page saying in plain words what it asked for and the user holds, with every
scope and its description under **Show details**; a first-party client skips it. Allow stores exactly what the page
listed that the user still holds at that moment, never more: a scope the client
asked for that the user does not hold is not consented to. The page is not shown
again while everything it would list has been allowed; more scopes, such as
after a promotion, are asked about. `prompt=none` answers `consent_required` to a
client that asks for more than its user holds: register it with `--scope` limited
to what its users hold, or mark it first party. The pages are plain server-rendered HTML with one small script
for passkeys, a strict Content-Security-Policy (no inline script or style,
forms to this server only; the page that answers one then moves the browser on
to the client, wherever its address leads),
`no-store`, and CSRF protection: every form post needs `Origin` equal to the
issuer's origin and a token. An error page shows fixed text and a reference
that is also logged; it never repeats what the request said.

The sign-in makes an IdP session of its own, in a cookie named
`__Host-olliefms-idp.session_token` on HTTPS (host-only, `Secure`, `Path=/`,
`HttpOnly`, `SameSite=Lax`; no prefix on plain http). It lasts 30 days from its
last use and at most 90 days from sign-in, then the browser signs in again.
It is not a `/v1` credential: sent as a bearer it is refused as a malformed
token, and `/v1` never reads a cookie. Signing a user out everywhere
(`user disable`, `password set`, `sessions revoke`, ...) ends it too.

RP-initiated logout ends only the session of the browser asking. With an
unexpired `id_token_hint` naming that browser's own IdP session it signs out at
once. Otherwise (no hint, or an expired one for that same session) the server
asks on a confirmation page first. A hint for another session, or for a
live session whose cookie the browser did not send, is refused and ends nothing.
A hint whose session has already ended (an app that renews its tokens can
outlive the 30 days) has nothing left to end. Afterwards the browser goes to
the `post_logout_redirect_uri` if the client registered it; a client that registered
itself gets that only when a session was ended.

| Variable | Default | Meaning |
| --- | --- | --- |
| `IDP_INSTANCE_NAME` | `OllieFMS` | The name the pages show, at most 64 characters. Once the company has a name of its own, that heads the pages and this goes below them ([The brand](docs/operations/email-and-branding.md#the-brand)) |
| `IDP_LOGO_FILE` | unset | A PNG, JPEG or WebP image of at most 256 KiB the pages show, read once at boot (a bad file fails boot); unset, OllieFMS's mark. A company with a name of its own shows its own logo or none. A client's logo is never fetched or shown |
| `OFFICE_APP_URL` | unset | Where people open the office app, such as `https://app.example.com/sign-in`, or `{base_url}/sign-in` when it is at the server's own address. OllieFMS's own app starts the sign-in at `/sign-in`; an older one shows its Sign in page there. The page someone ends on after setting a password or a passkey from a link has a **Sign in** button that goes there, and so have the pages for a link that has expired or was used, a sign-in request that has expired, and signing out. Unset, those pages have no button. Used in built-in mode only |
| `DRIVER_APP_URL` | unset | The same for the driver app. An account whose only role is `driver` goes there; without it, to the office app. A page that can't tell whose it is shows both |

With several companies, both may hold `{tenant}` and `{base_url}`
([Tenancy](docs/operations/tenancy.md#setting-a-company-up-from-outside)).

`IDP_ISSUER`'s host must be `RP_ID` or a subdomain of it, or boot fails:
passkeys made for `RP_ID` would not work on the sign-in page otherwise.

**Upgrading:** IdP browser sessions made before this release are signed out
(they were `/v1/auth` sessions), and the plugin's JSON consent endpoint
(`POST /idp/oauth2/consent`) is no longer reachable; consent goes through the
page.

| Variable | Default | Meaning |
| --- | --- | --- |
| `IDP_ISSUER` | `PUBLIC_BASE_URL` + `/idp` | The `iss` of every token it signs. An origin followed by `/idp`, no trailing slash, written as a URL parser writes it (lowercase host, no default port such as `:443`, no `.` or `..` segment); https, or http on a loopback host or on the server's own http origin. Set it when `PUBLIC_BASE_URL` has a path |
| `IDP_SIGNING_ALG` | `RS256` | `RS256` (a 3072-bit RSA key) or `ES256` (P-256, [not advised](docs/operations/encryption.md#2-replace-an-older-signing-key)). Changing it needs `olliefms idp key rotate`, or boot fails |
| `IDP_ACCESS_TOKEN_TTL` | `900` | Access-token lifetime in seconds, 60 to 3600 |
| `IDP_CLIENTS_FILE` | unset | A JSON file of OAuth clients, applied at every boot (below) |
| `IDP_TENANT_CLIENTS_FILE` | unset | With several tenants: the same kind of file, for every tenant but the default one ([Setting a company up](docs/operations/tenancy.md#setting-a-company-up-from-outside)) |
| `IDP_BOOTSTRAP_OWNER_USERNAME`, `IDP_BOOTSTRAP_OWNER_PASSWORD_FILE` | unset | Both or neither: the first owner, created at boot only while there are no users ([Quick start](#quick-start)) |
| `IDP_INSTANCE_NAME`, `IDP_LOGO_FILE` | | The pages' branding (above) |
| `IDP_DCR` | `off` | `on` lets a public client register itself ([Dynamic registration](#dynamic-registration)) |
| `IDP_DCR_SCOPES` | unset | Required with `IDP_DCR=on`, refused without it: the API scopes such a client may ask for, comma- or space-separated |
| `IDP_CIMD` | `off` | `on` lets a program sign people in with an https address as its client id, as Claude does ([Programs known by an address](#programs-known-by-an-address)) |
| `IDP_CIMD_HOSTS` | any | The hosts such an address may be on (`claude.ai`), comma- or space-separated; `*` for any |
| `IDP_CIMD_SCOPES` | any | The most such a program may be given; unset or `*` is what its person holds |
| `IDP_COMPANY_SIGN_IN_CIDRS` | empty | Private networks a company's own sign-in server may be on, comma-separated CIDRs; otherwise public addresses only ([A company's own sign-in server](docs/operations/company-sign-in.md)) |

Boot fails on any other `IDP_*` name. `API_RESOURCE` must be an origin in both
modes.

**Upgrading:** when `PUBLIC_BASE_URL` has a path (a server behind a proxy at
`https://example.com/fleet`, say), neither default works any more: set
`API_RESOURCE` (an origin) and `IDP_ISSUER` (an origin followed by `/idp`)
explicitly, or boot fails naming the setting.

The signing key is made on first boot and stored with its private half
encrypted by `AUTH_SECRET`. `olliefms idp key rotate` makes a new one for
`IDP_SIGNING_ALG` and retires the others; a retired key stays published until
every token it signed has expired, so nothing is signed out. Running servers
see the new key within a minute, and `{IDP_ISSUER}/jwks` lists it within 5
seconds (at once on a server that has issued a token signed by it). Boot refuses a key that does not match
`IDP_SIGNING_ALG`, or one `AUTH_SECRET` no longer decrypts (it was changed):
run `idp key rotate`, then start the server. The command writes an
`admin_audit` row with the key ids, never key material.

### Clients

Every client uses the code flow with PKCE, is linked to `API_RESOURCE` and
nothing else, and authenticates at the token endpoint by exactly the method it
was registered with (`none` for a public client, `client_secret_basic` or
`client_secret_post`); another method is `invalid_client` and spends nothing.
Redirect URIs match exactly (a native client's http loopback address may change
its port). Register clients with the CLI:

```sh
olliefms idp client add --name "Fleet web" --redirect-uri https://fleet.example.com/callback \
  --post-logout-redirect-uri https://fleet.example.com/ --public --first-party
olliefms idp client add --name Reports --redirect-uri https://reports.example.com/cb --scope trips:read
olliefms idp client list
olliefms idp client rotate-secret <client>
olliefms idp client disable <client>    # also removes its refresh tokens and unspent codes
olliefms idp client enable <client>
olliefms idp client remove <client>
```

A confidential client's secret is printed once and stored only as a hash.
`--first-party` skips the consent page; `--scope` limits what a client may ask
for (the user's own scopes always cap it). Each change writes an `admin_audit`
row, never the secret. Disabling and enabling a client keep the consents users
gave it; removing it deletes them.

Holders of `system:admin` can do the same over HTTP with `/v1/idp/clients`
(see [Admin API](#admin-api)). A first-party client skips consent, so over HTTP
its caller must also hold every scope it may ask for (with no `scopes`, every
scope a person can hold): `system:admin` alone, as a service account or a
narrowed token may carry, is not enough. `idp client list` shows each client's kind
(`interactive`, `service` or `dynamic`) and when it last got a token. A service
account is changed only with `idp service-account` (below), since its principal
changes with it; `idp client disable`, `enable` and `remove` are how an admin
cleans up dynamic clients.

### Service accounts

A service account is a confidential client using the client credentials grant,
for exactly the scopes listed, and a principal of its own (kind `service`, its
subject the client id), created together:

```sh
olliefms idp service-account create --name Telematics --scope positions:write --scope trips:read \
  [--description "pushes positions"] [--auth-method client_secret_post] [--allow-privileged]
olliefms idp service-account list [--status enabled|disabled]
olliefms idp service-account rotate-secret <client>
olliefms idp service-account disable <client>
olliefms idp service-account enable <client>
olliefms idp service-account delete <client>
```

`--scope` takes catalog names only, short or prefixed: no wildcard, no `all`,
no OpenID Connect scope, and no deferred (backlog) or retired scope.
`system:admin`, `users:write` and the operator's `instance:read`,
`instance:provision`, `instance:support` and `instance:write` ([operator access](docs/operations/operator-access.md)) need
`--allow-privileged`. The secret is
printed once and only its hash is stored; the audit row holds neither the
secret nor the description. The account gets a token with
`POST {IDP_ISSUER}/oauth2/token`, `grant_type=client_credentials`,
`resource={API_RESOURCE}`, its secret by its registered method
(`client_secret_basic` by default), and optionally `scope` (a subset of its
list). The token lasts `IDP_ACCESS_TOKEN_TTL`; there is no refresh token.

| Change | New tokens | Tokens already issued |
| --- | --- | --- |
| `disable` (client and principal) | refused | refused at once (403); an open event stream ends within a heartbeat |
| `principal disable` alone | withheld (`unauthorized_client`) | refused at once |
| `rotate-secret` | the old secret is refused at once | keep working until they expire |
| `delete` | the client is gone | refused at once (403 `principal_not_provisioned`); the principal is disabled, unlinked and kept |
| `enable` | allowed again (the principal too, even if it was disabled on its own) | work again until they expire |

Revoking a leaked secret or token: `rotate-secret` stops the old secret but
not a token already issued with it (it runs until it expires), and `disable`
refuses such a token only while the account stays disabled (`enable` brings it
back). Deleting the account is the only change that ends every token already
issued for good. `principal enable` on a service account whose client is
disabled is refused: enable both with `idp service-account enable`. A service
account cannot disable or delete itself over HTTP.

Over HTTP, `POST /v1/idp/clients` with `"kind": "service"` does the same
(`system:admin`), and the caller must hold every scope it gives the account
except a service-account-only one such as `positions:write`, so a narrowed
token cannot make an account wider than itself. The operator's `instance:*`
scopes are never given over HTTP (422 `operator-scope`). The same rule applies to
disabling, enabling, rotating and deleting one over HTTP, and to
`/v1/principals/{id}/disable|enable` on its principal.

### Dynamic registration

With `IDP_DCR=on`, a public client may register itself at
`POST {IDP_ISSUER}/oauth2/register` (RFC 7591), advertised as
`registration_endpoint` in discovery. Registration is anonymous (a cookie or an
`Authorization` header is ignored; there is no management endpoint) and makes
only a public code-flow client: `token_endpoint_auth_method` must be `none`,
the grants `authorization_code` and `refresh_token`, the redirect URIs as an
admin's client's (https, or http on a loopback address; at most 10), all on one
host and port (as the consent page shows it), and its post-logout URIs there
too (`localhost`, `127.0.0.1` and `[::1]`, any port, count as one; paths may
differ). A remembered consent is per
client, not per address, so this keeps a code from going to a host the user
never saw. A dynamic client's URIs never change: there is no update, so a
client that needs other addresses registers again. Until the signed-in user
has consented to it, nothing is sent to its addresses: an error, `prompt=none`
included, is our error page, and sign-out goes to its post-logout address only
with its own ID token as `id_token_hint` and the session that token names. It may ask
for the OpenID Connect scopes and `IDP_DCR_SCOPES` only, which never include
`system:admin`, `users:write`, `devices:write`, `webhooks:write` (credentials
or outbound effects that would outlive the grant), a deferred, a
service-account-only or a server operator's scope (`instance:*`) (boot fails otherwise). Other metadata (logos,
`jwks_uri`, `skip_consent`, …) is ignored and not stored. A `client_name`
holding invisible or format characters (ZWNJ, ZWJ and variation selectors
excepted, for Persian and emoji), reading as an admin's client's name, or
containing `IDP_INSTANCE_NAME`, is refused with one message for every reason.
Names are compared after compatibility folding, dropping combining marks, case
folding, i, I, l and 1 as one letter, 0 as o, Cyrillic, Greek, Armenian and
small-capital look-alikes, and white space. The consent page asks its user first,
saying the application registered itself and that its name is not verified,
with its client id and the host its answer goes to; a consent the user gave is
remembered for the same scopes, as for any other third-party client.

Limits: 5 registrations an hour per client network (burst 2; every caller with
no usable network, such as one on loopback with `TRUSTED_PROXIES` unset, shares
one bucket), 30 an hour in all (429, `Retry-After: 3600`), and 1000 dynamic
clients at most (503 with `Retry-After`, logged: remove some with `idp client
remove`). A body of another media type spends no token. `RATE_LIMIT=off`
turns the per-network bucket off; the 30-an-hour and 1000 caps stay. Each registration
first deletes up to 50 dynamic clients that never got a token within 7 days (an
app may register when installed and be used days later), or got none for 90
days; at the live cap, never-used ones over a day old go first. Accepted,
since admins can still register clients: a few networks can keep the hourly
budget spent for as long as they keep at it, so nobody else can register; an
anonymous registrant can keep the live cap nearly full with never-used clients
(30 an hour), so the hourly budget is all that is left; and a signed-in user
can fill the live cap with clients that are
never pruned because the user consents to them and uses them, which blocks
registration until an admin removes clients. Narrowing `IDP_DCR_SCOPES` narrows existing dynamic
clients at the next boot (one `idp dcr narrow` audit row). Turning `IDP_DCR`
off stops new registrations only: existing dynamic clients keep working until
an admin disables or removes them.

### Programs known by an address

With `IDP_CIMD=on`, a client id may be an `https` address of a document that
describes the program (OAuth Client ID Metadata Documents), which is how Claude
and other agents connect without being registered. Such a client is public, uses
PKCE, is asked about on the consent page every time, and is listed, disabled
and removed as any other (kind `metadata`; its id is percent-encoded in a
path). `IDP_CIMD_HOSTS` limits whose programs may connect and `IDP_CIMD_SCOPES`
what they may be given. Settings, egress, limits, and what to do when an agent
cannot connect: [docs/operations/agents.md](docs/operations/agents.md). Why it
works this way: [docs/design/agent-sign-in.md](docs/design/agent-sign-in.md).

### Admin API

Built-in mode only (`capabilities` lists `idp.builtin`); each route is
described in `/openapi.json` under the `idp` tag.

- `/v1/idp/users`: list and read need `users:read`. Creating a user, disabling
  or enabling one (both the user's status and its principal's, unlike
  `/v1/principals/{id}/disable`), signing one out everywhere, replacing roles or extra scopes, setting a
  password and issuing a one-time link need `users:write`, and the caller must
  hold every scope the user holds before and after the change: an owner's
  account, and giving or taking the owner role, need `system:admin`, and nobody
  grants what they do not hold. A caller may change its own account under the
  same rule, but cannot disable itself. The last active owner is never disabled
  or demoted. With `AUTH_LOCAL_SIGNIN=false` a password and a password-reset
  link are refused (409); issue a passkey-enrolment link instead.
- `/v1/idp/clients`: `system:admin` for every route. Registering a client and
  rotating its secret answer the secret once; `IDP_CLIENTS_FILE` wins at the
  next boot for a client it names, except whether it is disabled. `kind:
  "service"` registers a service account ([Service accounts](#service-accounts));
  the list filters by `kind` and pages with `cursor`.

A link or a client secret is answered once with `Cache-Control: no-store`, and
those routes refuse `Idempotency-Key`; the others accept it. Every change
writes an `admin_audit` row with `os_user` `(api)` and the caller's principal,
and no event.

Or declare them in `IDP_CLIENTS_FILE`, applied after the migrations at every
boot. A client the file names is created, or brought to what the file says; a
client it does not name is left alone, and so is a client someone disabled. A
confidential client's secret is read from its own file (`clientSecretFile`,
relative to the clients file, at least 32 characters), never from this one. A
file that does not parse, or names a service account or a dynamic client,
fails boot and changes nothing. Changing a client's
`authMethod` or `redirectUris` ends what it holds: its users' refresh tokens,
consents and unspent codes are deleted, and they sign in to it again. A new
secret alone keeps them, as `idp client rotate-secret` does.

```json
{
  "clients": [
    {
      "clientId": "fleet-web",
      "name": "Fleet web",
      "authMethod": "none",
      "redirectUris": ["https://fleet.example.com/callback"],
      "postLogoutRedirectUris": ["https://fleet.example.com/"],
      "scopes": ["olliefms:trips:read", "openid"],
      "firstParty": true
    },
    {
      "clientId": "reports",
      "name": "Reports",
      "authMethod": "client_secret_basic",
      "clientSecretFile": "reports.secret",
      "redirectUris": ["https://reports.example.com/cb"]
    }
  ]
}
```

`user disable`, `principal disable`, `user password set`, `user passkey reset`
and `user sessions revoke` also remove the user's refresh tokens (a disable
removes their consents too). An access token already issued stops at once when
the principal is disabled; otherwise it runs out (at most `IDP_ACCESS_TOKEN_TTL`).

## External identity provider

By default the server keeps its own accounts (the built-in mode above). Set
`OIDC_ISSUER` to trust one external OpenID Connect provider instead. The
server then accepts only that provider's JWT access tokens, as a resource
server: it never signs anyone in, never sees a password, and never calls the
provider's token endpoint. It calls the userinfo endpoint only as
[provisioning](#provisioning) describes. Exactly one provider is trusted, and
never both modes at once.

| Variable | Default | Meaning |
| --- | --- | --- |
| `OIDC_ISSUER` | unset | The provider's exact `iss`, compared character for character (a trailing slash matters). https, or http on a loopback host, written with a lowercase `https://` or `http://` and no whitespace or control characters. Setting it turns external mode on |
| `API_RESOURCE` | `PUBLIC_BASE_URL` | This API's resource identifier: an origin, with no path and no trailing slash |
| `OIDC_AUDIENCE` | `API_RESOURCE` | Comma list. A token's `aud` must contain one. `API_RESOURCE` here, or by default, accepts `<API_RESOURCE>/mcp` too ([agents](docs/operations/agents.md)). For a provider that sets `aud` to the client id, set the client id here |
| `OIDC_CLIENT_IDS` | any | Comma list of accepted `client_id` (or `azp`) values. `*` means any, and is refused when `OIDC_AUDIENCE` is set to anything but `API_RESOURCE` |
| `OIDC_ALGORITHMS` | `RS256,ES256,PS256,EdDSA` | Accepted signing algorithms, from RS, PS and ES 256/384/512, EdDSA and the post-quantum ML-DSA-44, -65 and -87. `none` and `HS*` are refused at boot |
| `OIDC_JWKS_URI` | from discovery | The key set URL, when it is not the one `{issuer}/.well-known/openid-configuration` names. Written like `OIDC_ISSUER`. This and a discovered `jwks_uri` must be https when the issuer is |
| `OIDC_CLOCK_TOLERANCE_SECONDS` | `60` | Leeway on `exp` and `nbf`, and on an `iat` in the future |
| `OIDC_REQUIRE_AT_JWT` | `false` | Require the header `typ: at+jwt` (RFC 9068). Many providers send `JWT` |
| `OIDC_SCOPE_CLAIM` | unset | One more claim to read scopes from, besides `scope` and `scp` (for example `permissions`) |
| `OIDC_SCOPE_PREFIX` | `olliefms:` | The prefix on every scope name a provider or client sees, in both modes |
| `OIDC_PROVISIONING` | `off` | What a valid token with no principal gets: `off`, `create` or `link-verified-email` (see [Provisioning](#provisioning)). Must be `off` with a tenancy module |
| `OIDC_BOOTSTRAP_SUBJECT` | unset | The `sub` that may create the first principal (see [Bootstrap](#bootstrap)). Blank, or with leading or trailing whitespace, is a boot error |
| `OIDC_USERINFO` | `auto` | `auto` calls the userinfo endpoint only when provisioning needs an email or a display name; `off` never calls it |

Boot fails on any other `OIDC_*` name, on an `OIDC_*` value without
`OIDC_ISSUER` (except `OIDC_SCOPE_PREFIX`), and on any `IDP_*` value with it.
Boot never contacts the provider: its discovery document and keys are fetched
when the first token arrives and are fresh for five minutes. Older keys are
refetched in the background and stay in use until they are ten minutes old, so a
provider that is slow or unreachable delays no request they can judge. After
that, requests that need a token answer 503 `dependency_unavailable` until it is
back.

What to configure at the provider, in short (per-provider recipes, the
recommended role bundles ready to paste, and the multi-IdP test matrix are in
[docs/identity-providers.md](docs/identity-providers.md)):

- Register the API with `API_RESOURCE` as its identifier, and have clients
  send `resource=<API_RESOURCE>` on every token request. Without it, many
  providers issue a token with no audience, which is refused.
- Issue JWT access tokens (opaque tokens are not supported) carrying `sub`,
  `exp`, `client_id` or `azp`, and the scopes in `scope` or `scp`.
- Name the scopes with the prefix: `olliefms:trips:read`. The catalog is in
  `docs/scopes.md`. Scopes without the prefix, unknown names and wildcards
  are ignored. Roles and groups are never read: give each role its scopes at
  the provider.
- Machine access is a client-credentials client. When its token's `sub`
  equals its client id (Hydra, the built-in IdP), the server labels it
  `service` in audit records; at providers that give a service account its
  own `sub` (Keycloak, Authentik, Auth0) it is labelled `user`. Nothing else
  differs.
- Under `OIDC_PROVISIONING=link-verified-email`, clients that sign people in
  must request the `openid` and `email` scopes besides the API's. The server
  needs a verified email from the token, or else from userinfo, and providers
  generally answer userinfo only for a token with `openid`, with the address
  only under `email`.

Each person or service needs a principal here, found by (`OIDC_ISSUER`,
`sub`). Disabling a principal here (the CLI, or
[`POST /v1/principals/{id}/disable`](#principals-over-http)) answers 403
`principal_disabled` from the next request, whatever the token's expiry.
Enabling it again does not re-enable an account disabled at the provider.

A disabled or unlinked principal blocks only that identity, its issuer and
`sub` (an unlinked one no longer holds any). Also disable the person at the
provider: under `create` or `link-verified-email`, a new subject for the same
person gets a new, active principal.

In external mode `olliefms create-owner` and the `olliefms user` commands exit 4
(`managed_by_idp`): accounts are managed at the provider. The sign-in,
session and passkey routes do not exist in this mode; truck devices do.

Clients find the provider through the
[protected-resource metadata](#discovery).

### Bootstrap

The first principal comes from `olliefms principal add --issuer <OIDC_ISSUER>
--subject <sub>`, or from `OIDC_BOOTSTRAP_SUBJECT=<sub>`: the first valid token
with exactly that `sub` creates its principal, active, in any provisioning
mode and whatever scopes it holds, but only while no user or service
principal exists at all (built-in accounts and disabled principals count;
devices do not). Once one exists the setting is ignored, and boot logs that it
is, so remove it. Whoever the provider grants `system:admin` is the owner: the
principal itself grants nothing.

### Provisioning

`OIDC_PROVISIONING` decides what a valid token with no principal gets. It is
applied only after the token passed every check, and only on a route that
needs a caller: a public route never creates or links anything.

| Mode | A token with no principal |
| --- | --- |
| `off` (default) | 403 `principal_not_provisioned`. Register people and services first with `principal add`. |
| `create` | A token with at least one catalog scope creates a principal: `service` when `sub` equals the client id, else `user`. Without a catalog scope, 403 `principal_not_provisioned`. |
| `link-verified-email` | As `create`, except that a person's token whose verified email matches exactly one existing principal is linked to it instead (below). More than one match is 403 `principal_ambiguous` and nothing is written: link it with `principal relink`. |

The label (`name`, else `preferred_username`, else `sub`) and the name and
email are copied when a principal is created or linked, from the token, else
from userinfo, and never synced afterwards. Two different subjects with the
same email are two principals.

Linking takes the token's `email` when its `email_verified` is exactly `true`.
Otherwise, unless `OIDC_USERINFO=off`, it asks the userinfo endpoint (the
token as the credential, no redirects followed, 10 seconds, 16 KiB, JSON only,
its `sub` must be the token's), whose `email_verified` must be exactly `true`
too. The address is trimmed and its ASCII letters lowercased, and nothing
else; an address with any character outside printable ASCII never links
(Unicode case mapping would let distinct addresses match), nor does one in
the `.invalid` domain. It links only a principal of kind `user` whose
own email is verified and equal, whose issuer is not the configured one, and
which is not unlinked. A client-credentials token is never linked. Linking
keeps the principal's id and status (a disabled principal stays disabled),
replaces its issuer and subject, and writes an `admin_audit` row
(`provisioning link`, OS user `(server)`) and no event.

When userinfo is needed for the email:

- 401 or 403 (a token without the `openid` scope, for example) is 403
  `principal_not_provisioned`, saying the provider refused to describe the
  user. Nothing is written, so a later request with a better token can still
  link.
- No answer in time, a network error or a 5xx, at the endpoint or its
  discovery document, is 503 `dependency_unavailable`. Nothing is written.
- A successful answer without a verified email, a `sub` that is not the
  token's, any other 4xx or any other unusable answer counts as no email, and
  the token gets a new principal. So does a provider with no userinfo
  endpoint, and `OIDC_USERINFO=off`.

**What a wrong link costs.** Linking trusts the provider's `email_verified`.
A provider that marks an address verified without proving it, or lets a user
change it, lets that person take over the matching principal: its history,
its events and its driver profile link. It never grants scopes, which come
only from the token. Use `link-verified-email` only with a provider that
verifies addresses, keep it off otherwise, and prefer `principal relink` or a
`sub`-keyed map when you can.

userinfo is never read for permissions: its roles, scope and every other
member are ignored. It is called only for a subject with no principal: under
`link-verified-email` for the email, and under `create` or
`link-verified-email` (bootstrap included) to fill a missing label, when a
failure, 401 and 403 included, is ignored. It is never called under `off`.

### Switching providers

There is only ever one trusted issuer, so a switch is deliberate:

1. Stop the server, change `OIDC_ISSUER` (or unset it to return to built-in
   accounts), and start it.
2. `olliefms principal list --orphaned` lists the principals that now match
   no token.
3. Point each at its subject at the new issuer with
   `olliefms principal relink <principal> --issuer <new> --subject <sub>`, or
   all at once with `principal relink --map FILE`. Each keeps its id, so its
   history and links are untouched.

Instead of step 3, `OIDC_PROVISIONING=link-verified-email` links each person
on first sight by verified email, with the risk above. `principal unlink`
retires a principal so nothing links it.

## HTTP clients

### Discovery

`GET /.well-known/oauth-protected-resource` (RFC 9728, no sign-in, cacheable
for 5 minutes) says where to get a token:

```json
{
  "resource": "https://fleet.example.com",
  "authorization_servers": ["https://id.example.com"],
  "scopes_supported": ["olliefms:system:admin", "olliefms:users:read"],
  "bearer_methods_supported": ["header"]
}
```

`resource` is `API_RESOURCE`, `authorization_servers` is `OIDC_ISSUER`, or
`IDP_ISSUER` in built-in mode, and `scopes_supported` lists every scope in
`GET /v1/system/version` that is not `backlog`, less the server
operator's `instance:*` (shortened here). Every
`WWW-Authenticate` challenge names the document in `resource_metadata`.
`GET /.well-known/oauth-protected-resource/mcp` is the same document with
`resource` set to `<API_RESOURCE>/mcp`, for the MCP server on that address
([docs/operations/agents.md](docs/operations/agents.md)).

`GET /v1/system/version` lists the capabilities `auth.oidc` and
`auth.device-credentials` in both modes, and `idp.builtin` in built-in mode.

`/openapi.json` declares an HTTP `bearer` security scheme, required by every
operation that needs a caller. The served document also
declares an `openIdConnect` scheme, `oidc`, naming the provider's discovery
document (in built-in mode, the built-in issuer's), and lists for each
operation the scopes that admit a caller, each as an alternative. The
committed `openapi.json` is the built-in one, with `https://fleet.example.com`
as its example origin.

### Errors

Errors are `application/problem+json`, and `type` is
`https://olliefms.org/problems/` followed by the name below. A route that needs
a caller refuses like this. `<metadata>` is
`resource_metadata="<API_RESOURCE>/.well-known/oauth-protected-resource"`, sent
in external mode only.

| Situation | Status and type | `WWW-Authenticate` |
| --- | --- | --- |
| No credential (a cookie is not one) | 401 `unauthenticated` | `Bearer <metadata>`. No `error` |
| A bad access token: expired, another issuer or audience, a bad signature, an ID token, malformed (a session token, an `olld_` value or a header that is not `Bearer` included); an `olldv_` bearer that does not resolve | 401 `invalid_token` | `Bearer error="invalid_token", error_description="<fixed reason>", <metadata>` |
| A missing scope | 403 `insufficient_scope`, with `requiredScope` and, where another scope would also do, `alsoAccepted` | `Bearer error="insufficient_scope", scope="<requiredScope>", <metadata>` |
| A principal that is disabled, unknown or ambiguous | 403 `principal_disabled`, `principal_not_provisioned`, `principal_ambiguous` | none |
| The identity provider cannot be reached | 503 `dependency_unavailable` with `Retry-After`: keep the token and retry | none |
| Any other refusal, such as a device on a route about people | 403 `forbidden` | none |

401 means the credential is not good, 403 that it is good and not enough. A
wrong device secret on `/v1/devices/{id}/unlock` is 401 `unauthorized` with no
challenge: it is not a bearer credential. Any `/v1/auth` path, every method, in
both modes, is 404 `not-found` pointing at the protected-resource metadata; it
reads no body and judges no credential.

A public route (`/v1/system/health`, `/v1/system/version`, `/openapi.json`,
`/llms.txt`, the metadata) needs no credential and refuses none. In external
mode a credential sent to one is not even verified.

### When an account was last used

The server records when a principal's credential was last accepted on an API
request: a person's or a service account's access token, or a truck device's.
`GET /v1/principals` and, in built-in mode, `GET /v1/idp/users` return it as
`lastSeenAt`; `olliefms user show` and `principal show` print it as "last seen",
and the lists carry it with `--json`. Use it to see who has not used a new
account yet, and which accounts to disable.

- It is written at most every five minutes for each principal, so it can be up
  to five minutes behind.
- It counts a request whose credential was accepted, even if the request was then
  refused for a missing scope. Signing in at the identity provider without
  calling the API, a refused credential, a public route and a stream that is
  only held open do not count.
- `null` means not since the server began recording it. After an upgrade from a
  version that did not, every account is `null` until its next request, so wait
  before you treat `null` on an old account as unused.

- A service account's `lastUsedAt` (`/v1/idp/clients`, `idp service-account list`)
  is another thing: when it was last issued a token.
- It stays with the principal when that is linked to another identity provider,
  so just after a move it can still show use from before.

There is nothing to configure. A change to `lastSeenAt` is not a change to the
account: `updatedAt` stays, and no event is written.

### Principals over HTTP

The same directory is served in both modes. Creating, relinking and unlinking
stay with the CLI.

| Route | Scope | What it does |
| --- | --- | --- |
| `GET /v1/principals` | `users:read` | List principals, ordered by id. `limit` (1 to 200, default 50) and `cursor` page. Filters: `status`, `kind` (`user`, `service`, `device`), `orphaned` (`true` or `false`) and `issuer`. |
| `GET /v1/principals/{id}` | `users:read` | One principal. An unknown or malformed id is 404. |
| `POST /v1/principals/{id}/disable` | `users:write` | The local kill switch, as `principal disable`. |
| `POST /v1/principals/{id}/enable` | `users:write` | Set the principal active, as `principal enable`. |

A principal is shown as `id`, `kind`, `issuer`, `subject`, `status`,
`displayName`, `username`, `name`, `email`, `emailVerified`, `orphaned`,
`createdAt` and `lastSeenAt` ([When an account was last
used](#when-an-account-was-last-used)). `issuer` is a URL: for
a built-in account in built-in mode, `IDP_ISSUER`. It
is null for a device, for an unlinked principal (whose `subject` is null too),
and for a built-in account while `OIDC_ISSUER` is set. `email` is null unless
there is a real address. `orphaned` means what it does for
`principal list --orphaned`. The `issuer` filter matches the URL exactly; the
stored markers match nothing, and so does the built-in URL while `OIDC_ISSUER`
is set.

Both changes answer 200 with the principal, a call that changes nothing
included, and accept `Idempotency-Key`. Enabling a principal does not re-enable
a disabled built-in user (`olliefms user enable`) or a disabled account at the
identity provider. They are refused with:

| Refusal | When |
| --- | --- |
| 409 `cannot_disable_self` | The caller's own principal, whatever the credential. |
| 409 `device-revoked` | Enabling the principal of a revoked device. |
| 403 `insufficient_scope` (`system:admin`) | Built-in mode: the principal's user holds the `owner` role and the caller lacks `system:admin`. |
| 409 `last_owner` | Built-in mode: disabling the last active owner. Give another user the role first, on the host: `olliefms user role add <user> owner`. |
| 409 `conflict` | The principal was relinked while the call ran. Retry. |

With an external identity provider there is no owner guard: the server cannot
know who holds `system:admin`, so any caller with `users:write` can disable any
other principal, the last administrator's included. `olliefms principal enable`
on the host recovers.

Every disable or enable call by a caller holding `users:write` writes one
`admin_audit` row, refused calls included, with `os_user` `(api)`, the
caller's principal id in `actor_principal_id`, the OAuth client whose token it
used in `actor_client_id` and, in `detail`, the kind of
credential it presented (`credentialKind`: `user` for a session, `token` for an
access token); a response replayed under an `Idempotency-Key` writes none. A call refused before
that, for no credential or no `users:write`, writes none. No event is written.

### Browser clients (CORS)

`CORS_ORIGINS` is a comma list of the web origins whose pages may call the API,
for example `https://fleet-web.example.com,http://localhost:5173`. Each is an
exact `http` or `https` origin: a path, query, wildcard or `null` stops the
server at boot. On a server with several tenants, `https://{tenant}.app.example.com`
is each tenant's own origin, with its slug, and may call that tenant only
([tenancy](docs/operations/tenancy.md#setting-a-company-up-from-outside)). A default port and letter case are normalised. Unset or empty
means no CORS headers at all.

For a listed origin, `/v1/*`, `/openapi.json`, `/llms.txt` and `/.well-known/*`
answer with `Access-Control-Allow-Origin`, errors and event streams included,
and expose `WWW-Authenticate`, `Retry-After`, `Location` and `Content-Disposition`
(a download's file name). A preflight needs no token, allows `GET`,
`HEAD`, `POST`, `PUT`, `PATCH` and `DELETE` with `Authorization`, `Content-Type`,
`Idempotency-Key`, `Last-Event-ID` and `MCP-Protocol-Version`, and may be cached
for 10 minutes. An
origin that is not listed gets no CORS header, so its browser blocks the
answer. Credentials are never allowed: send the token in `Authorization`, not a
cookie. CORS grants no access of its own; every request is still authorized.

One answer goes to any origin whatever is listed: on a server with several
tenants, the empty 404 to `GET /v1/brand` where no tenant has the address
([tenancy](docs/operations/tenancy.md#how-a-request-finds-its-tenant)).

`/v1` never reads a cookie, in either mode, so a page on another site or a
sibling subdomain cannot act with a signed-in browser's cookie there. The
authorization server's pages at `/idp` use their own cookies, with `Origin` and
CSRF checks on every post.

## Self-hosting

`docker compose up` starts Postgres, the API, and a Caddy proxy. The proxy
uses the host network, so it accepts the client connection itself. It answers
plain http on port 3000, on this machine only (`PROXY_HTTP_BIND`), and https on
the addresses you [give it](docs/operations/https.md). The site address matches any
Host header and does not choose the interface. A published container port is
served by docker-proxy, and every client then looks like the bridge gateway.
The API is bound to `127.0.0.1:13000` for that proxy. That port is not the
public one, and it must stay on loopback. The API reads `X-Forwarded-For` only
from a peer listed in `TRUSTED_PROXIES` (addresses, CIDR blocks and the word
`gateway`, for the gateway of the container's network; empty by
default, and boot warns), walking it right to left to the first untrusted
address. The compose file pins its network's subnet and gateway
(`10.247.13.0/24`, `10.247.13.1`; set `OLLIEFMS_NETWORK_SUBNET` and
`OLLIEFMS_NETWORK_GATEWAY` in `.env` if that range is taken on the host) and
trusts loopback and that gateway only, because the API sees Caddy through
Docker's port proxy as the gateway. Upgrading from a compose file without the
pinned network, or changing either value, needs the network recreated:
`docker compose down`, then `docker compose up -d` (the database volume is
kept). The server warns once if a loopback or private-range peer it does not
trust sends `X-Forwarded-For`, or a trusted one sends a hop it cannot read.

Set `TRUSTED_PROXY_SECRET` too (`openssl rand -hex 32`, 32 characters or more).
Any program on the host, or a container on the host network, reaches the API
from the same address as Caddy, and without a secret it could name any client
address: fresh limits for itself, or another network's used up. With the secret
set, `X-Forwarded-For` is believed only when the request also carries it in
`X-OllieFMS-Proxy-Secret`. The compose file hands the value in `.env` to both
the API and Caddy, and the shipped Caddyfile sends it, replacing any copy a
client sent; `nginx.conf.example` shows the same for nginx. To turn it on or
change it, edit `.env` and run `docker compose up -d`, which restarts both. If
the proxy lacks the secret (an older Caddyfile, say) the API still answers, but
every client then shares one bucket per limit; the server warns once. Every
program that can read the proxy's or the server's environment can read it.

The shipped Caddyfile also turns off Caddy's admin API (`admin off`). It has no
sign-in and listens on the host's `127.0.0.1:2019`, so any program on the host
could have read the secret or changed the routes through it. Keep that line in
a Caddyfile of your own. `caddy reload` needs the admin API, so apply an edited
Caddyfile with `docker compose restart proxy`.

Whether your https is safe from being recorded now and opened later depends on the
proxy that holds the certificate. `olliefms tls check` tells, and
[Encryption and post-quantum readiness](docs/operations/encryption.md) says what to
change there, in the database and in backups.

The sign-in limiter
keys password failures on (username, client /24 or IPv6 /56, or the single
address for Tailscale's IPv6), so failures from one
network never lock the account for another. The ceiling is one attempt per 2
seconds per identifier, from every network together: the username and the
email address each have their own. An attempt within 2 seconds of another on that
identifier, from a network it has not signed in from with a password in the last
90 days, is held until its turn, so two devices signing in at once both get in;
when many try at once, the rest get 429 with the time to wait. A network that has
seen a password sign-in skips that ceiling, passkeys never meet it, and
`olliefms user unlock <user>` clears the rows (`src/idp/LIMITER.md`, which
states the guess budget). There is no hop count. A leftover `TRUSTED_PROXY_HOPS`
value is ignored. Host networking is Linux-only. Docker Desktop on macOS or
Windows will not show the proxy the real client address. Apple's `container` has
its own compose file and guide:
[docs/operations/macos-containers.md](docs/operations/macos-containers.md).
For https on a domain of your
own, for the server and both apps: [docs/operations/https.md](docs/operations/https.md).
A server that only your Tailscale network should reach can use `tailscale serve`
as its proxy: [docs/operations/tailscale.md](docs/operations/tailscale.md).

`npm run dev` and `docker run --env-file .env` have no proxy in front of the
API. The old example hop count of 1 was wrong for those runs, because it
trusted a header the client can write. A hop count set higher than the number
of proxies used to put every client on one shared key. That setting is gone.

### Truck routes and calculated miles

Trips and loads get a route to draw on a map
(`GET /v1/trips/{id}/route`, `GET /v1/loads/{id}/route`): the road a truck takes
between stops, what is driven apart from what is ahead. In the United States this
works out of the box, from a built-in map of the main roads that asks nobody
(`HIGHWAY_MAP`, on by default); it knows no low bridges, weight limits or hazmat
rules. For routes that do, or outside the US, name a routing service with one of
`ORS_API_KEY` (openrouteservice, hosted: recommended for most, with a free key,
2,000 routes a day) or `ORS_URL` (your own), `VALHALLA_URL` (your own Valhalla, for
a large fleet or to keep stops on your machines) or `OSRM_URL` (your own OSRM, its map built
with `deploy/osrm/truck.lua`). The service is sent coordinates of trips' and loads' stops (and, to about a kilometer,
of where a truck set off on a trip with none named before it),
the truck's size and whether the freight is hazardous, and nothing else.
Comparing them, running one (on a Mac too), egress and upgrade notes:
[docs/operations/routing.md](docs/operations/routing.md).

A named routing service also fills in every trip's loaded and deadhead miles, and every
load's miles before any trip carries it, wherever nobody entered them. They are
marked `calculated`, follow the stops until the trip is completed or the load
invoiced, and count for pay by the mile. Entered miles always win and are never
changed. The built-in map only suggests miles (`suggestedMiles`), since they can reach
driver pay and it can be 11% off: `MILES_FILL=all` fills in from it too where no service is named, and
`suggest` never fills in, for the server or one tenant. Stop older servers before migrating to 0089. Upgrade notes, and how to look into a trip or load without miles:
[docs/operations/computed-miles.md](docs/operations/computed-miles.md).

### Background jobs and geocoding

Work that must survive a restart or wait on another service runs as a job: a
row in the `job` table, claimed by a runner with a lease and `SKIP LOCKED`, so
every instance can run one side by side. `JOBS=off` stops an instance's runner;
the jobs wait for one that runs. Each runner has four lanes (geocoding,
routing, delivery, everything else), so a slow geocode never holds up the rest;
`JOBS_DELIVERY_CONCURRENCY` (default 8) sets how many delivery jobs it runs at
once. A job a service refused (down, busy) is
retried with exponential backoff; one given up on stays in the table as
`failed`, with its last error.

The first job is facility geocoding. A facility without coordinates is looked
up with the US Census Bureau geocoder (US addresses, no key) and then
OpenStreetMap Nominatim, and its time zone follows from the coordinates unless
one was set by hand (until then, its state's zone when the state lies in one). Nothing leaves the server but the address's street, city,
state, postal code and country. The public Nominatim allows one request a
second and asks for a way to reach busy clients: set `GEOCODING_CONTACT` to an
email address, or `NOMINATIM_URL` to your own instance. `GEOCODING=off` turns
geocoding off; facilities without coordinates then stay `pending`.

Settings, egress, several instances, the upgrade to migration 0032, and how to
look at jobs and fix a facility that did not geocode:
[docs/operations/jobs-and-geocoding.md](docs/operations/jobs-and-geocoding.md).
Telling crews of a change made on a load or facility (`trip.plan`) is a job.
The geofence (`trip.geofence`), position pruning (`positions.prune`) and
document access log pruning (`documents.access-prune`) are jobs too: [docs/operations/positions-and-check-calls.md](docs/operations/positions-and-check-calls.md).
So are notifications and their delivery (`notifications.fanout`, `push.deliver`,
`webhook.deliver`, `compliance.scan`, `notifications.prune`):
[docs/operations/notifications-and-webhooks.md](docs/operations/notifications-and-webhooks.md).

### Per-network limits

The API limits its own token, authorize, sign-in, passkey, link, unlock,
pairing and registration routes per client network (the IPv4 /24 or IPv6 /56), in memory,
before it reads a request's body (`docs/design/rate-limiter.md` has the table).
A refused request gets 429 with `Retry-After` and changes nothing: the token
endpoints answer `{"error":"temporarily_unavailable"}`, the browser pages a
"Too many requests from your network" page (never a redirect), the page
scripts' calls `{"error":"rate_limited"}`, and device unlock and pairing problem+json
`too-many-requests`. Token, revoke, unlock and pairing refuse, before any work and without charging, a
browser `Origin` that is neither this server's nor in `CORS_ORIGINS`, and the
authorize pages refuse another site's images, fetches and frames and any
prefetch or prerender (`Sec-Purpose`), so a hostile page cannot spend its
visitors' allowance. A hidden cross-site iframe doing silent renewal
(`prompt=none`) gets the forbidden page rather than `login_required`; it never
had a session there, since the IdP cookie is SameSite=Lax. Anyone on a network can still keep
that network's own allowance spent while they keep sending. Token and revoke also refuse a network whose recent
`invalid_client` and `invalid_grant` answers used up their own bucket (20 a
minute, burst 10). Each class's first refusal is logged once per process.
Clients should cache access tokens until `exp` (a token per API call reaches
the token limit) and honour `Retry-After`.

Writes to `/v1` have a limit of their own, keyed by the signed-in caller and
not by network: 300 a minute (burst 150) for a person or a truck device, 1,200
a minute (burst 600) for a service account, then 429 `too-many-requests` with
`Retry-After`. Reads are not counted. Most writes wait on their fleet's one
write lock, so this keeps one stuck client from holding everyone up. A bulk
import that goes faster should run as a service account and honour
`Retry-After`.

The per-network limits are only as good as `TRUSTED_PROXIES`:

- Every request with no usable client network (no socket, or a loopback
  address) shares one bucket per class. With the shipped compose file that is
  only callers on the host itself. A deployment that misconfigures
  `TRUSTED_PROXIES` (a proxy on loopback with it empty, or a proxy on a
  private address that is not listed) gets one instance-wide bucket per class,
  which any stranger can empty (sign-in: a burst of 10 then 20 a minute;
  unlock: a burst of 30 then 60 a minute), for everyone, passkeys included. Boot warns when `TRUSTED_PROXIES` is empty, and
  the server warns once when an untrusted loopback or private peer sends
  `X-Forwarded-For`.
- Never trust a range untrusted clients connect from: a trusted peer can name
  any client, which bypasses the limits and lets it spend another network's
  budget (a yard NAT's unlocks, say). Boot warns about an entry with prefix 0.

With `RATE_LIMIT_STORE=memory` (the default) the buckets are per process: a
restart empties them, and N instances allow N times every limit. Keep limiting
general volume at the proxy, and for several instances either limit at the
load balancer or set `RATE_LIMIT_STORE=postgres`, which keeps the buckets in
the database (an unlogged table, `rate_limit_bucket`, one statement per limited
request) so every instance spends from the same one. Either way a bucket
belongs to one tenant and one network, so one fleet's failed sign-ins never
lock out another's users behind the same network. `RATE_LIMIT=off` turns every per-network
class off (registration's included) and the per-caller write limit with them,
for a proxy or balancer that limits every listed route; it does not touch the sign-in limiter, the registration caps or
the body limits. Anything but `on`, `off` or empty fails boot.

The `caddy:2` image has no rate limit module.
Stock Caddy also replaces an incoming `X-Forwarded-For` with the peer it
accepted, so a CDN or load balancer in front of it hides the client. Raising a
hop count cannot recover that address. Put the limit on the proxy that sees
the client, or configure that proxy with the CDN ranges (`trusted_proxies` in
Caddy, `real_ip` in nginx), and list it in `TRUSTED_PROXIES`.

`nginx.conf.example` is an `limit_req` config keyed on `$binary_remote_addr`,
for volume in general or for a deployment that sets `RATE_LIMIT=off`.
To limit at Caddy as well, build an image with the module and add a zone. The
global `order` option and the `/idp/sign-in` matcher are required for the
snippet to load. The shipped image does not load it. The numbers are a
starting point.

```
xcaddy build --with github.com/mholt/caddy-ratelimit
```

```
{
	order rate_limit before reverse_proxy
}

# In the (api) snippet, so that every address has it
(api) {
	rate_limit /idp/sign-in {
		zone auth_ip {
			key {remote_host}
			events 30
			window 1m
		}
	}
	# ... and what the shipped snippet has
}
```

The proxy is on the host network, so on Linux it can accept IPv4 and IPv6
clients directly. The client address the limiters key on is not verified until you run this check
from a machine other than the server. Loopback is not that check. Run both
commands from that machine, over IPv4 and over IPv6. Replace SERVER with
the host name of its https address, such as `api.example.com`. The second command
needs an AAAA record.

```bash
curl -4 -s -o /dev/null -w '%{http_code}\n' https://SERVER/v1/system/health
curl -6 -s -o /dev/null -w '%{http_code}\n' https://SERVER/v1/system/health
docker compose logs proxy
```

The proxy log is JSON. `request.remote_ip` for those two requests must be
that machine's IPv4 address and its IPv6 address. A bridge gateway address,
or the same address for both, means the proxy is not seeing the client.
Until this check has been run, the client address the limiters key on is not verified.

### Database

At startup the server waits up to `DATABASE_WAIT_SECONDS` (60 unless set, 0 to
3600) for a database that does not answer yet, and says so in its log. 0
turns the wait off: the server tries once. A wrong password or a database that
does not exist fails at once either way.

The server needs PostgreSQL 13 or later. The compose file runs
`pgvector/pgvector:pg17`. Migrations run at boot, as the user in
`DATABASE_URL`, and migration 0031 runs `CREATE EXTENSION IF NOT EXISTS
pg_trgm` for the facility search indexes (customer and load search use it too). `pg_trgm` ships with PostgreSQL and
is a trusted extension, so a user that owns the database (or has `CREATE` on
it) can create it, and the compose setup needs nothing. On a managed database,
check that `pg_trgm` is allowed before upgrading: Azure Database for PostgreSQL
needs it added to the `azure.extensions` server parameter; Amazon RDS, Cloud
SQL and most others allow it by default. If the server's user cannot create
extensions, have an administrator run `CREATE EXTENSION pg_trgm;` in the
database first; boot then finds it in place.

A new version can take over from the old one while people work, when your platform
starts it before it stops the old one. What it needs for that, what happens to
live streams and jobs, going back, how to check two versions against each other,
and the older releases that need every instance stopped:
[docs/operations/upgrading.md](docs/operations/upgrading.md).

Migration 0046 adds tenants: every company table gets a `tenant_id` and
row-level security, and the existing data becomes the `default` tenant. Stop
every instance before upgrading. Row-level security binds only a role that is
not a superuser and has no `BYPASSRLS`; the compose file's `olliefms` user is a
superuser, so the server logs a warning at boot. One tenant needs nothing
more, but running as an ordinary role is recommended and is required for
several tenants: [docs/operations/tenancy.md](docs/operations/tenancy.md)
("Database role") has the steps. The admin CLI works in the default tenant
unless `--tenant SLUG` or `OLLIE_TENANT` names another, and `olliefms tenant
list|create|suspend|resume|close|reopen` manages tenants.

A company can switch off the features it has no use for, such as fuel tax or
factoring (`PATCH /v1/settings/features`, or `olliefms tenant features set
ifta=off`). Nothing is deleted. No migration and no environment variable;
after an upgrade everything is on:
[docs/operations/feature-switches.md](docs/operations/feature-switches.md).

Since the split of administration (#78) `system:admin` is documented as what it
is, one company's administrator, and `instance:read` and `instance:write` are
new scopes for the server's operator. No migration, and nobody gains or loses
access:
[docs/operations/operator-access.md](docs/operations/operator-access.md#upgrading).

### Moving from OllieFMS v2

`packages/v2-export` reads a v2 server's data folder, without changing it, and
`olliefms v2 import <folder>` brings the company's records, files and settled
money into an empty v3 company. `--dry-run` tries everything, saves nothing and
reports what would change. A company's owner, or a program they allow
(`company:import`), can do the same through the API, without access to the
server's machine: `olliefms-v2-export send`, then `import`. The guide:
[docs/operations/v2-migration.md](docs/operations/v2-migration.md).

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
npm run scopes     # writes docs/scopes.md and the role bundles in docs/identity-providers.md
npm run test:matrix  # the multi-IdP matrix (AUTH_MATRIX_IDPS, see docs/identity-providers.md)
npm run db:generate
```

## Reference

`openapi.json` in the repo root is the API contract, and `src/llms.txt` is the short overview served to
agents at `/llms.txt`.

## Licence

Copyright (C) 2026 OG Holdings US, Inc. olliefms-server is licensed under the GNU Affero General
Public License version 3 ([LICENSE](LICENSE)) with the OllieFMS Module Exception
([LICENSE-MODULE-EXCEPTION.md](LICENSE-MODULE-EXCEPTION.md)), which lets modules loaded through the
designated module interface ([docs/legal/MODULE-INTERFACE.md](docs/legal/MODULE-INTERFACE.md)) carry
licences of their own, open or proprietary. The server itself, and every change to it, stays under
the AGPL: if you run a modified server for others over a network, offer them its source.

The licences cover the code, not the OllieFMS name: see [TRADEMARKS.md](TRADEMARKS.md).

Contributions need the Contributor License Agreement ([docs/legal/CLA.md](docs/legal/CLA.md)); see
[CONTRIBUTING.md](CONTRIBUTING.md).
