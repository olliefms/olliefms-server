# Modules: installing and running

For whoever deploys and administers an olliefms server. The design is in
`docs/adr/0002-modules-and-tenancy.md`; the interface modules are written
against is `src/module-api/` (published as `@olliefms/module-api`); the code
rules are in `AGENTS.md`; the states are in `docs/STATE_MACHINES.md`, section 34.

## What a module is

A module is an npm package that the server loads at boot and runs in its own
process. It can:

- keep its own tables, in its own Postgres schema `mod_<name>`, created by its
  own migrations;
- receive the server's journal events it subscribes to, in order, at least once;
- run background jobs (`<name>.<kind>`) in the server's job runner;
- declare settings, some of them secret, that administrators edit through the
  API or the CLI;
- connect to an outside system through a browser sign-in (OAuth or similar),
  keeping the credentials it gets back;
- add CLI commands (`olliefms <name> <command>`);
- add its own scopes (`<name>.<resource>:<action>`), its own kinds of record
  that it writes journal events about (`<name>.<kind>`), and its own
  notification types (`<name>.<type>`). See "Scopes, events and notifications".

A module adds no HTTP routes. The core owns the whole API, so every client works
the same against every server whatever modules it runs; modules are configured
through the generic `/v1/modules` routes. Backends that replace what a core
feature does behind its routes (accounting, positions, invoice delivery) come
later, one feature area at a time.

A module runs in the server process with the server's database access. It is
trusted code: install only modules you trust as much as the server itself. The
server does not yet check signatures on module packages.

No module ships with the server. `examples/modules/hello` is a sample that shows
every part of the interface.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `OLLIE_MODULES` | empty | Comma-separated modules to load, in order: npm package names, resolved from the server's own `node_modules`, or absolute paths to a package folder or its entry file. Empty loads none and changes nothing. An entry listed twice, or with spaces, fails boot. |
| `MODULES_SECRET_KEY` | none | 32 random bytes in base64 (`openssl rand -base64 32`). Encrypts modules' secret settings and connect credentials in the database (AES-256-GCM). Required when any loaded module has a secret setting or a connect flow; boot fails naming the module otherwise. Every instance needs the same value. |

A module that does not load, has an invalid definition, needs a module API
version this server does not provide (its `coreApi` range), takes a reserved
name, or shares a name with another module, fails boot with a message naming
the `OLLIE_MODULES` entry. The CLI fails the same way, so check a new module
with `olliefms module list` before restarting the server.

Keep `MODULES_SECRET_KEY` with your other secrets and back it up: the database
holds only ciphertext. There is no rotation yet. If the key is lost or changed,
the stored secrets no longer decrypt: re-enter every secret setting, and
disconnect and reconnect every connected module.

## Installing a module

Prepare the module's folder with its own dependencies installed (in it,
`npm ci --omit=dev`, which brings its copy of `@olliefms/module-api`), then
build your own image on top of the server's with that folder in it:

```dockerfile
FROM olliefms-server:latest
COPY qbo/ /opt/modules/qbo/
```

and set `OLLIE_MODULES=/opt/modules/qbo`. Mounting the folder as a volume works
the same way. A package name instead of a path is resolved from the server's own
`/app/node_modules`, which suits a server built from source with the module
added to its `package.json`.

Restart every instance with the same `OLLIE_MODULES`. At boot the server applies
the core's migrations, then each module's in its own schema, under the same
lock, so instances booting together do not race. Each module gets a row in
`module_state`, disabled.

## Turning a module on and off

A loaded module starts **disabled**: it gets no events, and its jobs wait. Look
at its settings first, then enable it:

```bash
olliefms module list
olliefms module enable qbo
```

or `PATCH /v1/modules/qbo` with `{"enabled": true}` (`system:admin`). Enabling
starts event delivery at the newest event: nothing written before, or while it
was off, is delivered. Disabling stops delivery and holds its jobs (they wait,
looked at again every ten minutes, without using up their tries); enabling it
again lets them run. Its settings, connection and data stay either way.

Taking a module out of `OLLIE_MODULES` deletes nothing: its `module_state` row,
its `mod_<name>` schema and its data stay, and its queued jobs wait unclaimed.
Listing it again picks up where it was. To remove its data for good, drop the
schema by hand once you are sure (`drop schema mod_qbo cascade`).

## Settings and secrets

`GET /v1/modules/{name}/settings` answers the module's settings as JSON Schema,
the current values, and for each secret setting only whether it is set.
`PUT` replaces them as a whole: a setting left out takes its default, a secret
left out keeps its value, and `null` clears one. Secrets are never returned by
the API or the CLI, never written to the audit log (only which settings
changed), and are stored encrypted.

