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
suspended tenant 403 `tenant-suspended` (problem+json), before authentication.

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
Make another tenant's first owner with
`olliefms --tenant <slug> create-owner ...`.

With an external issuer (`OIDC_ISSUER`) there is one issuer and one API
resource (`API_RESOURCE`, `OIDC_AUDIENCE`) for the whole server, whatever the
tenant; principals are still per tenant, so the same outside user is a
different principal in each tenant they are registered or provisioned in. A
separate external issuer per tenant is not offered yet. Its tokens don't say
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
| `tenant create <slug> --name N [--base-url https://...]` | Add a tenant. A slug is lower-case letters, digits and hyphens. The base URL's host name must be no other tenant's, nor the server's own (`base-url-taken`), whatever the port or path. |
| `tenant suspend <slug>` | Its requests answer 403 (on every instance within ten seconds) and its jobs wait. Nothing is deleted. `default` can't be suspended. |
| `tenant resume <slug>` | Undo `suspend`. |
| `tenant settings list\|set\|unset` | A tenant's own fleet settings (below); works in the `--tenant` one. |

The operator can also list, add, suspend and resume tenants over the API, with
the `instance:read` and `instance:write` scopes
([operator access](operator-access.md)).

Each command writes one `admin_audit` row with no tenant. A tenant is never deleted by
the server. Without a tenancy module the server serves only `default`, so
tenants created there sit idle until one is loaded.

`push rotate-key` is the one other command that reaches past its tenant: the
Web Push (VAPID) key pair is the instance's, so rotating it drops every
tenant's push subscriptions, whichever `--tenant` it runs in, and its
`admin_audit` row has no tenant.

## Settings per tenant

Environment variables are the instance's settings. Eighteen of them are fleet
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
| `ATTENTION_SILENT_MINUTES` | time without word from a trip under way before it [needs attention](attention.md) |
| `ATTENTION_FREE_MINUTES` | time at a stop before a truck counts as held |
| `ATTENTION_PICKUP_HOURS` | how long before a pickup a load or trip still missing something is listed |
| `MILES_FILL` | `auto` fills in the miles nobody entered from a routing service, `all` from the built-in map too, `suggest` [only shows them](computed-miles.md) |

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
until it is resumed. Dedupe keys are per tenant.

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
limits hold across instances; buckets are per tenant either way. A per-tenant
built-in identity provider comes in a later release; until then the built-in
accounts serve the default tenant.

## Looking at it

```sql
select id, slug, name, status, base_url from tenant;
-- Tables without row-level security (should list only tenant, settings and
-- rate_limit_bucket).
select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r' and not c.relforcerowsecurity;
```
