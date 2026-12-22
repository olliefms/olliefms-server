# Suggested trip miles: setting up and running

For whoever deploys and administers an olliefms server. The decisions are in
`docs/design/computed-miles.md`, the rules in `docs/STATE_MACHINES.md`
(section 52).

## What it does

With a routing server named in `VALHALLA_URL`, each trip shows
`suggestedMiles` beside its own `loadedMiles` and `deadheadMiles`: what a
tractor and 53-foot trailer drives by road between its stops.

- **Loaded** is every leg with freight aboard, from a load's pickup (or the
  relay it was taken on at) to its last delivery (or the relay it was handed
  over at). **Deadhead** is the rest: from where the trip before ended to the
  first stop, between loads, and after the last. `legs` gives each one.
- A stop that was skipped is left out. A leg with a hazardous load aboard is
  routed as hazmat.
- They are suggestions. Pay, settlements, reports and IFTA count only the miles
  a person entered, and entering miles is how a suggestion is accepted:
  `PATCH /v1/trips/{id}` with the numbers shown. Entered miles are never
  changed, even when the stops are; the suggestion beside them is.
- Hours of service plans, and so late warnings, use them where no miles are
  entered, in place of a straight-line guess
  ([hours-of-service.md](hours-of-service.md)).

People with `trips:read` see suggestions. Drivers and truck devices do not: a
number nobody has agreed to pay would only raise questions. The hours plan of
a driver's own trip does show the miles it was planned with.

## Setting

| Setting | Default | What it does |
| --- | --- | --- |
| `VALHALLA_URL` | unset | The base URL of a [Valhalla](https://github.com/valhalla/valhalla) server, `http` or `https`, with no credentials, query or fragment. Unset: no routing service is asked. |

It is the server operator's setting, for every company on the server. A value
that is not valid fails boot. Turning it off again shows no more
suggestions and asks for nothing; hours of service plans go on using the
distances already kept until you delete them (below).

## Running Valhalla

Valhalla is free (MIT licence) and runs on OpenStreetMap data. The project
publishes an image that downloads a map extract and builds its routing tiles
on first start:

```yaml
services:
  valhalla:
    image: ghcr.io/valhalla/valhalla-scripted:latest
    restart: unless-stopped
    environment:
      # The area your trucks drive, from https://download.geofabrik.de
      tile_urls: https://download.geofabrik.de/north-america/us-latest.osm.pbf
    volumes:
      - valhalla:/custom_files
volumes:
  valhalla:
```

Then set `VALHALLA_URL=http://valhalla:8002` on the olliefms server. The first
build takes a while and a good deal of memory and disk for a whole country; a
regional extract is much lighter, and a trip that leaves it shows `no_route`.
Give the container no published port: it has no sign-in. Rebuild the tiles now
and then (the project's docker guide says how) to take in map changes.

The OpenStreetMap community's public Valhalla server is a demonstration under a
fair-use policy, and naming it would send your trips' stops to someone else:
run your own. Miles come from OpenStreetMap data (ODbL), so credit
"© OpenStreetMap contributors" where you publish them.

## What is sent

`POST {VALHALLA_URL}/route`, one leg at a time: the coordinates of its two
ends, the truck's size (13'6" high, 8'6" wide, 71' long, 80,000 lb, five
axles) and whether it carries hazardous materials. Never a name, an address, a
customer, a load or a time.

## Several instances, and when the service is down

Trip writes queue the `miles.route` job for their company, and `miles.tick`
looks every minute for anything else to ask (a facility geocoded or moved, a
load's stop changed, every open trip when routing is first turned on). Each
instance asks one leg at a time. While the service is down the job retries with
backoff, up to 15 minutes apart or as long as the service asks, trips show `pending`, and nothing else waits
for it. One leg the service keeps failing is tried again by itself, a minute
later and then up to 15 apart, with a `miles.route` warning in the log.

Each answer is kept in `route_leg` by place, so a lane driven every day is
asked for once. It is asked for again after 180 days, and after 7 when the
answer was "no route". Completed and cancelled trips, and trips delivered more
than 30 days ago, ask for nothing.

## Upgrading

Migration 0077 adds the empty `route_leg` table and changes no trip. With
`VALHALLA_URL` unset nothing else changes.

## A trip without suggested miles

| `status`, `issues` | Meaning | What to do |
| --- | --- | --- |
| `suggestedMiles` null | No routing service, fewer than two stops, or a trip closed (or delivered over 30 days ago) before they were known | Set `VALHALLA_URL`, or add the stops |
| `pending` | Not answered yet | Wait a minute. If it stays, look at the job, below, and the server's log |
| `no_previous_trip` | Where the truck comes from is not known (loaded miles are still given, unless freight was aboard before the first stop) | Name the trip this one follows (`previousTripId`), or enter deadhead by hand |
| `no_coordinates` | A facility has none | Fix its address, or set `lat` and `lng` |
| `no_route` | No truck route joins two stops: a place more than 5 km from a road, outside the map extract, or shut to trucks | Check the facility's coordinates and the extract |

In `psql`:

```sql
-- As the server's own database role: see every company's rows (tenancy.md).
select set_config('app.tenant_scope', 'all', false);
-- Whether the service answers: the last error of the job.
select status, attempts, run_after, last_error from job where kind = 'miles.route';
-- Ask for everything again, after rebuilding the tiles from a new map.
delete from route_leg;
```