## Connecting to an outside system

A module with a connect flow is connected by an administrator in a browser:

1. `POST /v1/modules/{name}/connect` (optionally with `returnTo`, a page on this
   server's origin or one `CORS_ORIGINS` lists) answers a URL at the outside
   system. It carries a single-use state, valid for 10 minutes.
2. The administrator signs in there; the outside system sends the browser back
   to `PUBLIC_BASE_URL/v1/modules/{name}/connect/callback`.
3. The server checks the state and that the administrator who started the flow
   still holds `system:admin` (a role taken away meanwhile refuses it, with an
   audit row), the module turns the answer into credentials, and they are
   stored encrypted. The browser goes to `returnTo` with
   `module=<name>&connect=connected` (or `connect=error`), or sees JSON.

Register `PUBLIC_BASE_URL/v1/modules/{name}/connect/callback` as the redirect
URI in the outside system's app settings. `DELETE /v1/modules/{name}/connect`
drops the credentials and asks the module to revoke them there. When a module
finds its credentials refused it marks the connection `error`, with a reason
shown in `GET /v1/modules/{name}`; connect again to fix it.

## Network

The server itself makes no new outbound calls for modules. A module calls
whatever its outside system needs; its documentation should say which hosts.
The connect callback is a public route under `/v1`: a reverse proxy that only
forwards some paths must forward `/v1/modules/*/connect/callback`.

## Several instances

Every instance must have the same `OLLIE_MODULES`, the same module versions and
the same `MODULES_SECRET_KEY`. Module state is in the database, so enabling a
module on one instance enables it everywhere. Event delivery runs as one
`module.events` job per module in the `delivery` lane, on whichever instance
claims it; when an event a module wants is written, the instance that sees it
moves that job to now.

## Upgrading

Migration 0045 adds `module_state` and `module_connect_state`. It changes
nothing for a server with no modules. Migration 0046 adds `tenant_id` to both;
existing state becomes the default tenant's. A module's own tables need the
module's own tenancy migration (see Tenancy above) before this server boots
with it.

A new version of a module may bring migrations; they run at the next boot. Roll
back a module only to a version whose migrations match the database: a module's
schema newer than the module makes `olliefms` commands stop with exit 5, as the
core's does.

Module interface 0.3.0 (migration 0060, factoring) adds the factoring backend
and changes nothing else; a module whose `coreApi` is `^0.2.0` must accept
0.3.0 (for example `^0.3.0`, after checking it) to load.

## Tenancy

The server keeps every company in one database, separated by a `tenant_id` on
each row and PostgreSQL row-level security (docs/operations/tenancy.md).
Modules are installed and enabled per server, but their state (on or off,
settings, connection, event cursor) is per tenant: enabling a module turns it
on for the tenant the request or `olliefms --tenant` command is in. Event
delivery runs one `module.events` job per tenant.

A module's own tables follow the same rule. Every table in `mod_<name>` must
have a `tenant_id` column and row-level security turned on and forced, with a
policy; boot fails otherwise, naming the table. Give each table:

```sql
"tenant_id" uuid NOT NULL DEFAULT public.ollie_current_tenant() REFERENCES public.tenant(id)
```

plus `tenant_id` in its primary and unique keys, and:

```sql
ALTER TABLE "t" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "t" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation" ON "t"
  USING (public.ollie_tenant_visible("tenant_id"))
  WITH CHECK (public.ollie_tenant_visible("tenant_id"));
```

The column fills itself, so a module's inserts don't name it.
`ctx.tenant()` gives the current tenant's id when a module needs it (an outside
system's account per tenant, say). `examples/modules/hello/migrations/0001_tenancy.sql`
converts a module written for interface 0.1.0; its old rows go to the default
tenant. A module built for 0.1.0 does not load on this server (its `coreApi`
range must accept the server's interface version).

One module may also supply the tenancy provider (`tenancy` in its definition):
it maps each request to a tenant and lists tenants. At most one module may;
with none, the server serves only the default tenant. Such a module is the
operator's: `/v1/modules` lists it in the default tenant only, and answers every
other company 404 for it. The server uses the provider whether the module is on
or off: the switch is for the events and jobs such a module may have, which
another company's are set with `olliefms --tenant <slug> module enable|disable`. `GET /v1/system/version` still
names it to everybody, as the module exception asks.

## Factoring backends

A module may connect factoring companies' own systems (interface 0.3.0):
`factoring: { submit, report? }` in its definition. A factor record that names
the module (`module` on `/v1/factors`) can then have schedules submitted with
method `module`. The server calls `submit` from its `factoring.submit` job
with the schedule PDF and each invoice's files (the invoice and the documents
its customer requires) and records the reference it returns; `report` is
called once a day from `factoring.report` and returns the movements the factor
reported, each recorded once by its reference. Both run as the factor's
tenant, outside any transaction, and wait while the module is disabled; throw
`RetryLater` when the factor's system is down. The module never writes the
core's tables. Details: [factoring](factoring.md).

## Scopes, events and notifications

A module may declare scopes of its own, named `<module>.<resource>:<action>`
(for example `hello.greetings:read`). They are added to the server's catalog at
boot for every loaded module, enabled or not, so turning a module off never
changes what a token means. `GET /v1/system/version` lists them after the core's
scopes, with the server's scope prefix like the others; `docs/scopes.md` lists
the core's only.

Who holds them:

- **Built-in accounts** (no `OIDC_ISSUER`): the `owner` role holds every module
  scope. Each other role holds the module scopes whose module names it in
  `defaultRoles` (`fleet_manager`, `dispatcher`, `billing`, `safety`, `driver`); `olliefms module list --json` and `GET /v1/modules/<name>`
  show each module's scopes and those roles. A role name the server does not
  know grants nothing. To give one to someone whose role lacks it, grant it as an extra
  scope (`olliefms idp user scope grant <user> <scope>`). Taking a module out of
  `OLLIE_MODULES` drops its scopes from every role; a stored extra scope that no
  loaded module defines grants nothing.
- **An outside identity provider** (`OIDC_ISSUER` set): add the module's scopes,
  with the prefix, to the provider's API and grant them as you grant the core's.
  The server ignores `defaultRoles` in that mode.

A module's events (`GET /v1/events`, the event stream, webhooks never: webhooks
carry notifications) are about its own kinds of record, `<module>.<kind>`, and
reach only callers holding the scope it names for that kind. Its notifications
work like the core's: in-app, Web Push, and webhooks (unless the module marks a
type in-app only), each recipient able to turn them off in
`/v1/me/notification-settings`. A module notification reaches those holding one
of the type's scopes, or one person the module names who holds one.

