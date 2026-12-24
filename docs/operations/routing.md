# Truck routes: choosing and running a routing service

For whoever deploys and administers an olliefms server. The decisions are in
`docs/design/truck-routes.md`, the rules in `docs/STATE_MACHINES.md`
(section 52).

Routing works out how a truck drives between two places. Out of the box the server
does it itself, in the United States, from a map of the main roads that comes with
it: nothing to set up, no key, and nothing sent anywhere. A routing service, hosted or
your own, does it better. Either way the server has

- the **route to draw** for each trip and load, `GET /v1/trips/{id}/route` and
  `GET /v1/loads/{id}/route`: a line along the road for every leg, what is
  driven apart from what is ahead;
- **calculated miles**, filled in where nobody entered any
  ([computed-miles.md](computed-miles.md)), which hours of service plans use too.

With `HIGHWAY_MAP=off` and no service, both still answer: the route is straight lines
(`status` `off`), and no miles are calculated.

A route is for the office to see and plan by. It is no substitute for a truck
navigator, a permit's route or the signs on the road.

## Choosing one

| | Built-in map | A routing service |
| --- | --- | --- |
| Set up | Nothing | A free key, or a server of your own |
| Where | The 50 states and DC | Wherever its map reaches |
| Roads | Interstates, US and state highways, ramps | Every road |
| Low bridges, weight limits, hazmat | **Not known**: hazardous legs say `not_checked` | Known where the map has them (but see OSRM) |
| Miles | Close on long runs, rougher across town | As good as the map |
| Coordinates of stops, and of where a truck set off | Never leave the server | Go to the service |

The three services are free software on OpenStreetMap data. Set up one: two URLs
fail boot.

