# Calculated trip and load miles: setting up and running

For whoever deploys and administers an olliefms server. The decisions are in
`docs/design/computed-miles.md`, the rules in `docs/STATE_MACHINES.md`
(section 52).

## What it does

With a routing service named ([routing.md](routing.md)), a trip's `loadedMiles`
and `deadheadMiles` are filled in by themselves: what a tractor and 53-foot
trailer drives by road between its stops. So are a load's `miles` (below).
`loadedMilesSource`, `deadheadMilesSource` and `milesSource` say `calculated` or
`entered`, and `suggestedMiles` shows the route's numbers leg by leg whoever's
number is in use.

**Pay by the mile counts calculated miles** as it does entered ones, so check your
rates for deadhead before you upgrade, or set `MILES_FILL=suggest` (below).

- **Loaded** is every leg with freight aboard, from a load's pickup (or the
  relay it was taken on at) to its last delivery (or the relay it was handed
  over at). **Deadhead** is the rest: from where the trip before ended to the
  first stop, between loads, and after the last. `legs` gives each one.
- A stop that was skipped is left out. A leg with a hazardous load aboard is
  routed as hazmat.
- **A person's number always wins.** `PATCH /v1/trips/{id}` with miles makes them
  `entered`, and they are never changed, even when the stops are. Send `null` to
  go back to the calculated number. Each of the two numbers is on its own.
- **They follow the trip** while it is open: a stop added, moved or skipped, a
  facility moved, another trip before it. While a leg isn't known the number is
  empty, usually for under a minute.
- **They stop at completion.** A completed trip's miles change only by a pay
  correction ([trips.md](trips.md)), so what a settlement paid stays put. Only a
  number still missing at completion is filled in later, once, when the route is known. A
  cancelled trip drops its calculated miles, since nobody drove them: if it was
  dispatched, enter the deadhead that was driven (0 for none) with a pay correction.
  The driver's statement can't be approved until then. A trip delivered over 30 days ago
  and never completed no longer changes either.
- Each change is a `trip.updated` or `load.updated` event by the system, with
  `source` `route`, in `GET /v1/events` and its stream. It raises no notification or webhook.
- IFTA counts miles by where the truck was, never these.
- Hours of service plans, and so late warnings, use the route's miles where none
  are entered, in place of a straight-line guess
  ([hours-of-service.md](hours-of-service.md)).

Drivers and truck devices see their trip's miles and whose they are.
`suggestedMiles` itself needs `trips:read`.

### When a person should look

`suggestedMiles.review` says so, and is null otherwise. On a completed trip it is
only about a number still missing, and on one cancelled after dispatch in the last 30
days only about its deadhead.

| `review` | Meaning | What to do |
| --- | --- | --- |
| `incomplete` | A number is missing and the route can't give it | See `issues`, below |
| `differs` | Entered miles are over 5 miles and 10% away from the route's, or 20% where the built-in map gave a leg | Check for a typing error or stops changed since. Send `null` for the calculated number, or leave it |
| `empty` | The route gives a number that is not filled in: it is the built-in map's on a server that names no service, `MILES_FILL=suggest`, or a trip delivered before the upgrade | Enter it. To have it filled in, name a routing service |

### On loads

A load's calculated miles are the road from its first pickup to its last delivery,
through its planned stops in order, as soon as they are entered: no trip is
needed, so it is there while the load is being priced or covered. `legs` gives
the drive to each stop. Entered miles, such as the ones a customer pays by, are
never changed, and `PATCH /v1/loads/{id}` with `miles` `null` goes back to the
calculated ones. They follow the planned stops until the load is invoiced or
cancelled. No charge is worked out from them.

It needs no previous trip and has no deadhead: those are the trip's. A trip
that carries just this load has the same loaded miles; one that stops
elsewhere on the way, or splits the load with another at a relay, has its own.

People with `loads:read` or `loads:write` see it. Drivers and truck devices, who see a load's
number and instructions only, do not.

## Settings

| Variable | Default | |
| --- | --- | --- |
| `MILES_FILL` | `auto` | `auto`: miles nobody entered are filled in, from a routing service only. `all`: from the built-in map too, where no service is named; with one named it is the same as `auto`. `suggest`: they stay empty and `suggestedMiles` only shows the route's, for a company that pays by another mileage. Each tenant may set its own ([tenancy.md](tenancy.md)). Changed to less, numbers filled in before stay until their stops change, and then go empty |

**The built-in map only suggests**, unless you set `MILES_FILL=all`. It is on without
anyone choosing it, knows only main roads and no truck restrictions, and though
most long trips come within 1% of the usual miles, one in testing was 11% over:
too much to pay by unseen. A free openrouteservice key gives miles that fill in.

