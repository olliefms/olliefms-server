# Computed miles: decisions

A record of what was chosen for `suggestedMiles` on trips (2026-12-22) and why.
CM13 to CM17 add the same on loads, the same day. CM18 to CM26 (2026-12-23)
fill the miles in by themselves, and take the place of CM1 and CM2.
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

- **CM1. A suggestion is never a trip's miles.** (Until CM18.) It is its own field, worked
  out when the trip is read. Pay, settlements, percent shares, reports and
  accounting go on reading only what a person entered, so no driver is paid by a
  number nobody looked at.
- **CM2. Accepting is entering.** (Until CM18.) The office sends the numbers it saw as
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
- **CM11. Miles only** (but see TR20 in [truck-routes.md](truck-routes.md)). Valhalla's drive times are not used: ADR 0002 and the
  roadmap made routed drive times a premium module then. Plans go on dividing miles
  by the fleet's average speed. A commercial mileage service (PC*MILER and the
  like) and a module contract for one wait for the owner.
- **CM12. For the office.** Suggestions need `trips:read`. A driver sees the
  miles they are paid by, and since CM18 whether those were calculated. (An hours plan of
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

## Filled in by themselves

The owner, on the first version: "Is there a reason I keep having to press 'use
suggested miles'? Are we not automatically calculating those?" (2026-12-23).
CM1 guarded against pay by a number nobody looked at, at the price of a click on
every trip. These decisions keep the guard where it matters and drop the click.

- **CM18. Empty miles are filled in.** Where nobody entered a trip's loaded or
  deadhead miles, or a load's miles, and the route gives them, they are the
  route's, marked `calculated`. Each number stands alone: loaded miles are
  filled in while deadhead waits for a previous trip to be named.
- **CM19. A person's number always wins**, and is never changed. Clearing it
  gives the number back to the route. Sending the same number back (a form saved
  as it was) changes nothing, so a calculated number stays one.
- **CM20. In step until closed.** A calculated number follows the stops, the
  facilities and the trip before, and goes empty again while a leg isn't known:
  a number for other stops is worse than none. Completing a trip fixes it, after a last
  look at the route; invoicing a load fixes it as it stands, since a load's number moves
  no money. A trip completed while a number was still unknown gets it once it
  is known, so nobody has to wait for a routing service before closing a trip.
- **CM21. Settled pay doesn't move.** Statements pay completed trips only, which
  no longer change. A relay whose load an approved statement already shared out
  by miles keeps its loaded miles too, though still open, and through a cancellation. A
  number missing on a trip that an approved statement counts stays missing.
- **CM22. A cancelled trip keeps only entered miles.** Nobody drove the route,
  and a cancelled trip's deadhead is paid. The office enters what was driven
  (`PATCH /v1/trips/{id}/pay`), and `review` asks for it when the trip was dispatched. Reinstated, the trip is calculated again.
- **CM23. Trips delivered before the upgrade are left alone.** They were about to
  be paid as they stood. Undelivered ones are filled in, which is the point.
- **CM24. A person is asked only when there is something to decide.**
  `suggestedMiles.review` is `incomplete` (the route can't give a missing
  number), `differs` (an entered number is over 5 miles and 10% off) or `empty`.
  *This is where we do better*: Alvys marks a manual number whose stops moved,
  but not that the number is far from the road, and blanks miles on a failed
  lookup without saying what to fix.
- **CM25. The built-in map fills nothing in by itself.** It suggests, as before. It
  is on where nobody chose a routing service, so miles filled in from it would start paying
  drivers by a source the company never picked. It knows no truck restrictions, and against
  the usual miles for 32 long trips 28 came within 1% but the worst was 11% over: on
  1,000 miles at $0.60, $66 too much. The error doesn't show on the trip, so
  no per-trip rule could catch it. `MILES_FILL=all` takes it anyway, and one free
  openrouteservice key avoids the question. With a service named, `all` is `auto`:
  the map only stands in then (TR18), and miles paid by wait for the service. A number with a single leg from
  the map counts as the map's.
- **CM26. A company can turn it off** (`MILES_FILL=suggest`), for one that pays by
  the customer's miles or a mileage guide and wants an empty number to stay empty.
