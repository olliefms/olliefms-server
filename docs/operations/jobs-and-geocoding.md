# Background jobs and facility geocoding: deploying and running

For whoever deploys and administers an olliefms server. The design is in
`docs/STATE_MACHINES.md` (section 20, Facility geocode, and section 21, Job);
the code rules are in `AGENTS.md`.

## What runs

Each server instance runs one background job runner. It takes due jobs from the
`job` table in Postgres and runs them in five lanes, each with its own loops,
so a slow job in one lane never holds up another:

| Lane | Kinds | Jobs at once per instance |
| --- | --- | --- |
| `geocode` | `facility.geocode` | 1, which keeps the public Nominatim's one request a second |
| `routing` | `miles.route`, `miles.standin` and `miles.fill` ([computed-miles.md](computed-miles.md), [routing.md](routing.md)) | 1 |
| `delivery` | outbound delivery (push, webhooks, email). At most two at once per webhook and three per owner (or per customer, for tracking webhooks; all tracking page sign-ups count as one customer, and those of one load as one webhook), on all instances together, so one slow receiver never takes every place | `JOBS_DELIVERY_CONCURRENCY`, default 8 |
| `import` | `v2.import`: a trial run or import from OllieFMS v2 asked for through the API ([v2-migration.md](v2-migration.md)). On a thread of its own, with a memory limit. And `usage.measure`, daily: how much of the files and the database is each company's ([operator-access.md](operator-access.md#who-is-expensive-to-serve)) | 1 |
| `default` | everything else: `trip.geofence`, `trip.plan`, `positions.prune`, `documents.access-prune`, `auth.company-apps-prune`, `miles.tick`, `v2.prune` | 1 |

`facility.geocode` looks up the coordinates of a facility that has
none. A facility's time zone is then looked up from its coordinates, inside the
server, with no network call.

Nothing extra needs installing: the runner lives in the server process, and the
table comes with migration 0032.

## Settings

All are optional. Set them in `.env` (the shipped `docker-compose.yml` reads it)
or the server's environment. A value that is not valid fails boot, with a
message naming the setting.

| Setting | Default | What it does |
| --- | --- | --- |
| `JOBS` | `on` | `off` stops this instance's job runner. Jobs wait in the table for an instance that runs one. |
| `JOBS_DELIVERY_CONCURRENCY` | `8` | Delivery jobs this instance runs at once (1 to 64). Each holds a database connection only while it reads or writes, not while it waits on a receiver. With several instances the total is the sum. |
| `GEOCODING` | `on` | `off` stops geocoding. Facilities created without coordinates stay `pending` (their jobs wait) until it is `on` again. Coordinates set by hand, and time zones from them, still work. |
| `GEOCODING_CONTACT` | none | An email address sent to Nominatim with each request (its `email` parameter) and in the User-Agent. The public Nominatim's usage policy asks for one from busy clients. Recommended. |
| `NOMINATIM_URL` | `https://nominatim.openstreetmap.org` | Another Nominatim instance, such as your own. An `http` or `https` URL with no credentials, query or fragment. |
| `CENSUS_GEOCODER_URL` | `https://geocoding.geo.census.gov` | Another host serving the Census geocoder API. Normally left alone. |

No API key is needed for either geocoder.

## Network

With geocoding on, the server makes outbound HTTPS requests to
`geocoding.geo.census.gov` and `nominatim.openstreetmap.org` (or the hosts you
set). Allow both through any egress firewall. Behind an outbound proxy, set
`HTTPS_PROXY` and `NODE_USE_ENV_PROXY=1`: Node's built-in `fetch` uses the
proxy only with both (Node 24.5 or later).

What is sent: a facility's address line 1, city, state, postal code and country.
Never its name, line 2, notes, contacts or anything else. If sending addresses
to these public services is not acceptable, run your own Nominatim
(`NOMINATIM_URL`) and, for US addresses, accept that Census is still asked
first, or turn geocoding off and set coordinates by hand.

## Several instances

Every instance may run a runner: a job is claimed with a row lock, so two
instances never run the same job at once. Two limits to know:

- Nominatim: each runner keeps to one request a second, but two instances make
  two a second together, over the public instance's limit. Run jobs on one
  instance (`JOBS=off` on the others), or point `NOMINATIM_URL` at your own.
