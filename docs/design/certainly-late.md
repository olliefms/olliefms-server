# Trips that are certain to be late

Decisions CL1 to CL8 (2026-12-24). A test showed a truck near Atlanta with a
pickup in Wyoming the next morning, some 51 hours out of reach, that
`GET /v1/attention` said nothing about, because its driver had no hours
entered. The owner decided that "late even if fully rested" is listed, free, in
the open core. How it is used: [operations/attention.md](../operations/attention.md).

- **CL1. The line between free and paid is certainty.** Free: a trip that can't
  be on time whatever happens, and one the hours entered can't make. Premium:
  a trip *likely* to be late, by live traffic, live ELD hours or prediction.
- **CL2. A bound, not a plan.** The hours planner guesses fairly (50 mph, usual
  times at the dock). The check here is a separate, small calculation
  (`src/hos/soonest.ts`) of the soonest arrival possible, with every doubt in
  the trip's favour: 75 mph, no time at stops, the shortest rests. For driving
  time D alone in the lower 48 states that is D plus 10 hours for each full 11
  before the last, or half an hour past 8. Splitting the sleeper berth can't
  beat it: any two rests that pair up make 10 hours, and at most 11 hours of
  driving lie around each.
- **CL3. A team, or another country's rules, gets no rests.** Two drivers can
  take turns, and Canada, Mexico, Alaska and Hawaii allow longer days.
- **CL4. Known roads, else the straight line, else nothing.** A position counts
  from when it was taken, so an old one is not wrong, only weaker. Miles typed in are
  not used: they may be the miles paid.
- **CL5. Appointments as booked.** A truck loaded early can leave early, but
  two appointments that can't both be kept need a call, and sooner is better.
- **CL6. The same item, with a new `basis`.** `trip_late` with `best_case`,
  not a new kind: an app that doesn't know it still says how late and where. The key
  is that of the stop's other late items.
- **CL7. Entered hours win.** The plan by them is more exact. Where it can't
  say (miles unknown, hours too old), this check does.
- **CL8. Who sees it.** Whoever sees the trip's other late items, except that one
  that rests on the truck's position needs `positions:read`. Hours are not shown,
  so `hos:read` is not asked for. A driver sees their own trips'.

**Not done.** Dispatch doesn't warn of it, and no notification is sent. An
earlier trip the truck must finish first is not counted.

**Better than what is sold today.** McLeod's Driver Feasibility judges a load by
the driver's position, windows and
[available hours](https://fleetowner.com/technology/trip-management-mcleod-enhances-real-time-eta),
so it needs those hours. Here a fleet with no ELD and nothing entered is still
told of the trips nobody could make, in the list it already opens, and an item
says whether it is certain or a plan. The rest rules are from the
[FMCSA's summary](https://www.fmcsa.dot.gov/regulations/hours-service/summary-hours-service-regulations).
