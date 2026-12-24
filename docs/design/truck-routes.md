# Truck routes: decisions

A record of what was chosen for `GET /v1/trips/{id}/route` and
`GET /v1/loads/{id}/route` (2026-12-22) and why. Setting up is in
`docs/operations/routing.md`, the rules in `docs/STATE_MACHINES.md` (section 52),
and suggested miles, which share the routing service, in
[computed-miles.md](computed-miles.md).

The owner, trying the app, saw straight lines between stops and asked for truck
routing in the open core, with OSRM as version 2 had. Version 2 in fact used
openrouteservice (`driving-hgv`, `ORS_API_KEY`), and kept only its miles.

**What others do.** Samsara routes by each vehicle's height, weight, length,
axles and hazmat, tells dispatch who is off route, and compares the recommended
route with the one driven
([Samsara](https://www.samsara.com/products/telematics/commercial-navigation)).
It is a paid navigation product on Samsara's own hardware and maps.

- **TR1. Three services, one at a time.** Valhalla, openrouteservice and OSRM
  behind one small interface (`TruckRouter`): a built-in choice of the core, not a
  module, so the published module interface is unchanged.
- **TR2. openrouteservice for most, Valhalla for the large.** (Changed the day
  after: it said Valhalla for everyone, which the owner found too heavy for the
  average self-hosted server.) Both take the truck's size and hazmat with each
  question. The hosted openrouteservice needs nothing but a free key, and the
  server keeps every answer, so a small fleet stays within it. Valhalla reads its
  map from disk, has no limits and keeps stops at home, which suits a large fleet
  or a server for many companies. OSRM is the fastest, but has no truck
  profile, fixes the truck when the map is built, can't route hazardous freight
  apart and holds the whole map in memory. It is supported because it was asked
  for by name and some fleets run it.
- **TR3. A truck profile for OSRM.** Pointing the server at a stock OSRM would
  draw car routes under low bridges. `deploy/osrm/truck.lua` puts a truck's
  size and signs on OSRM's own car profile, which it loads rather than copies.
- **TR4. Not checked is said.** A hazardous leg OSRM routed, or one drawn straight,
  says `not_checked`. Nothing passes for a hazmat route that is not one.
- **TR5. Always a line.** Where the road is not known the leg is a straight line that
  says it is, and why. A client has one thing to draw whether the server has a
  routing service, is waiting for one, or has none.
- **TR6. Driven and ahead come apart.** The server cuts the line, so every client
  agrees. The driven part is the planned road, not the truck's track, which
  positions give.
- **TR7. No guessing where the truck is.** A position counts only from after the
  last stop was left and within 5 miles of the line; over a mile off it is told
  as off route. Splitting needs `positions:read`, because it is a position. Since
  2026-12-23 a trip's own drivers and tablet see it too (driver-live-position.md).
- **TR8. For loads too**, over their planned stops, before any trip carries them and
  after. The truck is that of the trip making both ends of the current leg.
- **TR9. Drivers see their own trip's road**, but no miles (CM12). Where
  another driver's trip before theirs ended was hidden at first, and is shown
  since 2026-12-23 (DS12 in driver-stop-details.md).
- **TR10. Kept with the miles.** One question gives both, in the background, in
  the same cache by place. The page never waits on a routing service, and an
  outage leaves known routes as they were. Lines are thinned to 2,000 points.
- **TR11. Answers name their service.** Changing it asks for open work again and
  uses the old answers meanwhile. The same rule fills in lines after the upgrade.
- **TR12. No drive times**, at first: they were premium. Since 2026-12-23 the time to
  the next stop is given (TR20).

- **TR13. No public demonstration server.** An opt-in to the Valhalla server
  FOSSGIS runs was wanted for people with no key. It is left out: its fair-use
  policy is that of OSRM's, "reasonable, non-commercial use-cases", and its
  maintainers say it is not for a production service. A fleet is commercial.
- **TR14. A used up allowance is waited out once.** openrouteservice's refusal
  holds the questions of every company on the server for 15 minutes, or until it
  says the allowance is whole and an hour at most, so a raised plan is noticed. Nothing counts requests
  here: only the service knows the plan.

- **TR15. A map of its own, on by default.** The owner asked what a server with no key
  could have that beats a straight line. The Census Bureau's main roads, public
  domain, make a routable map of under 5 MB: 125,000 miles of freeway and carriageway,
  the US and state highways and the ramps. It is used when no service is named. It can
  be on without asking because, unlike a service, it is sent nothing.
- **TR16. It says what it is.** `provider` is `highways`, hazardous legs say
  `not_checked`, and the docs say it is not a truck route. It knows no low bridge or
  weight limit; most parkways that shut trucks out around New York are left out of it,
  as routes there would be plainly wrong. Every leg names who gave its road, since a
  route can hold lines of the service before.
- **TR17. Built once, shipped with the server.** `scripts/build-highways.ts` reads 10 GB
  of state files and writes the map, joining roads the data broke (I-94 in North
  Dakota and US 2 in Michigan lack several stretches). Natural Earth's roads were tried first and were
  too coarse: Denver to Salt Lake City came out 80% long, or short once snapped.
- **TR18. It stands in for a named service only where there is nothing else.** At first it
  never did, as one route by two makers changes its miles from one hour to the next. But
  then a driver has a straight line and no arrival time for as long as a day's
  allowance is used up. Miles that change matter where they are paid by, and there a stand-in
  fills nothing in, whatever the company set, nor asks a person to. So while the service can't answer, a leg nobody has answered for has the map's
  road, marked `highways`; the service is asked for it first once it is back.
  The map never replaces a service's answer, even an old one or one of a service since
  taken away: they are better than its own. *Better than* a planner whose
  route is missing when its maps provider is down.
- **TR19. In the US only.** A stop abroad has no route, rather than one along the wrong
  side of the border.

- **TR20. The time to the next stop.** The owner asked for an ETA from where the truck
  is on the driving screen. `minutesToNextStop` is beside `milesToNextStop`, for the
  same callers. It is driving alone, without breaks or traffic, and says so: the
  client adds the rests the hours plan gives. Live traffic, predictive alerts and
  live hours stay premium.
- **TR21. By the miles left, not a share of the whole.** The last miles are slow, so
  a tenth of a road is not a tenth of its time. The service's own steps are kept as
  the seconds left at some 30 distances from the stop.
- **TR22. Truck speeds as here.** openrouteservice has trucks do 80 km/h (50 mph) at
  most, as in Europe, which would add an hour and a half to 450 miles. Its times on roads
  faster than 60 km/h are raised so that its 80 is 97 km/h (60 mph), and its 60 on five miles or
  more of one main road is taken as 80. Valhalla's are held to 97 km/h here, and not by giving it a top
  speed, which would also send trucks round the interstates. OSRM's are its profile's. The built-in map knows no
  speeds, and goes by the kind of road: 58 mph on a freeway, 48 and 40 on
  highways, 20 on streets. None of this has been compared with a fleet's real drives.

- **TR23. A trip with none before it starts where its truck does.** Its first leg had no
  start, so on a truck's first trip the driver was shown no road and no time. It
  starts where the truck was first seen after dispatch. Not from where the truck is now: that
  would ask the routing service again with every position. The first position to
  arrive counts, so older ones sent late don't move the start, and none from after the first
  stop was reached. Another truck or driver starts it again. Drivers
  often set off from home, so what is sent to the service and kept is rounded to
  about a kilometer, off by half a mile at most on hundreds of miles. That also has one yard asked about once. The kept road is deleted when positions
  that old are. A trip before whose last stop has no coordinates still says
  `no_coordinates`: that is the office's to fix. It
  gives no deadhead miles, which are paid by, and is shown only to who may see the truck.

*Where we do better*: the ETA a client makes of it counts the driver's own breaks
and rests, which a navigator's does not. And the route says what it does not know. Each leg says whether
its line is a road, why not, and whether hazardous freight was taken into account,
and it works with a service the fleet runs itself or with none at all, out of the box, on any
telematics, at no charge.

**Later, if wanted:** the truck's or trailer's own size; a route from where an
off-route truck is now; alerts for one off route; a route of the operator's own
choosing (by way of a point). A paid routing service or a module contract for one
is the owner's decision.
