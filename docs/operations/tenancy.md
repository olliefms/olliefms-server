# Tenancy: one database, many companies

The server keeps every company's records in one database, each row marked with
the tenant it belongs to, and PostgreSQL's row-level security keeps one tenant
from seeing or writing another's. A self-hosted server has exactly one tenant,
`default`, and needs nothing new: this guide is for what changed underneath,
the database role, and the commands. Serving several tenants from one server
needs a tenancy module (see "Several tenants" below); none ships with the
server. Design: `docs/adr/0002-modules-and-tenancy.md`.

## What changes on upgrade

Migration 0046 (it runs at boot, like every migration):

- adds the `tenant` table with one row, `default`
  (`00000000-0000-0000-0000-000000000001`), and `tenant_setting`;
- adds a `tenant_id` column to every table that holds a company's data (61 of
  them), fills it with the default tenant, and adds it to their primary keys
  and unique keys (unit numbers, usernames, invoice numbers are unique per
  tenant);
- moves the per-company settings (`documents.required_default`, the compliance
  scan's thresholds) from `settings` to `tenant_setting`;
- turns row-level security on, and forces it, on every one of those tables.

Instance-wide tables stay without a tenant: `tenant`, `settings` (the install
id, signing keys), `rate_limit_bucket` (migration 0047; its keys start with the
tenant) and `__drizzle_migrations`. `job` and `admin_audit` allow no
tenant, for the server's own work (pruning, queueing the compliance scan) and
for `olliefms tenant` commands.

The migration rewrites every table once and takes a few seconds per million
rows; take a backup first, as for any upgrade. The API answers exactly as
before: no response carries a tenant id. Stop every instance before upgrading:
a server older than 0046 sets no tenant on its connections, so once the
migration has run it sees no rows and can write none.

## Database role

Row-level security binds only a role that is not a superuser and has no
`BYPASSRLS`. A server that connects as a superuser still works with one tenant,
because there is only one, and logs this at boot:

```
the database role is a superuser or has BYPASSRLS, so row-level security is not enforced
```

A server with a tenancy module refuses to boot instead. The compose file's
`olliefms` user is the image's superuser. To run as an ordinary role (the
recommended setup, and required for several tenants):

```sql
-- As the superuser, once.
create extension if not exists vector;
create extension if not exists pg_trgm;
create role olliefms_app login password '...';
alter database olliefms owner to olliefms_app;
alter schema public owner to olliefms_app;
-- Hand over what the old role created (tables, sequences, functions, schemas
-- of modules).
reassign owned by olliefms to olliefms_app;
```

Then point `DATABASE_URL` at `olliefms_app`. The role owns the tables, so it
runs migrations, and `FORCE ROW LEVEL SECURITY` binds it even as owner. Run
`reassign owned` while the server is stopped, in every database the old role
owns objects in.

On a managed database (RDS, Cloud SQL, Azure) the admin user is usually not a
true superuser and has no `BYPASSRLS`, so it is already bound; check with:

```sql
select rolname, rolsuper, rolbypassrls from pg_roles where rolname = current_user;
```

## How a request finds its tenant

