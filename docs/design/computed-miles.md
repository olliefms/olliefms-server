# Computed miles: decisions

A record of what was chosen for `suggestedMiles` on trips (2026-12-22) and why.
CM13 to CM17 add the same on loads, the same day.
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
  places a fleet serves to another server. (openrouteservice and OSRM can be
  chosen instead since [truck-routes.md](truck-routes.md), TR1 to TR3.)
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

## On loads

A load's `miles` are what a customer is quoted and billed by, and were typed in
too. Alvys keeps one customer mileage per load, automatic, manual, from the
contract or from the tender: only the automatic one follows the stops, and the
others show a notice that they did not
([Alvys](https://docs.alvys.com/en/help/loads-trips/mileage-sources-and-types)).

- **CM13. The planned stops, in order, trip or no trip.** From the first pickup
  to the last delivery, so the miles are there while a load is being priced and
  before it is covered. Which trips carry it, and how, changes nothing here.
- **CM14. Beside the entered miles, never in place of them.** The customer's
  or the contract's miles stay what was agreed, and the road's miles show next
  to them for as long as the load is open. *This is where we do better*: a
  load rated on a customer's short miles shows what the truck will really
  drive, where others keep one figure or the other.
- **CM15. One cache with trips.** The same places are the same leg, so a load
  and the trip that carries it agree, and planning the trip asks nothing new.
  Which legs are loaded and hazardous is decided by the same rule.
- **CM16. No part passed off as the whole.** A load whose last stop is a pickup
  has no total and says `no_delivery`, as one with a missing leg says why.
  There is no deadhead: where a truck comes from belongs to a trip.
- **CM17. Asked for while open, after trips.** Not for a load cancelled,
  invoiced or delivered over 30 days ago, which keeps what was known, nor for
  one that never rode a trip and was left behind as long ago. A trip's legs go
  first, since hours plans wait on them. Shown to whoever
  sees the load itself; drivers see its number and instructions only.
