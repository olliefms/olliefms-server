# Company administrators and the server's operator

For whoever deploys an olliefms server, and whoever administers a company on
it. Two different jobs, kept apart since issue #78:

| | Company administrator | Server operator |
| --- | --- | --- |
| Who | A person in the company with the `owner` role | Whoever runs the server |
| Holds | `system:admin` (and the rest of the owner's scopes) | The host's shell; optionally a service account with `instance:read`, `instance:provision`, `instance:support` or `instance:write` |
| Reaches | One company (tenant), everything in it | Every tenant's entry in the server's list, how many of its trucks ran and, to help it, how it is set up; no company's records |
| Works through | The API and any app built on it | The environment, `olliefms ...` on the host, and `/v1/instance/tenants` |

On a self-hosted server with one company the same person usually does both.
Nothing needs setting up for that: the operator scopes are optional.

## Who controls what

| Setting or action | Company administrator | Operator |
| --- | --- | --- |
| Fleet settings: geofence, late notices, compliance notice days, tracking link lifetimes, maintenance and hours of service defaults ([the list](tenancy.md#settings-per-tenant)) | Its own value: `/v1/settings/fleet` | The value a company follows until it sets its own (environment); `olliefms tenant settings` for support |
| Which [features](feature-switches.md) the company uses | Yes: `/v1/settings/features` | When it makes the company, or `olliefms tenant features` for support |
| Outbound email | Own SMTP server, display name, Reply-To, logo ([email and branding](email-and-branding.md)) | Default relay, and whether companies may bring their own (`EMAIL_TENANT_SMTP`) |
| The look of its apps ([theme](email-and-branding.md#the-companys-own-theme)) | Yes: `/v1/system/brand/theme` | Whether companies may have one (`COMPANY_THEMES`) |
| Its own menu and bars in the office app ([chrome module](chrome-modules.md)) | Switches it off and on: `/v1/settings/chrome` | Which module, once reviewed: `olliefms tenant chrome set` |
| Modules | Turn on, set up and connect a loaded one (`/v1/modules`), but not one that [serves the whole server](modules.md#tenancy) | Which are loaded (`OLLIE_MODULES`), `MODULES_SECRET_KEY` |
| Users, roles, owners, OAuth clients, service accounts | Its own | Break-glass commands (`olliefms user ...`, `create-owner`); `IDP_*` settings |
| Everyone's webhooks | List and turn off its own people's | `WEBHOOKS=off` for all |
| Tenants: add, invite the first owner, suspend, resume, close, reopen, schedule a deletion | No | `olliefms tenant ...` or `/v1/instance/tenants` |
| The company's own copy of everything ([export](company-export.md)) | Yes, with `company:export` | No |
| Who of the operator's staff looked at how the company is set up ([below](#helping-a-company)) | Reads it: `/v1/settings/support-access` | Looks, with a name and a reason |
| Rate limits, retention, storage, jobs, signing and push keys, IFTA rate table | No | Environment and CLI only |

## Upgrading

Nothing to do for a server with one company, no migration, and nobody's access
changes:

- `system:admin` keeps its name, so roles, OAuth clients, service accounts,
  consents and an external provider's grants work as before. It has reached
  only the caller's own company since tenancy (migration 0046); its description
  and `docs/scopes.md` now say so.
- `instance:provision` (2026-12-24) is new, and a sign-up service that has
  `instance:write` keeps working. To narrow it, make it a new service account
  with `instance:read` and `instance:provision`, give it the new id and secret,
  and then disable the old account. The new one can't suspend a company: if
  your sign-up service does that too, move it to a separate staff tool first.
- `instance:support` (2026-12-24) is new, and nobody holds it after the upgrade.
- `instance:read` and `instance:write` are new, and nobody holds them after the
  upgrade: not the owner role, not an account with `system:admin`, and not a
  token issued earlier. Discovery (`scopes_supported`) leaves them out, so no
  sign-in client starts asking for them. Someone with a shell on the host grants them, below.
- An owner can now change the company's fleet settings over the API
  (`/v1/settings/fleet`). They are the settings `olliefms tenant settings` sets,
  for the owner's own company only.

A multi-tenant server (a tenancy module) with an external provider now needs
`OIDC_PROVISIONING=off`, or it does not start
([why](tenancy.md#addresses-and-sign-in)). A server without such a module is not
affected.

With an external identity provider, check one thing: it must grant a scope by
role, not hand any requested `olliefms:` scope to whoever asks
([identity providers](../identity-providers.md)). A provider that does the
latter already gives everyone `system:admin`, and would give them these too.

## Giving a control plane or a script operator access

Only needed for automation (provisioning, billing suspension, monitoring). The
CLI needs no scope.

Built-in accounts:

```bash
olliefms idp service-account create --name "Control plane" \
  --scope instance:read --scope instance:write --allow-privileged
```

Give each program the least it needs, and an account of its own:

- a monitor, or billing's truck count: `instance:read`;
- a sign-up service: `instance:read` and `instance:provision`. It can add companies and
  invite the first owner of one nobody has set up. It can't suspend, close or
  delete, so whoever breaks into the page that faces strangers can't lock out
  a company that is in use. Until somebody in a company has set a password or
  a passkey, though, they could invite themselves as its owner, shut the real
  one out and read what was loaded into it beforehand. Load records after the
  owner's first sign-in, or keep the time in between short;
- what your own staff manage companies with: `instance:read` and
  `instance:write`, and `instance:support` to see how a company is set up. Keep
  it away from the public.

`instance:write` does everything `instance:provision` does, and neither includes
reading.
Get a token as for any [service account](../../README.md#service-accounts), at
the default tenant's address, and call:

| Call | Scope | What it does |
| --- | --- | --- |
| `GET /v1/instance/tenants`, `GET /v1/instance/tenants/{slug}` | `instance:read` | Slug, name, status (`active`, `closed`, `suspended`, `deleting`, `deleted`), closing, base URL, and whether it is a [demo](demo-company.md), which nobody should be charged for |
| `GET /v1/instance/tenants/{slug}/truck-activity?from=&to=` | `instance:read` | How many of the company's trucks ran in a period of up to 400 days, for charging by the truck ([below](#counting-trucks)) |
| `GET /v1/instance/usage?from=&to=` | `instance:read` | What each company used of what costs you money, between two days ([below](#who-is-expensive-to-serve)) |
| `POST /v1/instance/tenants/{slug}/support-look` `{by, reason}` | `instance:support` | How the company is set up and what isn't working, and a record of the look that the company sees ([below](#helping-a-company)) |
| `POST /v1/instance/tenants` `{slug, name, baseUrl?, features?}` | `instance:provision` or `instance:write` | As `olliefms tenant create`. `features` such as `{"ifta": false}` switches [features](feature-switches.md) off from the start. The base URL's host name must be in use by no other tenant nor the server (409 `base-url-taken`). Then invite its first owner, next |
| `POST /v1/instance/tenants/{slug}/owner-invitation` `{username, displayName?, email?, ttlSeconds?}` | `instance:provision` or `instance:write` | Makes the company's first owner and answers a one-time link for you to send them ([how](tenancy.md#setting-a-company-up-from-outside)). 409 `owner-exists` once an owner has set the account up, `demo-tenant` for a demo |
| `PUT /v1/instance/tenants/{slug}/suspension` | `instance:write` | As `olliefms tenant suspend`: requests answer 403 within ten seconds, jobs wait, nothing is deleted. Never the default tenant |
| `DELETE /v1/instance/tenants/{slug}/suspension` | `instance:write` | As `olliefms tenant resume` |
| `PUT /v1/instance/tenants/{slug}/closure` `{reason, from?, recordsKeptUntil?}` | `instance:write` | As `olliefms tenant close`: from then on its people can only sign in and export ([how](tenancy.md#closing-a-company)). Never the default tenant |
| `DELETE /v1/instance/tenants/{slug}/closure` | `instance:write` | As `olliefms tenant reopen`: open again, or a closing to come called off |
| `PUT /v1/instance/tenants/{slug}/deletion` `{reason, after?}` | `instance:write` | As `olliefms tenant deletion schedule`: from when a closed company may be deleted, and its owners are warned ([how](tenancy.md#deleting-a-company)). Deletes nothing: that is a command on the host |
| `DELETE /v1/instance/tenants/{slug}/deletion` | `instance:write` | As `olliefms tenant deletion cancel` |

Without a tenancy module the server serves only `default`, so the other
tenants on the list sit idle ([tenancy](tenancy.md)).

What the server enforces:

- An operator scope can't be given over the API at all (422 `operator-scope`),
  nor to a person. The CLI gives it only to a service account of the default
  tenant.
- It counts only at the default tenant's address. On any other, a token
  carrying it is treated as if it did not.
- An owner of the default tenant sees the operator's service account in
  `/v1/idp/clients` but can't rotate its secret, disable, enable or delete it
  (403 naming one of its scopes). Use the CLI.
- With `instance:provision` or `instance:write` it can make a new company's first owner, and holds that
  person's link until they use it. It can't make a second owner or reach an
  account that has been set up, nor the default tenant's.
- By itself it opens no company's records, other than through that first
  owner's link: `system:admin`, loads, users and the rest are
  separate scopes. Keep them off the operator's account.

### Helping a company

`support-look` answers how a company is set up: how many people, drivers, trucks
and tablets, which tablets went quiet, whether its email gets out, failed
background jobs, connected programs, webhooks and modules, which features are
on, the fleet settings it changed, and its last v2 import. Never a load, pay, a
document, a customer or anyone's name or address
([why](../design/support-view.md)). The only text the company wrote is the unit
numbers of trucks whose tablet is quiet. A connected program is given by its kind
and, if it has one, its site, because its name is free text. With an outside
identity provider the list of programs is empty.

Every call needs `by` (the name of whoever is looking; an email address is refused) and
`reason`. Both are written into the company's own history before the answer is
given, and its administrators read them at `GET /v1/settings/support-access`.
Whatever is in `reason` they will see; email addresses in it are left out. The
server can't check `by`: the tool that calls must sign its people in and pass on
the right one. Tell your customers in your privacy policy that support may look.

The rows are `admin_audit` rows (`tenant support look`). The company's has `by` and
`reason`, and is deleted with the company. The one in the default tenant, which is
never deleted, has only the company, the time and the service account.

### Counting trucks

`truck-activity` answers `{from, to, trucks}`. A truck counts once if it arrived at
or departed from a stop of a trip at a time from `from` up to, not including,
`to`. Give both with an offset (`2026-12-01T00:00:00Z`; write `+` as `%2B`).

- Every truck a company runs trips with counts, leased and owner-operators' too.
- A trip counts for the truck it has now. When a truck is swapped during a trip,
  the first one isn't counted for it, and an earlier period's answer can change.
- Cancelled trips don't count, even when the truck had driven to the shipper
  (a TONU), nor does a trip that is only planned or
  dispatched. A trip nobody closed counts only in the periods its stops have
  times in.
- It is counted when asked. A time entered or corrected later changes the answer
  for that period, so keep the number you charged for.
- It says how many, never which: the operator still sees no company's records.
- It works for a suspended company too, and changes nothing.

### Who is expensive to serve

`usage?from=2026-12-01&to=2026-12-31` answers sums for every company over those days (UTC, both
included, at most 400), and what it had stored when last measured. There is nothing to set up.

| Number | What it is |
| --- | --- |
| `requests`, `serverMs` | Requests, and the time until their answers began. The time holds waiting too, so use it as a share of the whole, not as processor time |
| `sentBytes` | Bytes handed to the connection in answer, headers, live updates and downloads included. The apps' own files count only if this server serves them |
| `mapRequests` | Requests to the routing service. None with the built-in map |
| `addressLookups` | Requests to the geocoding services |
| `emails` | Sent through your mail server. A company's own mail server doesn't count |
| `fileBytes` | Its documents |
| `databaseBytes` | Its part of the database, indexes included. The rest up to the whole `databaseBytes` is the server's own |

- **Not for charging.** Counts are written every minute and as the server stops. One that is killed loses
  its last minute.
- **Files and the database** are measured once a day by the job `usage.measure`, which reads every
  table once. `measuredOn` says which day's numbers these are: the last by the end of the period.
- **`routingAllowance`** is what openrouteservice last said is left of a key's allowance. It counts
  everyone who uses that key, so it can be less than what your companies asked for. `null` until it
  says something after the allowance began anew.
- **`deletedTenants`** adds up what companies used that are deleted since, and demos that ended. For a
  share of the whole, count it in.
- **Kept 400 days.** When a company is deleted its numbers go, and only the sums without its name stay. It holds a number for a company, a day and a kind: nothing about a person. It is not in a
  company's export.
- Counting begins with the version that brings it: days before `countedFrom` are zero.

External identity provider: register the three scopes there and grant them to the
control plane's machine client only. The server can't tell who holds a scope at
an outside provider, so there a `users:write` holder of the default tenant can
disable the operator's principal (`olliefms principal enable` undoes it), and can
enable one you disabled on the host. To revoke a control plane there, remove the
grant or the client at the provider first.

With several tenants behind one external provider, `system:admin` there is not
tied to a company by its token, only by where the user has a principal: see
[Addresses and sign-in](tenancy.md#addresses-and-sign-in).

## Taking it away, and looking at it

```bash
olliefms idp service-account list               # who has instance:* scopes
olliefms idp service-account disable <client>   # refused from its next request
olliefms idp service-account rotate-secret <client>
```

Every change writes an `admin_audit` row under the CLI's command name. One made
over the API has `os_user` `(api)`, the account's principal, and belongs to the
default tenant (a `tenant owner invite` too, never with the link or the email
address); a `tenant create`, `suspend`, `resume`, `close`, `reopen` or `delete` made with the CLI belongs to no
tenant, and the service-account commands above to the default tenant. As a superuser:

```sql
select at, command, target, os_user, actor_principal_id, actor_client_id, result, detail
from admin_audit
where command in ('tenant create', 'tenant owner invite', 'tenant suspend', 'tenant resume',
  'tenant close', 'tenant reopen', 'tenant deletion schedule', 'tenant deletion cancel',
  'tenant delete', 'tenant delete finish', 'tenant support look')
order by at desc;
```
