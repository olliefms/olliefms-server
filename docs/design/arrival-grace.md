# When a truck is late

Decisions AG1 to AG10 (2026-12-29). The owner's home page said 30% of pickups
and 40% of deliveries were on time. Most of them were for one customer whose
rate confirmations give a set time where the dock is first come, first served,
and times nobody can keep. The owner asked for a way to say that a trip isn't a
strict appointment, perhaps a grace period.

- **AG1. A grace, in minutes, beside the booked time.** The load keeps the time
  on the rate confirmation, which is what a dispute with the customer goes by.
  Typing a wider window instead would lose it, and somebody would have to
  remember to do so on each load.
- **AG2. On the customer, the load or one stop** (`arrivalGraceMinutes`). The
  first one set counts, from the stop up; 0 is set, and means a strict
  appointment. A loose customer is set up once, and the load that really is
  strict says so.
- **AG3. Not on the trip.** An appointment belongs to a load, and a trip can
  carry loads of several customers. A trip shows each stop's grace and where it
  comes from. A trip's own stops, such as a relay, have times the company chose
  itself, and none.
- **AG4. One number, no separate "not strict" switch.** Up to a week, so a stop
  that takes a truck any time that day has a grace of a day. With a
  switch such stops would count nowhere, and one three days late would say
  nothing.
- **AG5. One rule for every answer of late** (`src/trips/lateness.ts`): the
  trip's `lateMinutes` and `runningLateMinutes`, the running-late notice, the
  needs-attention list, hours plans and what dispatch warns of, bonuses, and
  `GET /v1/performance`. Before, a truck at 8:04 for 8:00 was late in some and
  not in others.
- **AG6. How late is counted from the booked time.** Within the grace it is
  0; past it, all of it. The notice still waits for
  `RUNNING_LATE_NOTIFY_MINUTES`, counted from the booked time too, so the longer
  of the two decides. A truck that finds the gate shut is late when it opens
  only after the grace.
- **AG7. Plans aim for the booked time.** `leaveBy` is when to leave to
  make the appointment, not the end of the grace, which is for what goes wrong
  on the way, and of two plans that are not late the one nearer the appointments wins.
- **AG8. It counts for the past.** The figures are worked out when asked, so
  setting a customer's grace corrects those of last month. What was decided
  stays: a bonus approved keeps its amount. A load's own can be set after it
  is invoiced, since it bills nothing.
- **AG9. Pay is left alone.** Detention has its own rule for a late truck, the
  pay rate `lateGraceMinutes`. A setting of a customer must not change what
  drivers were paid, closed trips included. A bonus program's own `graceMinutes`
  is likewise the company's promise to its drivers: a stop is on time when
  either allows it.
- **AG10. A stop arrived at and left at the very same moment is neither late nor
  on time.** Where v2 knew only when a truck left, or when the trip was
  delivered, the import had to use that as the arrival as well, so nobody knows
  when the truck came. Such stops are left out, those that would be on time
  included: a figure that kept only the good ones would be too high. Some known
  arrivals go with them, since the records can't be told apart: where v2 had
  an arrival and no departure, and where a person enters one time for both.

Only the office sees a grace (`loads:read`). A driver told of it would plan on
it, and the customer's tracking page shows the booked times and says nothing of
late.

## Compared with other products

From their public pages on 2026-12-29:

- [Samsara](https://developers.samsara.com/changelog/patch-fleetroutesid-add-on-time-parameter-for-route-timeliness-control)
  has a window before and after a stop's scheduled arrival that counts as on
  time (`ontimeWindowAfterArrivalMs`), given with each route.
- [Nucor's CarrierPoint](https://nlgsupport.nucor.com/support/solutions/articles/21005328328),
  a shipper's scorecard of its carriers, has a "tardy" time between on time and
  late, as long as each division sets.

Better here: it is set once for the customer and the odd load or stop
can differ; each stop says whose grace it has; and the same rule
decides the figures, the warnings, the plans and the drivers' bonuses.

Not built: a grace of the whole company's, one by facility, an early limit, and
suggesting one from how late a customer's stops usually are.