The first middleware of every request picks the tenant. With no tenancy module
that is always `default`. With one, the module decides from the request (its
host name, say); an unknown host answers 404 with an empty body, and a
suspended tenant 403 `tenant-suspended` (problem+json), before authentication. A
closed one is served only in part ([closing a company](#closing-a-company)).
The 404 to `GET /v1/brand` may be read by a page on any origin, so that an app
on an address of its own can say that no company has this one. The company's own
apps (`CORS_ORIGINS`) can read the 403 too, and say that it is suspended.

The tenant is then set on each database connection as it is borrowed from the
pool (`app.tenant_id`), and every table's policy shows and accepts only rows
whose `tenant_id` equals it. A new row takes its tenant from the same setting,
so the code never writes a tenant id itself. A connection with no tenant set
sees no rows and can write none.

The server's own work (claiming jobs, LISTEN, migrations, pruning) runs as the
system, which sees every tenant (`app.tenant_scope = 'all'`). A claimed job
runs as the tenant that queued it.

## Addresses and sign-in

A tenant's base URL (`tenant create --base-url https://acme.example.com`)
stands in for `PUBLIC_BASE_URL` in everything that tenant sees: links the
server writes, the passkey RP ID (its host name) and, in built-in mode, its
identity provider's issuer, `<base URL>/idp`, and the API resource its tokens
name (the URL's origin). A tenant with no base URL (normally only `default`) uses the
environment's `PUBLIC_BASE_URL`, `API_RESOURCE`, `RP_ID` and `IDP_ISSUER`.

In built-in mode each tenant's identity provider is its own: its own users,
clients and consents (row-level security), its own signing keys (made on the
tenant's first request to an instance), its own discovery document and key set
at `<base URL>/idp/...`, and its own session cookies. A token one tenant's
issuer signed is refused at every other tenant as "wrong issuer". The settings
of the built-in identity provider (`IDP_*`, `AUTH_LOCAL_SIGNIN`,
`IDP_SIGNING_ALG`, token lifetimes) apply to every tenant alike; the first owner
from `IDP_BOOTSTRAP_OWNER_*` and `IDP_CLIENTS_FILE` are the default tenant's.
Another tenant's first owner and app clients are below.

With an external issuer (`OIDC_ISSUER`) there is one issuer and one API
resource (`API_RESOURCE`, `OIDC_AUDIENCE`) for the whole server, whatever the
tenant; principals are still per tenant, so the same outside user is a
different principal in each tenant they are registered or provisioned in. A
separate external issuer per tenant is not offered; in built-in mode each company
can let its people sign in at [its own server](company-sign-in.md) instead. Its tokens don't say
which tenant they are for: **a scope it grants counts in every tenant where that
user has a principal**, `system:admin` included. So:

- `OIDC_PROVISIONING` must be `off` with a tenancy module, or boot fails: `create`
  and `link-verified-email` would each let one tenant's people into all the others.
- Register each principal in its own tenant
  (`olliefms --tenant <slug> principal add ...`).
- Don't register one person in two tenants unless they should hold the same
  scopes in both. Built-in accounts have no such limit: each tenant's are its own.

Each instance learns a tenant's base URL when it first serves a request for it,
runs one of its jobs, or runs a command in it. There is no command to change a
tenant's base URL: a change would invalidate every token, session and passkey
its users hold.

## Setting a company up from outside

What a sign-up service, or a script, does for a new company. It needs a service
account with `instance:provision` ([operator access](operator-access.md)) and no
shell on the host.

1. `POST /v1/instance/tenants` with the slug, name and base URL. The base URL
   is optional there, but without one step 2 answers 409 `no-base-url`.
2. `POST /v1/instance/tenants/{slug}/owner-invitation` with `{"username":
   "olive", "displayName": "Olive Owner", "email": "olive@acme.example"}`. The
   answer holds a one-time `url` at the company's own address. Send it to the
   person: they set a password there (a passkey, with `AUTH_LOCAL_SIGNIN=false`)
   and can sign in. The server sends no email for this itself.

The link works for 24 hours unless `ttlSeconds` says otherwise (5 minutes to 72
hours). It is a secret: anyone who has it before its person uses it becomes the
company's owner. The answer is never stored, so the call refuses an
`Idempotency-Key`.

If the email is lost or the address was wrong, call it again with the same
`username`: the new link ends the one before, and a `displayName` or `email` you
send replaces the account's. Once the person has set a password or a passkey the
call answers 409 `owner-exists` for good, even if that is removed later, so it can't be used to get into a
company that is in use. For that company's owner who is locked out, use the CLI
on the host. On the host, `olliefms --tenant <slug> create-owner ...` still
makes a first owner with a password.

**The apps' clients.** `IDP_TENANT_CLIENTS_FILE` names a file in the form of
[`IDP_CLIENTS_FILE`](../../README.md#clients), applied to every tenant except
`default`. In its `redirectUris` and `postLogoutRedirectUris`, `{tenant}` is the
tenant's slug and `{base_url}` its base URL without a trailing slash. `{base_url}`
can only start a URI, and `{tenant}` can only be the whole first part of a host
name under a domain you own, or come after the host:

```json
{
  "clients": [
    {
      "clientId": "office",
      "name": "OllieFMS",
      "authMethod": "none",
      "redirectUris": ["{base_url}/callback"],
      "postLogoutRedirectUris": ["{base_url}/"],
      "firstParty": true
    },
    {
      "clientId": "driver",
      "name": "OllieFMS Driver",
      "authMethod": "none",
      "redirectUris": ["https://{tenant}.driver.example.com/callback"],
      "firstParty": true
    }
  ]
}
```

The file is read once, at boot, and a bad one stops the server. Each tenant gets
its clients on its first request to each server process, so a new company has
them before anyone can sign in, and after you change the file and restart, every
company follows. A client taken out of the file stays where it was made. If a
company already uses one of the client ids for a service account or a
self-registered client, nothing in the file is applied to that company, and the
server logs `IDP_TENANT_CLIENTS_FILE: nothing applied to <slug>`. A client secret
in the file is the same for every company, so give the apps `"authMethod":
"none"`.

**Changing a redirect address without breaking sign-ins.** While old and new
server processes run side by side (a rolling deployment), an old one that meets a
company for the first time puts the old file's addresses back, and a client whose
addresses change loses its users' sign-ins. So add the new address beside the old
one, deploy, move the app, and take the old address out in a later deployment.
Or stop the old processes before you start the new ones.

**An app at an address of its own.** When a company's app is not at its base URL
(`https://acme.driver.example.com` calling `https://acme.example.com`), list it in
`CORS_ORIGINS` with the slug as `{tenant}`:
`CORS_ORIGINS=https://{tenant}.driver.example.com`. Each company's address may
then call that company only. `{tenant}` must be the whole first label, over a
domain with a dot in it (or `localhost`).

**The Sign in button.** A new owner chooses a password from the link you sent, and
the page after it links to the app when you say where the apps are. The
placeholders follow the rules above, and hold for `default` too, except that it
has no `{tenant}`, so an address with one gives it no button:

```bash
OFFICE_APP_URL={base_url}/sign-in
DRIVER_APP_URL=https://{tenant}.driver.example.com/
```

## Admin CLI

Every command works in one tenant: `default`, or the one named by `--tenant`
or `OLLIE_TENANT`:

```bash
olliefms user list                       # the default tenant
olliefms --tenant acme user list         # tenant acme
OLLIE_TENANT=acme olliefms user list
```

Managing tenants themselves:

| Command | What it does |
| --- | --- |
| `tenant list [--json]` | Every tenant: slug, name, status, base URL. |
| `tenant create <slug> --name N [--base-url https://...] [--demo]` | Add a tenant. `--demo`: a company of made-up records, for good ([demo company](demo-company.md)). A slug is lower-case letters, digits and hyphens. The base URL's host name must be no other tenant's, nor the server's own (`base-url-taken`), whatever the port or path. |
| `tenant suspend <slug>` | Its requests answer 403 (on every instance within ten seconds) and its jobs wait. Nothing is deleted. `default` can't be suspended. |
| `tenant resume <slug>` | Undo `suspend`. |
| `tenant close <slug> --reason canceled\|paused\|unpaid [--from TIME] [--records-kept-until TIME]` | Its people can only sign in and export its records, now or from a time to come ([below](#closing-a-company)). `default` can't be closed. |
| `tenant reopen <slug>` | Undo `close`, or call off one to come. |
| `tenant deletion schedule <slug> --reason requested\|year-over [--after TIME]` | Say from when a closed tenant may be deleted, and warn its owners ([below](#deleting-a-company)). Deletes nothing. |
| `tenant deletion cancel <slug>` | Call that off. |
| `tenant delete <slug> [--confirm <slug>] [--told-on DAY] [--allow-missing-files]` | Delete a closed tenant for good. A trial run without `--confirm`. |
| `demo code create\|show\|revoke` | The pairing code of a demo company; works in the `--tenant` one ([demo company](demo-company.md)). |
| `tenant chrome show\|set\|remove` | The module that draws a company's own menu and bars ([chrome modules](chrome-modules.md)); works in the `--tenant` one. |
| `tenant features list\|set` | The features a company uses ([feature switches](feature-switches.md)); works in the `--tenant` one. |
| `tenant settings list\|set\|unset` | A tenant's own fleet settings (below); works in the `--tenant` one. |

The operator can also list, add, suspend, resume, close and reopen tenants, schedule a
deletion or call it off, and invite a
tenant's first owner, over the API, with
the `instance:read`, `instance:provision` and `instance:write` scopes
([operator access](operator-access.md)).

Each command writes one `admin_audit` row with no tenant. The server
never deletes a tenant by itself. Without a tenancy module the server serves only `default`, so
tenants created there sit idle until one is loaded.

`push rotate-key` is the one other command that reaches past its tenant: the
Web Push (VAPID) key pair is the instance's, so rotating it drops every
tenant's push subscriptions, whichever `--tenant` it runs in, and its
`admin_audit` row has no tenant.

## Closing a company

For a company that cancelled, paused or did not pay. Its people can still sign in
and [take its records out](company-export.md), and nothing else works until it is
reopened. Nothing is deleted.

```bash
# At the end of the paid time, set the day someone cancels:
olliefms tenant close acme --reason canceled --from 2027-01-31T00:00:00Z \
  --records-kept-until 2028-01-31
olliefms tenant reopen acme        # paid again, or changed their mind
```

A billing service does the same over the API, with `instance:write`:
`PUT /v1/instance/tenants/{slug}/closure` with `{"reason": "canceled", "from":
"2027-01-31T00:00:00Z", "recordsKeptUntil": "2028-01-31T00:00:00Z"}`, and `DELETE` to
reopen. Both can be repeated. A `PUT` replaces the reason and both times; without
`from` it closes now, or leaves a closed company closed since when it was.

| | Closed | Suspended |
| --- | --- | --- |
| For | A company that cancelled, paused or did not pay | Abuse, or a security problem |
| Sign-in and the export | Work | 403 `tenant-suspended` |
| Who of the operator's staff looked at the set-up | Works | 403 `tenant-suspended` |
| Everything else | 403 `company-closed`, within ten seconds on every instance | 403 `tenant-suspended` |
| An owner cutting off an account or an app | Works | No |
| Emails and webhooks already queued | Sent | Wait |
| Daily work, modules | Stop | Stop |
| Drivers, tablets | Refused; nothing they have is lost, and pairings last | Refused |
| Customers' tracking links | Answer as ended | 403 |
| Deleting old positions, notifications and logs by age | Goes on | Goes on |

A company can be both. A suspension wins, and once it is lifted the company is still
closed. `tenant list` and the API show `closing` in either case.

`--records-kept-until` is shown to the company's owner, and that is all: **the server
never deletes a company by itself**, on that day or any other, save the
[demos that visitors start](demo-company.md#demos-that-visitors-start-themselves). That takes
[a command](#deleting-a-company).

`GET /v1/me` tells an app that the company is closed, or when it will be. Set `ACCOUNT_URL` to
where a company manages its account with you; owners get it there as
`company.accountUrl`. `{tenant}` in it is the company's slug, as the first part of the
host name or after the host:

```
ACCOUNT_URL=https://billing.example.com/?company={tenant}
```

On upgrade (migration 0097) no company is closed and nothing changes for anyone, except
that owners gain the `company:export` scope. It builds an index on `position` and one on
`events`, a few seconds per million rows, during which nothing can be written to them.
Close no company until every server process runs the new version: an older one serves it
in full.

## Deleting a company

For good, with every record, account and file: because it asked, or because the time you
keep a closed company's records is over. **This can't be undone.** Nothing does it for you.

1. Close the company if it is open (`tenant close`). When someone asks for a deletion, first
   make sure that they are an owner of the company, for instance by answering to the address
   on its owner's account.
2. Schedule it. The soonest is eight days ahead, and for `year-over` the day in
   `--records-kept-until`. Over the API: `PUT /v1/instance/tenants/{slug}/deletion`.

   ```bash
   olliefms tenant deletion schedule acme --reason requested
   ```

   The server emails every active owner two weeks before (or at once, within an hour, when
   there is less time), and again three days before. `GET /v1/me` shows it to them too.
3. From that day, on the host, look first and then delete:

   ```bash
   olliefms tenant delete acme                  # a trial run: what it has, what stands in the way
   olliefms tenant delete acme --confirm acme
   ```

It refuses (exit code 4) when the company is open, the day has not come, or no warning was
sent at least seven days before (one that failed or still waits does not count). A warning
that goes out late moves the day to a week after it. If email is off, or no owner has an address that works, tell
them another way and add `--told-on 2027-03-01`, the day you did. A suspended company gets no
email, so it needs `--told-on` too.

Opening the company again calls the deletion off, and so does closing it with another reason
or time, or `tenant deletion cancel`.

Run it with the server's own settings: it needs the database and the document store
(`DOCUMENT_STORE_PATH` or the S3 settings). If files the company's documents name are not in
that store it refuses, since the settings are then probably not the server's; add
`--allow-missing-files` if they really are lost.

It waits twelve seconds for every server process to stop serving the company, and up to ten
minutes for its jobs that are running. Then it deletes the files, and the rows in one
transaction: about a minute per million rows, longer beside many other companies. Don't run
other commands in that tenant (`--tenant`) meanwhile. If it stops half way, `tenant list`
shows `deleting` and the server logs a warning every hour: run the same command again. If only
the rows were left, it asks for `--allow-missing-files`, because the files are gone. A company whose deletion has begun can't be opened again.

What stays:

| What | For how long |
| --- | --- |
| The slug and base URL, marked `deleted` in `tenant list`, so that nobody else gets that address | For good |
| `admin_audit` rows of yours about the company: its slug and base URL, the name you gave it, the username you invited, when support looked at its set-up (not who or why), and this deletion with its counts | For good |
| Backups of the database | As long as you keep them. On the hosted service: 14 days |
| Deleted files, if the document store keeps them (soft delete, versions, backups) | As the store is set. On the hosted service: 30 days |
| The server's own log lines | As you keep them |

**After restoring a backup** made before a deletion the company is back. Run the deletion
again for each company deleted since: keep a list outside this database (slug and day). The
restored row still has its schedule only if that was set before the backup; otherwise close,
schedule, and use `--told-on` with the day they were first told.

What a company paid you is not here but with your billing service, which has its own rules
about how long invoices are kept.

On upgrade (migration 0098) nothing is deleted. It adds ten small indexes, and gives
up after 30 seconds if it can't get at a table. Don't schedule or
delete until every server process runs the new version: an older one goes on serving a
deleted company's address.

## Settings per tenant

Environment variables are the instance's settings. Nineteen of them are fleet
preferences, and a tenant may set its own value, which wins for that tenant:

| Setting | What it is |
| --- | --- |
| `GEOFENCE` | `on`, `arrival` or `off` |
| `GEOFENCE_RADIUS_METERS` | the radius for a facility that sets none |
| `GEOFENCE_DWELL_SECONDS` | how long inside or outside before a time is written |
| `RUNNING_LATE_NOTIFY_MINUTES` | how late an ETA must be to notify |
| `COMPLIANCE_NOTICE_DAYS` | days before a compliance date to notify |
| `TRACKING_EXPIRE_AFTER_DELIVERY_DAYS` | days after final delivery that tracking links stop |
| `TRACKING_MAX_DAYS` | days after it is made that a tracking link stops, whatever else |
| `MAINTENANCE_DUE_SOON_DAYS` | days before a maintenance service is due to call it due soon |
| `MAINTENANCE_DUE_SOON_MILES` | miles before a maintenance service is due to call it due soon |
| `MAINTENANCE_DUE_SOON_ENGINE_HOURS` | engine hours before a maintenance service is due to call it due soon |
| `HOS_CYCLE` | the hours of service cycle: `70_8` or `60_7` |
| `HOS_AVERAGE_SPEED_MPH` | the speed hours of service plans drive at |
| `HOS_SERVICE_MINUTES` | time on duty at a pickup or delivery with no usual time yet |
| `HOS_PRE_TRIP_MINUTES` | time on duty before setting off, and after each 10-hour rest |
| `HOS_SPLIT_SLEEPER` | `suggest` a split sleeper berth where full rests are late, or `off` |
| `HOS_FROM_POSITIONS` | `on` carries hours entered on from the truck's positions, or `off` |
| `ATTENTION_SILENT_MINUTES` | time without word from a trip under way, or the tablet of a truck at work, before it [needs attention](attention.md) |
| `ATTENTION_FREE_MINUTES` | time at a stop before a truck counts as held |
| `ATTENTION_PICKUP_HOURS` | how long before a pickup a load or trip still missing something is listed |
| `MILES_FILL` | `auto` fills in the miles nobody entered from a routing service, `all` from the built-in map too where no service is named, `suggest` [only shows them](computed-miles.md) |

```bash
olliefms --tenant acme tenant settings list            # its value and the instance's
olliefms --tenant acme tenant settings set GEOFENCE_RADIUS_METERS 800
olliefms --tenant acme tenant settings unset GEOFENCE_RADIUS_METERS
```

A company's owner changes the same settings over the API (`system:admin`):
`GET /v1/settings/fleet` shows its own value, the server's and the one in use,
and `PATCH /v1/settings/fleet` with `{"GEOFENCE_RADIUS_METERS": "800"}` sets one
or several, all or none; `null` goes back to the server's.

Values are checked as the environment variable is. Each `set` and `unset`
writes an `admin_audit` row in that tenant. Every instance uses a change within
ten seconds. Everything else (database, storage, proxies, modules, jobs,
retention, rate limits) is the instance's alone.

Which features a company uses is its own choice too:
[feature-switches.md](feature-switches.md).

The values live in `tenant_setting` (keys `tunable:<SETTING>`), beside the
tenant's other stored settings (`documents.required_default`, the compliance
scan's daily markers).

## Files

The default tenant's document files stay where they were. Another tenant's go
under `t/<tenant id>/` in the same store (`DOCUMENT_STORE_PATH`, or the S3
bucket), so a file shared by two tenants is stored twice and purging one
tenant's never touches the other's.

## Jobs

Each job belongs to the tenant that queued it, or to none (the server's own).
The runner picks the due job of the tenant with the fewest running, so one
busy tenant doesn't hold up the rest. A suspended tenant's jobs stay queued
until it is resumed. A closed tenant's are finished, except its modules' and the
daily report to a factor, which wait. Dedupe keys are per tenant.

```sql
-- Jobs per tenant and state.
select t.slug, j.status, count(*)
from job j left join tenant t on t.id = j.tenant_id
group by 1, 2 order by 1, 2;
```

Run queries like these as a superuser, or after
`select set_config('app.tenant_scope', 'all', false);`: as the server's role
with no tenant set, every tenant table looks empty.

## Several instances

Nothing changes: any instance serves any tenant. Event notifications carry the
tenant (`<tenant id>:<event id>`), so each instance's event streams and modules
see only their tenant's events. Advisory locks are taken per tenant; the
default tenant keeps the keys it always used.

## Several tenants

A tenancy module (`tenancy` in its definition, module interface 0.2.0 or later) maps a
request to a tenant. Load at most one: two fail boot. A module's own tables
must carry `tenant_id` and row-level security (`docs/operations/modules.md`,
"Tenancy"); boot refuses a module whose tables don't.

Set `RATE_LIMIT_STORE=postgres` on a multi-instance server so the per-network
limits hold across instances; buckets are per tenant either way.

### Long lists

An instance has 10 database connections for all its companies. Two settings of
the instance keep one company's long lists from taking them all:

| Setting | Default | |
|---|---|---|
| `LIST_TIMEOUT_SECONDS` | 10 (0 to 600) | How long one query of a list may run before Postgres stops it: 422 `list-too-slow`. 0 leaves it to the database's own `statement_timeout`. |
| `LISTS_AT_ONCE` | 4 (1 to 100) | Lists one company reads at once on an instance. More wait their turn, and after 8 seconds are answered 429 with `Retry-After`. |

A company with very many records whose lists are stopped needs a higher limit
or a faster database. Reports, writes, exports, imports and jobs are not
limited. Why: `docs/design/list-limits.md`.

## Looking at it

```sql
select id, slug, name, status, base_url from tenant;
-- Tables without row-level security (should list only tenant, settings and
-- rate_limit_bucket).
select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r' and not c.relforcerowsecurity;
```