A module writes its events and notifications in the same transaction as its own
rows, so they appear only if its work commits. They are recorded with actor
`system`.

## Events and failures

A module's events are delivered one at a time in journal order. When its
handler fails:

- with a retryable error (the module says the outside system is busy), the
  delivery waits and tries the same event again, with backoff (or after the
  wait the module asked for), up to 25 times; new events do not cut the wait
  short;
- when what failed is the server's own work around the handler (reading the
  journal, saving how far it got), it waits and tries again the same way. A
  database error inside the handler is the module's to call retryable;
- otherwise, or once retries run out, delivery stops at that event. Nothing
  after it is delivered until an administrator resumes it. `GET /v1/modules`
  and `olliefms module list` show `events.error`.

To resume from the event that failed, enable the module again
(`olliefms module enable <name>`, or `PATCH` with `{"enabled": true}`) once the
cause is fixed. To skip what was missed instead, disable and then enable it:
delivery starts again at the newest event.

## What a module sees

A module runs inside the server, with the server's privileges: install only
modules you trust, as you would the server itself. Its events carry the
journal's payloads whole. Fields that the API masks from some readers (pay
rates, a driver's compliance details, before and after values of a change) are
not masked for a module, which may copy them to its outside system. Read a
module's documentation for what it sends where.

## Looking at modules

```bash
olliefms module list            # versions, on or off, event delivery, connection
olliefms module list --json
```

In SQL:

```sql
-- Each module's state; credentials and secrets are ciphertext.
select name, enabled, event_cursor, delivery_error, connection_status, connection_account
from module_state;

-- Its jobs: event delivery and its own.
select kind, status, attempts, run_after, last_error
from job where kind = 'module.events' or kind like 'qbo.%' order by run_after;

-- Who changed what (never a secret value).
select at, command, os_user, result, detail from admin_audit
where command like 'module %' order by at desc limit 20;
```

## Writing a module

Start from `examples/modules/hello`: a `package.json`, a default export made by
`defineModule` from `@olliefms/module-api`, and a `migrations/` folder in
drizzle-kit's format (SQL files and `meta/_journal.json`; unqualified table
names land in `mod_<name>`). A module imports nothing from the server but
`@olliefms/module-api`, and writes only its own schema; it writes to the
journal and raises notifications only through `writeEvent` and `notify` on its
database handle, for the event kinds and notification types it declares. Under the OllieFMS Module
Exception a module that does so may carry any licence
(`docs/legal/MODULE-INTERFACE.md`).