| | openrouteservice | Valhalla | OSRM |
| --- | --- | --- | --- |
| Setting | `ORS_API_KEY`, or `ORS_URL` for your own | `VALHALLA_URL` | `OSRM_URL` |
| Truck's height, weight, length, axles | Asked for with every route | Asked for with every route | Fixed when the map is built, with our profile; its own profiles are for cars, bicycles and walking |
| Hazardous freight | Yes | Yes | **No**: such legs say `hazmat` `not_checked` |
| Who runs it | HeiGIT's hosted one with a key, or you | You | You |
| Memory | None for the hosted one. Your own holds the map in memory | Tiles are read from disk as needed, so running it takes little. Building takes much more | Holds the whole map in memory: about 24 GB for North America, and 64 GB to build it ([one report](https://gist.github.com/akiatoji/42c04598535e823637ba18a54747fca5)) |
| Good for | **Most self-hosted servers**: a free key and nothing to run. A key from olliefms v2 works as it is | A large fleet, a server for many companies, or one whose stops must not leave it | A fleet that already runs OSRM |

**Start with the built-in map, and add an openrouteservice key** when you want routes
that mind a truck's size, or run in Canada or Mexico. It knows trucks, costs nothing within its
limits (below) and gives you nothing to run. Move to your own Valhalla when you
outgrow those limits, or when the places you serve must stay on your machines; it
is the lightest of the three to run yourself. Changing later is one setting.

Every service is asked about one truck: 13'6" high, 8'6" wide, 71' long,
80,000 lb on five axles.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `HIGHWAY_MAP` | `on` | `on` or `off`. The built-in map, used when no service below is named, and for new legs while the named one can't answer |
| `VALHALLA_URL` | unset | The base URL of a Valhalla server |
| `OSRM_URL` | unset | The base URL of an OSRM server (`osrm-routed`) |
| `ORS_API_KEY` | unset | A key for openrouteservice. By itself, the hosted one is asked. Ignored beside `VALHALLA_URL` or `OSRM_URL` |
| `ORS_URL` | `https://api.heigit.org/openrouteservice` | The base URL of your own openrouteservice, up to but not including `/v2`. No key is needed unless yours asks for one |

URLs are `http` or `https`, with no credentials, query or fragment. A value that
is not valid fails boot. They are the server operator's settings, for every
company on the server.

## The built-in map

It has the freeways, US and state highways and their ramps of the 50 states and DC,
from the Census Bureau's roads as the USGS publishes them (public domain). It takes
the shortest way, keeping to freeways where they are not much longer.

- **Miles.** Over 32 long lanes, such as Dallas to Memphis, it was within 1% of the
  usual figure on 28, and 11% over on the worst (Albuquerque to Phoenix, where it
  stays on the interstates). Expect less across town, where it guesses at the streets,
  and far from interstates, where the government's data has holes: those found in US
  highways are bridged, but one in a state road can send a route the long way round.
- **What it doesn't know**: low bridges, weight limits, hazmat routes, one-way roads,
  closures, seasons, ferries, and streets. The last stretch from the main road to a
  stop is a straight line, which for a stop on an island can be over water. Most
  parkways shut to trucks around New York and in Connecticut are left out; other roads
  that ban trucks are not. **Don't hand it to a driver as a truck route.** Clients can
  tell by `provider` `highways` on a leg.
- **Where it can't.** A stop outside the 50 states and DC, or more than 10 miles from
  every main road, gets a straight line with `issue` `no_route`.
- **What it costs.** Under 5 MB on disk, and about 40 MB of memory from the first route
  asked for. A route takes about a tenth of a second, in the background.
- **When you name a service**, it takes over and answers again for open trips and loads.
  While the service is down or its allowance is used up, the built-in map stands in for
  legs the service never answered, within a minute or two. Each says so with `provider` `highways`, and
  hazardous ones `not_checked`. Once the service is back it is asked for those first, and
  its road takes over. Miles nobody entered are never filled in from a stand-in,
  whatever `MILES_FILL` says. `HIGHWAY_MAP=off` keeps new such legs straight instead; roads already stood in show until the service answers.
- **When you take a service away**, its answers are kept and used until they are 180 days
  old, and the built-in map answers only for new legs.

Its road data is from 2026 and is renewed with new versions of the server. To build it
yourself see `scripts/build-highways.ts`.

## What is sent, and to whom

With the built-in map, nothing. To a routing service, one leg at a
time: the coordinates of its two ends, the truck's size, and (but
to OSRM) whether it carries hazardous materials. Never a name, an address, a
customer, a load, a truck, a driver or a time.

The ends are stops, with one exception. A trip that names no trip before it starts where its
truck was first seen after dispatch, or after a change of truck or driver. That can be
near a driver's home, so it is rounded to two decimals of a degree, about a kilometer, before it is sent
or kept. It is sent when the trip is under way, again only if the road is asked for again (after 180
days, or from another service), and no other position of the truck ever is. The kept road is
deleted with positions as old, by `POSITION_RETENTION_DAYS`. To send none, name the
trip before (`previousTripId`), use the built-in map, or run the service yourself.

Valhalla, OSRM and your own openrouteservice keep that on your machines. **With
`ORS_API_KEY` alone, the coordinates of your stops, and those rounded starts, go to HeiGIT in Germany.**

### openrouteservice's limits and terms

As found on 2026-12-22. Check them for your own plan at
<https://account.heigit.org/info/plans> and
<https://account.heigit.org/info/tos>, which we could not read in full.

- **Requests.** 2,000 routes in 24 hours and 40 in any 60 seconds by default, by
  [an earlier edition of its FAQ](https://giscience.github.io/openrouteservice/v9.10.0/frequently-asked-questions).
  Your account page shows yours.
- **Commercial use** is allowed on the free Standard plan, as
  [HeiGIT answered on its forum](https://ask.openrouteservice.org/t/free-plan-in-an-app-with-a-paid-tier-license-cc-by-sa-4-0-personal-data-and-attribution-questions/8079)
  in October 2026.
- **Results** are licensed CC BY-SA 4.0, by the same answer, which
  leaves what that asks of you to you. Keep the credit in `attribution` wherever
  you show a route, and look at the licence before you publish routes or give them
  to others.
- **Keeping routes.** The server keeps answers until you delete them (`delete from
  route_leg where provider = 'openrouteservice'`, "In `psql`" below), and asks
  again after 180 days for work still open. Asked
  whether route lines may be stored for good, HeiGIT
  [pointed to its contact page](https://ask.openrouteservice.org/t/persistent-storage-and-commercial-reuse-of-directions-api-route-geometry/8057).
  If that matters to you, ask them.

One request is one leg: the drive between two stops. A lane is asked for once
and kept, so day to day a fleet needs only the lanes it has not driven lately. The
first day after turning it on asks for every open trip and load, each company's
trips before its loads.

The server waits 1.6 seconds between requests. When the allowance is used up it
asks nothing more, for any company, and looks again every 15 minutes to an hour.
Meanwhile known routes stay, new ones come from the built-in map (`provider`
`highways`; straight lines with `issue` `waiting` where it has no road or is off), and trips and loads work as ever.
When a quarter of the allowance is left, the server logs a warning, once unless it restarts,
`openrouteservice's allowance is running out`, with what is left and until when: a line to set an alert on.
Each instance waits
by itself, so with several, let only one run jobs (`JOBS=off` on the rest).

### Not the public demonstration servers

Don't point `VALHALLA_URL` or `OSRM_URL` at the public servers FOSSGIS runs
(`valhalla1.openstreetmap.de`, `router.project-osrm.org`,
`routing.openstreetmap.de`). OSRM's is for
["reasonable, non-commercial use-cases"](https://github.com/Project-OSRM/osrm-backend/wiki/Demo-server),
Valhalla's [follows the same policy](https://github.com/valhalla/valhalla#demo-server),
and its maintainers say it
["won't be usable for any production service"](https://github.com/valhalla/valhalla/discussions/3373).
OSRM's has no truck routes either.

## Using openrouteservice

Make an account and a key at <https://account.heigit.org>, then set
`ORS_API_KEY` and restart. A key from olliefms v2 (the same setting) works as it is.
Nothing else is needed: the log names the service at startup, and a small fleet's
open trips have their roads within minutes. Its limits and terms are above.

If routes stay straight, or keep saying `provider` `highways`, look at the job's `last_error` ("In `psql`" below).
`HTTP 403` is a key it does not take, or the day's allowance used up; the account
page shows what is left. After changing the key, restart, and ask at once with the
`update job` line there instead of waiting up to an hour. An `ORS_URL` left at the
old `api.openrouteservice.org` has a smaller allowance than the account page
shows: take it out.

To run your own, follow
[its guide](https://giscience.github.io/openrouteservice/run-instance/), enable
the `driving-hgv` profile, and set `ORS_URL` (`http://ors:8082/ors` with its
image). Raise its `maximum_distance` and `maximum_distance_dynamic_weights` too: they
start at 100 km, and a longer leg would say `no_route`. It holds its map in memory: allow far more than for Valhalla.

Its routes are to be credited to it as well as to OpenStreetMap; `attribution` on
a route has the words.

## Running Valhalla

The project's image downloads a map extract and builds its routing tiles on
first start, for Intel and ARM:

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

Then set `VALHALLA_URL=http://valhalla:8002`. Give the container no published
port: it has no sign-in.

The whole US is an 11 GB download, and building it takes hours, tens of
gigabytes of disk and a machine with plenty of memory. If the build is killed,
it ran out: give it more memory, or fewer threads (`server_threads`). A regional
extract is much lighter (next), and a leg that leaves it says `no_route`. The tiles can be built on a large machine and the volume
copied to a small one.

Rebuild now and then to take in map changes: replace the extract and set
`force_rebuild=True` for one start. Answers already kept are used for up to 180
days; to have them all again at once, see "In psql" below.

### A few states

A fleet that stays in a few states needs only their map, which a small machine can
build.

1. Look for a ready-made region at <https://download.geofabrik.de/north-america/us.html>:
   `us-midwest`, `us-northeast`, `us-pacific`, `us-south` or `us-west`. If one
   covers you, set `tile_urls` to it (such as
   `https://download.geofabrik.de/north-america/us-south-latest.osm.pbf`) and skip
   the rest.
2. Otherwise download each state, and every state trucks cross between them, and
   merge them into one file. Valhalla's project
   [advises against](https://github.com/valhalla/valhalla/issues/3925) giving it
   several. [osmium](https://osmcode.org/osmium-tool/) merges them (`apt install
   osmium-tool`, or `brew install osmium-tool`):

   ```bash
   mkdir -p valhalla && cd valhalla
   for state in texas oklahoma arkansas louisiana; do
     curl -fLO "https://download.geofabrik.de/north-america/us/$state-latest.osm.pbf"
   done
   osmium merge --overwrite ./*-latest.osm.pbf -o states.osm.pbf && rm ./*-latest.osm.pbf
   ```

3. Start Valhalla on that folder, with no `tile_urls`. It builds from the one
   `.osm.pbf` it finds there:

   ```yaml
       volumes:
         - ./valhalla:/custom_files
   ```

To add a state later, download all the states again, so that they are of one date,
merge them the same way, and restart once with `force_rebuild=True`. Legs that had no
route are asked for again after 7 days, or at once after `delete from route_leg
where miles is null` ("In `psql`" below).

### On a Mac, with Apple's `container`

Docker is not needed. A container gets 1 GB of memory unless told otherwise,
which is too little to build anything but a small state:

```bash
mkdir -p ~/valhalla
container run -d --name valhalla --memory 16G --cpus 6 \
  -v ~/valhalla:/custom_files \
  -e tile_urls=https://download.geofabrik.de/north-america/us/texas-latest.osm.pbf \
  -p 127.0.0.1:8002:8002 \
  ghcr.io/valhalla/valhalla-scripted:latest
container logs -f valhalla
```

Pick the state or region your trial trips are in. For a few states, put the merged
file from "A few states" in `~/valhalla` and leave out the `tile_urls` line. When the log says the service
is up, set the server's setting:

- the server runs on the Mac itself: `VALHALLA_URL=http://127.0.0.1:8002`;
- the server runs in a container too: use the address `container list` shows for
  `valhalla`, such as `VALHALLA_URL=http://192.168.64.5:8002`. Inside a container
  `127.0.0.1` is that container. The address can change when it is started
  again.

Once built, stop it and run it again with `--memory 4G`: the tiles are kept in
`~/valhalla`.

## Running OSRM

OSRM ships no truck profile, and with its car profile it sends a truck under low
bridges. `deploy/osrm/truck.lua` in this repository is one: OSRM's own car
profile with a truck's size, weight and access signs. Copy it beside `car.lua`
and build the map with it:

```bash
mkdir -p osrm && cd osrm
curl -LO https://download.geofabrik.de/north-america/us-south-latest.osm.pbf
cp ../deploy/osrm/truck.lua .
osrm() {
  docker run --rm -v "$PWD:/data" ghcr.io/project-osrm/osrm-backend:latest "$@"
}
osrm sh -c 'cp /data/truck.lua /opt/truck.lua &&
  osrm-extract -p /opt/truck.lua /data/us-south-latest.osm.pbf'
osrm osrm-partition /data/us-south-latest.osrm
osrm osrm-customize /data/us-south-latest.osrm
docker run -d --name osrm --restart unless-stopped -v "$PWD:/data" \
  ghcr.io/project-osrm/osrm-backend:latest \
  osrm-routed --algorithm mld /data/us-south-latest.osrm
```

Then set `OSRM_URL=http://osrm:5000`, on a network the server shares. On a Mac the
same commands work with `container` in place of `docker` (without `--restart`),
and `--memory` on each.

The server can't tell which profile a map was built with, so nothing warns you of
a car's. The truck's size is changed in `truck.lua`, by building again. Freight
that is hazardous is routed as any other: its legs say `hazmat` `not_checked`, and
its suggested miles may be short of what the driver must drive.

## The route

Each leg has `kind`: `road`, or `straight` where the road is not known, with
`issue` saying why. `driven` and `ahead` are GeoJSON lines.

- A leg is **done** once its stop, or a later one, has an arrival; **current** from
  the departure before it (for a trip's first leg, from dispatch). A load's leg is
  current only while one trip makes both of its stops.
- The current leg is split where the truck last was, for a caller with
  `positions:read`, and on a trip dispatched or in transit for its own drivers
  (`positions:read:self`) and its truck's device. A position from before the leg began does not count, nor one
  more than 5 miles off the line. `truck.onRoute` is false over 1 mile from it.
- `truck.minutesToNextStop` is what the miles left take to drive, from the time of that
  position: no breaks, rests, stops or traffic. It is null when the service gave no time.
  See "Drive times" below.
- `driven` is the planned road behind the truck, not where it went: that is
  `GET /v1/positions`.
- A trip's stops are the trip's, and a load's its planned ones, whatever trips
  carry it.
- Lines are thinned for a map: within about 10 metres of the road on a short leg,
  more on a long one, 2,000 points at most.

A trip's route goes to whoever reads its stops (`stops:read`, or
`stops:read:self` for a driver's own trip), a load's needs `loads:read`. A driver
is not shown the legs' miles, only what is left to the next stop. The first leg starts where the trip before ended, even
when another driver drove that one. When no trip before is named, as on a truck's first, it starts
where the truck was first seen after dispatch, or after a change of truck or driver, while
the trip is dispatched or in transit. So there is a road and a time to the first
stop a minute or two after that. Only callers shown the truck see that start, and deadhead is
not filled in from it: it is paid, so a person enters it or names the trip before.

## Drive times

Each service's time is its own guess for a truck on open roads, with no traffic.

| | Where the time comes from |
| --- | --- |
| Valhalla | Its speeds for each road, held to 60 mph |
| openrouteservice | Its speeds, which stop at 80 km/h (50 mph) for trucks, raised to 60 mph on the fastest roads. It times every other main road at 37 mph, raised to 50 where a road runs five miles or more without a turn; shorter stretches stay slow |
| OSRM | The profile its map was built with |
| Built-in map | The kind of road: 58 mph on freeways, 48 and 40 on highways, 20 on streets. Rougher near and in towns |

Clients use it to work out an arrival time, adding the driver's breaks and rests.
The server does not write it to a stop's ETA, and hours of service plans go on using
`HOS_AVERAGE_SPEED_MPH`, which includes fuel stops and traffic.

## Changing service, several instances, outages

Change the settings and restart. Answers of the service before are used until the
new one has answered, in the background, for every open trip and load. Give every
instance the same service: two would ask again for each other's answers.

How legs are queued, retried and kept is in
[computed-miles.md](computed-miles.md).

## Upgrading

**The built-in map is on by default.** After the upgrade a server with no routing
service, which drew straight lines, works out the roads of every open trip and load
in the background, once, and shows `suggestedMiles`, which hours of service plans use
where no miles are entered. No entered miles change. Set `HIGHWAY_MAP=off` first to
stay as you were. A server that names a service sees no change, but for the built-in map standing in while
that service can't answer (`HIGHWAY_MAP=off` stops it), and that `MILES_FILL=all` then fills in
only the service's miles.

Migration 0082 adds two empty columns to `route_leg`, which are filled as legs are
asked for again. With `VALHALLA_URL` set, that is every open trip's and load's
legs, once, in the background after the upgrade: until then their routes are
straight lines with `status` `pending`, and suggested miles stay as they were.
Trips and loads already closed keep straight lines. With no routing service
nothing changes but for the built-in map, above.

**If `ORS_API_KEY` is still in the environment from olliefms v2**, it now has a
meaning: with no other routing service named, the server starts asking the hosted
openrouteservice. Take it out if you don't want that. At startup the log names the
service and host that coordinates are sent to.

**Migration 0096** adds an empty column, `pace`, to `route_leg`. The service that answers
now is asked once more, in the background, for the legs of every open trip and load, to
get their times: with a hosted openrouteservice key that counts against the day's
allowance. New trips and loads go first. Until a leg is answered its road and miles stay as they were and
`minutesToNextStop` is null. Calculated miles can move slightly, as they do whenever a
road is asked for again.

## A route without its road

| `issue` | Meaning | What to do |
| --- | --- | --- |
| `waiting` | Not answered yet; while the service can't answer, a leg the built-in map has no road for either | Wait a minute. If it stays, look at the job, below, and the server's log |
| `no_previous_trip` | Where the truck comes from is not known: the trip names none before it, and its truck sent no position between dispatch and its first stop, or the trip is delivered | Name the trip this one follows (`previousTripId`), or see that the truck's tablet or its driver's app sends positions |
| `no_coordinates` | A facility has none | Fix its address, or set `lat` and `lng` |
| `no_route` | No truck route joins the two: a place more than 5 km from a road (10 miles from a main road on the built-in map), outside the map, or shut to trucks | Check the coordinates and the map's area |
| `not_known` | The trip or load was closed before the road was known | Nothing |

In `psql`:

```sql
-- As the server's own database role: see every company's rows (tenancy.md).
select set_config('app.tenant_scope', 'all', false);
-- Whether the service answers: the last error of the job.
select status, attempts, run_after, last_error from job where kind in ('miles.route', 'miles.standin');
-- Ask now instead of when the wait is over.
update job set run_after = now() where kind = 'miles.route' and status = 'queued';
-- Who answered what is kept.
select provider, count(*), count(line) as with_line from route_leg group by 1;
-- Ask for everything again, after building a new map.
delete from route_leg;
```
