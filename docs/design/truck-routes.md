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
- **TR2. Valhalla stays the one to use.** It takes the truck's size and hazmat
  with each question and reads its map from disk. openrouteservice knows
  trucks as well, and its hosted service needs nothing but a key, which suits a
  trial, but your own holds the map in memory. OSRM is the fastest, but has no truck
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
  as off route. Splitting needs `positions:read`, because it is a position.
- **TR8. For loads too**, over their planned stops, before any trip carries them and
  after. The truck is that of the trip making both ends of the current leg.
- **TR9. Drivers see their own trip's road**, but no miles (CM12), nor where
  another driver's trip before theirs ended.
- **TR10. Kept with the miles.** One question gives both, in the background, in
  the same cache by place. The page never waits on a routing service, and an
  outage leaves known routes as they were. Lines are thinned to 2,000 points.
- **TR11. Answers name their service.** Changing it asks for open work again and
  uses the old answers meanwhile. The same rule fills in lines after the upgrade.
- **TR12. No drive times.** They stay premium (ADR 0002). Miles to the next stop
  are given, a time is not.

*Where we do better*: the route says what it does not know. Each leg says whether
its line is a road, why not, and whether hazardous freight was taken into account,
and it works with a service the fleet runs itself or none at all, on any
telematics, at no charge.

**Later, if wanted:** the truck's or trailer's own size; a route from where an
off-route truck is now; alerts for one off route; a route of the operator's own
choosing (by way of a point). A paid routing service or a module contract for one
is the owner's decision.