The route's miles are on by default, from the built-in map of US main roads, or come
from the routing service you name: `ORS_API_KEY`, `VALHALLA_URL` or `OSRM_URL`.
Which to choose, how to run it and what is
sent to it are in [routing.md](routing.md). `HIGHWAY_MAP=off` with no service named
asks for nothing and fills nothing in. Numbers filled in before stay until the trip or
load is changed so that they no longer fit; hours of service plans
go on using the distances already kept until you delete them (below).

With OSRM or the built-in map the miles of hazardous freight are those of any other:
they can't route hazmat apart.

The services' miles come from OpenStreetMap data (ODbL), so credit
"© OpenStreetMap contributors" where you publish them, and openrouteservice too
when it gave them ([its terms](routing.md#openrouteservices-limits-and-terms)).

## Several instances, and when the service is down

Trip and load writes queue the `miles.route` job for their company, and `miles.tick`
looks every minute for anything else to ask (a facility geocoded or moved, a
trip's load changed, every open trip and load when routing is first turned on). Each
instance asks one leg at a time. While the service is down the job retries with
backoff, up to 15 minutes apart or as long as the service asks, trips show `pending`, and nothing else waits
for it. New legs meanwhile have the built-in map's road, from the `miles.standin` job ([routing.md](routing.md)): `suggestedMiles` has its
number, still `pending`, but it is not filled in and there is nothing to enter. The service's is filled in once it answers. One leg the service keeps failing is tried again by itself, a minute
later and then up to 15 apart, with a `miles.route` warning in the log.

Each answer is kept in `route_leg` by place, so a lane driven every day is
asked for once, whether trips or loads drive it. It is asked for again after 180 days, and after 7 when the
answer was "no route", and when another service gave the answer. Completed and cancelled trips, and trips delivered more
than 30 days ago, ask for nothing; nor do cancelled and invoiced loads,
loads delivered more than 30 days ago, and loads never delivered whose last
appointment and last change are both that old. Trips' legs are asked for before
loads', so a backlog of loads holds up no trip.

## Upgrading

Migration 0089 (2026-12-23) adds whose number each of the miles is. **After it, miles are
filled in by default.** With a routing service named (not the built-in map), within minutes of the upgrade:

- open trips not yet delivered get the miles they lack, which changes the pay
  shown for drivers paid by the mile;
- open loads get theirs;
- entered miles, completed and cancelled trips, invoiced loads, and trips already
  delivered are left as they are. A delivered one says `empty` for you to enter.

To stay with suggestions, set `MILES_FILL=suggest` before upgrading.

**Stop every server running the older version before migrating.** An older one doesn't
say whose number it writes: miles a person enters through it over a calculated number
would be taken for calculated, and replaced.

Migration 0077 adds the empty `route_leg` table and changes no trip. With
routing off nothing else changes; the built-in map came later and is on by default
([routing.md](routing.md#upgrading)).

Suggested miles on loads came after it, with no migration and no setting of
their own: with a routing service, every open load's legs are asked for in the
background after the upgrade, those no trip has driven yet among them.

## A trip without calculated miles

| `status`, `issues` | Meaning | What to do |
| --- | --- | --- |
| `suggestedMiles` null | Routing off, fewer than two stops, or a trip closed (or delivered over 30 days ago) before they were known | Turn `HIGHWAY_MAP` on or set up a routing service, or add the stops |
| `pending` | Not answered yet | Wait a minute. If it stays, look at the job, below, and the server's log |
| `no_previous_trip` | Where the truck comes from is not known (loaded miles are still given, unless freight was aboard before the first stop) | Name the trip this one follows (`previousTripId`), or enter deadhead by hand (0 for none) |
| `no_coordinates` | A facility has none | Fix its address, or set `lat` and `lng` |
| `no_route` | No truck route joins two stops: a place more than 5 km from a road, outside the map extract, or shut to trucks | Check the facility's coordinates and the extract |

On a load, `no_coordinates`, `no_route` and `pending` mean the same, and:

| `status`, `issues` | Meaning | What to do |
| --- | --- | --- |
| `suggestedMiles` null | Routing off, fewer than two stops, or a load cancelled, invoiced, long delivered or long untouched before they were known | Turn `HIGHWAY_MAP` on or set up a routing service, or add the stops; any change to an old load asks again |
| `no_delivery` | The last stop is a pickup, so where its freight goes is not known | Add the delivery |

In `psql`:

```sql
-- As the server's own database role: see every company's rows (tenancy.md).
select set_config('app.tenant_scope', 'all', false);
-- Whether the service answers: the last error of the job.
select status, attempts, run_after, last_error from job where kind in ('miles.route', 'miles.standin');
-- Ask for everything again, after rebuilding the tiles from a new map.
-- The old answers are used until the new ones come.
update route_leg set answered_at = '-infinity';
```