- A claim lasts five minutes. If an instance dies mid-job, another takes the job
  after that. Jobs are written to be safe to run twice.

## Upgrading to migration 0032

The migration needs no downtime beyond the usual restart. For facilities that
already exist, coordinates and a time zone they had are kept, marked as set by
hand. Each facility without coordinates gets a geocode job, so after the first
boot the runner works through them at about one a second when Census misses
and Nominatim is asked; Census matches are faster.

## Day to day

A facility's `geocode.status` in the API says where its coordinates came from:

| Status | Meaning | What to do |
| --- | --- | --- |
| `pending` | A geocode is queued or running. | Wait. If it stays pending, check `JOBS` and `GEOCODING` on some instance. |
| `geocoded` | The geocoder set the coordinates. `geocode.source` and `geocode.matchedAddress` say which and how. | Check the match looks right if it matters; a wrong one can be fixed below. |
| `manual` | Coordinates were set by hand. | Nothing. |
| `not_found` | Every geocoder answered, and none matched the address. | Correct the address, or set `lat` and `lng` by hand. |
| `failed` | The geocoders could not be reached for about three hours, so it gave up. | Fix the network or wait for the service, then geocode again. |

To geocode a facility again: `POST /v1/facilities/{id}/geocode` (needs
`facilities:write`). It forgets the current coordinates, whether geocoded or
set by hand. A `PATCH` with `lat: null, lng: null` does the same. A changed
address without new coordinates is geocoded automatically.

Time zones: a facility's `timezone` follows its coordinates
(`timezoneSource: coordinates`) unless someone set it (`manual`). Without
coordinates yet, a facility in a US state, DC or territory that lies in a
single zone takes that zone (`state`), so it can go on a load at once; a
split state, such as Texas or Florida, gets none until geocoding answers (see
docs/operations/positions-and-check-calls.md). Near a time zone border the
lookup can be wrong by a few kilometres; set it by hand there. `PATCH` with
`timezone: null` hands it back to the coordinates (or the state).

Terminals at a facility take on its time zone whenever it changes to a zone,
including when `POST /v1/facilities/{id}/geocode` drops coordinates and the
facility falls back to its state's zone; each terminal changed gets a
`terminal.updated` event. A facility left with no zone leaves its terminals'
as they were.

## Looking at jobs

There is no API for jobs yet. In `psql`:

```sql
-- What is waiting, running, or given up on, by kind.
select kind, status, count(*) from job group by kind, status;

-- Jobs given up on, with why.
select id, kind, payload, attempts, last_error, updated_at
from job where status = 'failed' order by updated_at desc;

-- Jobs retrying, and when they run next.
select id, kind, attempts, max_attempts, run_after, last_error
from job where status = 'queued' and attempts > 0 order by run_after;
```

A job that succeeds is deleted, so the table holds only work in hand and
failures. A failed geocode job is replaced when the facility is queued again.
Deleting a failed row by hand is safe; deleting a queued or running one leaves
its facility `pending` until it is geocoded again.

Some jobs repeat for as long as the server runs: `compliance.scan` (hourly),
`tracking.tick`, `accounting.tick` and, with a routing service, `miles.tick`
(every minute), and `positions.prune`, `documents.access-prune`, `auth.company-apps-prune`,
`notifications.prune`, `email.prune` and `usage.measure` (daily). Each queues its own next run and
is never given up on: after an error it is tried again with growing waits (up to
five minutes for the every-minute ones, an hour for the rest). One with `attempts`
that keeps climbing is failing every time; `last_error` says what failed, and
the log why. The every-minute jobs usually queue their next run even when a pass
fails, so for those look in the log (`job <kind> <id> failed`, or `<kind>: a
tenant's pass failed`). A database restart does not stop the server: it logs `a
database connection dropped` and goes on once the database answers.
Do not delete their queued rows: only a restart brings them back. (Releases
before this left such a job `failed` after one error, until a restart; starting
the new release queues them all again.)

Logs: the runner logs a retry (`job facility.geocode <id>: attempt n failed,
retrying in Ns`), a give-up, and any unexpected error, with job ids only, never
addresses.
