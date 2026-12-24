# Trips that are certain to be late

Decisions CL1 to CL9 (2026-12-24). A test showed a truck near Atlanta with a
pickup in Wyoming the next morning, some 51 hours out of reach, that
`GET /v1/attention` said nothing about, because its driver had no hours
entered. The owner decided that "late even if fully rested" is listed, free, in
the open core. How it is used: [operations/attention.md](../operations/attention.md).

- **CL1. The line between free and paid is certainty.** Free: a trip that can't
  be on time whatever happens, and one the hours entered can't make. Premium:
  a trip *likely* to be late, by live traffic, live ELD hours or prediction.
- **CL2. A bound, not a plan.** The hours planner guesses fairly (50 mph, usual
  times at the dock). The check here is a separate, small calculation
  (`src/hos/soonest.ts`) of the soonest arrival possible: a straight line at 75
  mph, no time at stops, the fewest rests. For driving time D that is D plus 10
  hours between stretches of 13 (the 11 the rules allow, and the two more for
  adverse conditions), or half an hour past 8. Splitting the sleeper berth can't
  beat it: any two rests that pair up make 10 hours, and what is driven around
  each is one stretch at most.
- **CL3. No rests where they might not be needed.** Two drivers, together or one after
  the other, can take turns; Canada, Mexico, Alaska and Hawaii allow longer days;
  and a state may, for a trip that never leaves it.
- **CL4. The straight line, not the road.** A route is the best one for a truck,
  not the shortest: the built-in map's were up to 23% longer than its shortest,
  and a little too far can add a whole rest that isn't needed. Miles typed in may be the
  miles paid.
- **CL5. Appointments hold nobody up.** Trucks are loaded before their time.
  Two bookings too close together are worth knowing of, but not certain, so
  they are not said here.
- **CL6. The same item, with a new `basis`.** `trip_late` with `best_case`,
  not a new kind: an app that doesn't know it still says how late and where. The key
  is that of the stop's other late items.
- **CL7. Hours entered say more.** Where the plan by them is late, it stands
  instead; a caller who may not read hours still gets this one.
- **CL8. Signs of where the truck is.** The latest three, of its positions and
  the last stop's time, must agree. Each counts from when it was taken, so an
  old one is not wrong, only weaker. One item can rest on a position only for
  those with `positions:read`; hours are not shown, so `hos:read` is not asked for.

- **CL9. A stop with no time is perhaps made, not missed.** Drivers forget to
  tap, and a place driven past quickly records nothing. So each stop is
  measured straight from the truck, never through the ones before it, and a stop
  the truck had time to go to between two of its positions is not listed. The price
  is a pickup and delivery too far apart, which shows only as the truck goes.

**Not done.** Dispatch doesn't warn of it, and no notification is sent. An
earlier trip the truck must finish first is not counted. A driver flying to a
truck they are already seated in, on a trip already dispatched, counts by road
from their phone.

**Better than what is sold today.** McLeod's Driver Feasibility judges a load by
the driver's position, windows and
[available hours](https://fleetowner.com/technology/trip-management-mcleod-enhances-real-time-eta),
so it needs those hours. Here a fleet with no ELD and nothing entered is still
told of the trips nobody could make, in the list it already opens, and an item
says whether it is certain or a plan. The rest rules are from the
[FMCSA's summary](https://www.fmcsa.dot.gov/regulations/hours-service/summary-hours-service-regulations).
