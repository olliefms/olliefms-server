# Computed miles: decisions

A record of what was chosen for `suggestedMiles` on trips (2026-12-22) and why.
The rules themselves are in `docs/STATE_MACHINES.md` (section 52).

Dispatchers typed every trip's miles from another program, or left them out,
and then late warnings had only a straight line to go by.

**What others do.** Alvys fills in miles from PC*MILER by default (HERE, Google
Maps or MileMaker instead) and works them out again when stops change. A
dispatcher can switch a trip to manual, after which nothing shows that the
stops have moved on from the number; empty miles go blank when a lookup fails;
and its dispatch miles, automatic ones included, are what drivers are paid by
([Alvys](https://docs.alvys.com/help/loads-trips/mileage-sources-and-types)).
PC*MILER's own default, and the usual one for pay, is the practical route
rather than the shortest
([Tai](https://learn.tai-software.com/knowledge/pc-miler-configurable-routing-and-mileage-options)).

- **CM1. A suggestion is never a trip's miles.** It is its own field, worked
  out when the trip is read. Pay, settlements, percent shares, reports and
  accounting go on reading only what a person entered, so no driver is paid by a
  number nobody looked at.
- **CM2. Accepting is entering.** The office sends the numbers it saw as
  `loadedMiles` and `deadheadMiles`. There is no "accept" call that could take
  a figure that changed since it was shown.
- **CM3. Both stay in view.** Entered miles are never overwritten, and the
  suggestion beside them follows every change of stops, so a trip whose miles
  no longer fit its stops can be seen. *This is where we do better*: elsewhere
  a trip has either the automatic figure or the manual one.
- **CM4. Loaded means freight aboard**, leg by leg: from a load's pickup, or
  the relay it was taken on at, to its last delivery or the relay it was handed
  over at. A preloaded trip that lists only its deliveries is loaded from the
  start. The empty run between two loads on one trip is deadhead.
- **CM5. Deadhead starts where the trip before ended** (`previousTripId`).
  With none it is unknown and says so: the truck's position now is not where it
  will be then.
- **CM6. Unknown is null, with the reason.** A total missing a leg is not
  shown as a total, and `issues` says what to fix.
- **CM7. Valhalla, run by the deployer.** It is free, routes for a truck's
  size and hazardous freight, and its MIT licence and open data suit a
  self-hosted server. OSRM's stock profiles are for cars, bicycles
  and walking. Off unless
  `VALHALLA_URL` is set, and with no default address, since asking sends the
  places a fleet serves to another server.
- **CM8. One truck.** Routes are for a five-axle, 13'6", 80,000 lb
  combination, the usual one and the safe one for a lighter truck. Sizes per
  trailer can come later.
- **CM9. Hazmat only while aboard.** A placarded load is routed as one until
  it is delivered; the empty run home is not.
- **CM10. Distances are kept by place**, not by trip or facility. A lane is
  asked for once, a moved facility is a new question by itself, and an outage
  leaves known trips as they were.
- **CM11. Miles only.** Valhalla's drive times are not used: ADR 0002 and the
  roadmap make routed drive times a premium module. Plans go on dividing miles
  by the fleet's average speed. A commercial mileage service (PC*MILER and the
  like) and a module contract for one wait for the owner.
- **CM12. For the office.** Suggestions need `trips:read`. A driver sees the
  miles they are paid by, not a figure still being decided. (An hours plan of
  their own trip shows the miles it was planned with.)
