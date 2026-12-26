# Trips: setting up and running

For whoever sets up and administers an olliefms server. The rules are in
`docs/STATE_MACHINES.md` (section 27); the API is in `src/llms.txt` and
`openapi.json`.

## What there is

- **Trips** (`/v1/trips`): one run of a truck and its driver, or a team of two,
  through a list of stops, with up to three trailers (front to back), miles,
  notes for the driver, office notes and optional pay rates of its own.
- **Trip stops**: each is either one of a load's planned stops (its facility,
  appointment and pickup or delivery type come from the load) or a stop of
  the trip's own: relay, empty move, fuel, terminal, maintenance or waypoint.
  One trip can carry several loads, and one load can be split across trips
  (a relay). The load keeps the plan; the trip stop records what happened:
  the ETA, the actual arrival and departure, or that the stop was skipped.
- **Chains**: a trip can name the trip it follows (`previousTripId`). When the
  earlier trip delivers, the one assigned trip that follows it with the same
  truck or one of the same drivers is dispatched by itself, if it passes the dispatch checks.

A trip's status comes from what has been recorded, never set by hand:
`planned`, `assigned` (it has a truck and a driver), `dispatched`,
`in_transit` (the first pickup has been departed), `delivered` (every stop
departed or skipped), `completed` (closed by the office) or `cancelled`.

## Settings and upgrade

This feature adds no environment variable and needs nothing installed. Its
tables (`trip`, `trip_trailer`, `trip_stop`, `trip_number_counter`) and a new
`label` column on `load_stop` come with migration 0037, which only adds: no
existing row changes. Stop servers running the older version before
migrating, as usual.

The trip and stop scopes were already in every role bundle. One scope is new
to bundles: `loads:read:self`, now in the owner, fleet manager and driver
roles and in the truck device bundle, so drivers and devices see the load
number and driver instructions of the loads on their own trips (their load
list takes no filter but paging: which loads match a filter would show what
they are not shown). Accounts on
the built-in identity provider get it from their role. On an external
identity provider, add `olliefms:loads:read:self` to the driver role (and the
owner and fleet manager roles) as `docs/identity-providers.md` lists; without
it a driver still sees trips and stops, but `GET /v1/loads` answers 403.
A truck's tablet has it while `trip` is on for it, as it is by default
([truck-tablets.md](truck-tablets.md)).

Who can do what:

- Owners, fleet managers and dispatchers read every trip, create and change
  trips and their stops, dispatch, cancel, reinstate, complete and reopen
  (`trips:*`, `stops:*`).
- Only owners and fleet managers see and set pay rates and pay
  (`pay:read`, `pay:write`) and delete trips (`trips:delete`).
- Drivers see their own trips (as driver or co-driver) and truck devices see
  their truck's trips. Both may record only the ETA, arrival and departure at
  those trips' stops; anything else is refused with 403 naming `stops:write`.
  They never see office notes or pay. Each stop gives them the facility's
  address and coordinates, its instructions for drivers, the contacts marked for
  them, and the pickup or delivery number
  ([facilities.md](facilities.md#for-drivers)).
- A trip that follows another (`previousTripId`) shows where it starts
  (`origin`): the last stop, not skipped, of that trip, with its city and when the
  truck left. A driver sees it, and the road from there, even when someone else
  drove the trip before; that trip's number only if it was theirs too.

A service account that runs dispatch needs `trips:read`, `trips:write`,
`stops:read` and `stops:write`, plus `loads:read` to look up loads
(`docs/scopes.md`).

## Setting up

1. Set up drivers, trucks and trailers, and seat drivers in trucks and hook
   trailers to them (`docs/operations/drivers-and-assets.md`). Naming a truck
   on a trip with no driver or trailers brings along whoever is seated in it
   and whatever is hooked to it ([A trip's trailers](#a-trips-trailers)).
2. Set pay rates in pay plans ([pay-plans.md](pay-plans.md)) and on drivers if you want pay worked out. A trip
   can override any of them (`payRates`, `pay:write`).
3. Create loads with their planned stops (`docs/operations/loads-and-customers.md`).

## Day to day

Positions, check calls and the facility geofence that can record arrivals and
departures by itself (R23) have their own guide:
[positions-and-check-calls.md](positions-and-check-calls.md). A stop's
`arrivalSource` and `departureSource` say whether a person or the geofence
set its times.

- **Building a trip**: `POST /v1/trips` with a truck and driver (or just a
  truck), and `stops`, each either `{ "loadStopId": … }` for a load's stop or
  `{ "kind": "fuel", "facilityId": … }` for a stop of the trip's own. Without
  a `tripNumber` the trip is numbered `TR-<year>-<n>`, by the fleet's year.
  A load stop rides on one trip at a time (409 `load-stop-on-trip`), and a
  cancelled or invoiced load's stops cannot be added (409 `load-cancelled`,
  `load-invoiced`).
- **Miles**: with a routing service set up, `loadedMiles` and `deadheadMiles` are
  filled in from the truck route and follow the stops until the trip is completed.
  Miles a person enters win and are never changed. The
  built-in map of US main roads only suggests miles: [computed-miles.md](computed-miles.md).
- **Route**: `GET /v1/trips/{id}/route` is the line to draw on a map, by road,
  or straight where the road is not known: [routing.md](routing.md).
- **Labels**: a stop's `label` is shown to the driver in place of the
  facility's name ("Dock 4, north gate"). Set it on the trip stop, or on the
  load's stop for every trip that carries it; the trip stop's wins.
- **Changing stops** (issue #20): send the whole `stops` list on
  `PATCH /v1/trips/{id}`, naming existing stops by `id`; a stop left out is
  removed and one without an `id` is added. Stops already reached stay first
  and in order (409 `stop-order`); everything after them can be added,
  removed, reordered and edited, on a dispatched or moving trip too. This is
  also how a load is diverted. To change one stop, or to skip it, use
  `PATCH /v1/trips/{id}/stops/{stopId}`. Stop ids never change, and the
  trip's chain is not touched.
- **Dispatching**: `PUT /v1/trips/{id}/dispatch` sends an assigned trip with
  stops to its driver. Its first stop must have an appointment booked (409
  `stop-unscheduled`); later stops still to be scheduled show in the trip's
  `unscheduledStops` and on each stop as `unscheduled`, for the office to
  book on the way. Its truck, drivers and trailers must be active, in
  service and not on another dispatched or moving trip (409
  `on-another-trip`). `DELETE` on the same path undoes it until a stop is
  reached.
- **On the road**: the driver, the truck's device or the office records the
  ETA, arrival and departure at each stop, in order (409 `stop-order`), and
  no more than 15 minutes ahead of the server's clock. Times are local to the
  stop, or given with an offset. A device's writes record the drivers seated
  in the truck at that moment; with nobody seated they are marked
  unattributed in the event journal.
- **Delivered**: when the last stop is departed the trip is delivered, and
  each load whose delivery stops are all departed shows `deliveredAt` and can
  be invoiced. Clearing a departure takes it back to in transit, but not
  while an invoiced load depends on it (409 `load-invoiced`).
- **Completing**: `PUT /v1/trips/{id}/completion` closes a delivered trip for
  pay and settlement; after that only its number and notes change, and its
  pay by a [correction](#correcting-pay-on-a-closed-trip).
  `DELETE` on the same path reopens it, except while an approved settlement
  statement counts the trip (409 `settled`; [settlements](settlements.md)).
  Reinstating a cancelled trip, or changing its cancellation, is refused the
  same way.
- **Cancelling**: `PUT /v1/trips/{id}/cancellation` with a reason (the load
  reasons: tonu, customer_cancelled, no_driver_available, equipment_failure,
  weather, or other with a note), only before the truck has left any stop
  (a fuel stop, or a relayed delivery made first, counts). After that,
  change the stops instead. A cancelled trip takes notes and a
  [pay correction](#correcting-pay-on-a-closed-trip) only. `DELETE` on the same path reinstates the
  trip if its equipment and load stops are still free. A TONU'd trip comes
  back dispatched, the truck waiting at the stop again (the release time is
  cleared).
- **TONU** (truck ordered, not used): cancel a dispatched trip with reason
  `tonu`, and `releasedAt` when the truck left (now when left out). The stop
  the truck waited at gets that departure, so its detention counts. The load
  is not cancelled with it: cancel the load as a TONU separately, which first
  needs the trip cancelled (409 `load-on-trip`).
- **A trip entered by mistake**: `DELETE /v1/trips/{id}` (`trips:delete`)
  while it has never been dispatched and no trip follows it (409
  `trip-in-use`). Otherwise cancel it.
- **Archiving**: a driver, truck or trailer on a trip that is not completed
  or cancelled cannot be archived (409 `driver-in-use`, `asset-in-use`).

## A trip's trailers

Drivers swap trailers in the yard, so a trip knows whether its trailers were
picked for it or are only what its truck pulls (`trailersFollowTruck`):

- **They follow the truck** when the truck brought them, or when the list given
  with the truck is just what it pulls. Until the trip is dispatched they
  change whenever the truck's trailers do, by a driver, a tablet or the office.
  Another truck brings its own.
- **They were picked** when `trailerIds` names others. Nothing changes them
  before dispatch but an edit of the trip. To keep the trailer the truck
  happens to pull today for a later trip, send `trailersFollowTruck: false`.
  Send `true` to go back to following.
- **Under way**, a driver or tablet that hooks or drops a trailer changes the
  trip as well. A picked trailer stays on it until it is hooked, so a wrong one
  can be dropped first. A trailer hooked that nobody planned takes the place of
  one still waited for. The office's own change of the truck's trailers does
  not touch a trip under way: edit the trip.

Migration 0094 adds this. Trips not dispatched yet that have just the trailers
their truck pulls at the upgrade follow it from then on. There is no setting.
Why it works this way: [design/trip-trailers.md](../design/trip-trailers.md).

## Changes a driver has to confirm

When a dispatched trip changes, each of its drivers is told what is new, sees the
old beside the new in the driver app or on the truck's tablet, and confirms. This
covers the stops, their appointments, places, numbers and instructions, the
truck, trailers and drivers, and the trip's notes for the driver. It does not
matter whether the change was made on the trip, on its load or on the facility.
Changes to pay, office notes and load notes ask nothing.

- **Who has not confirmed**: `confirmations` on each trip lists its drivers, what
  waits for each and since when, and what they last confirmed. After ten minutes
  the needs-attention list says so too (`trip_unconfirmed`,
  [attention.md](attention.md)).
- **You told them by phone**: `PUT /v1/trips/{id}/confirmations/{driverId}` with
  the trip's `planVersion` records it, as told by the office.
- **You changed it again**: only what they have not seen waits. Changing it back
  takes the question away.
- **A driver taken off the trip** is told so and asked to confirm that. An ended
  trip stops asking after 7 days.

There is nothing to set up and no new permission. Migration 0092 adds two tables
and changes no existing row. A trip under way during the upgrade, or imported from v2, is followed from its
next change; if that is a change to its load or a facility, tell the driver of
that one yourself. After it, everything is told as described. Changes on a load or
facility are passed on by a background job (`trip.plan`,
[jobs-and-geocoding.md](jobs-and-geocoding.md)), usually within seconds. The
decisions are in [design/trip-changes.md](../design/trip-changes.md).

## Pay

Pay is shown with `pay:read` only, per driver. Rates are fixed at dispatch:
each driver's own (else their pay plan's) rates are copied onto the trip when it is
dispatched, so a raise entered later never reprices a trip already sent. Set
a trip's own rate (`payRates` on the trip) to change one after dispatch. Each rate
(`loadedRatePerMile`, `deadheadRatePerMile`, `extraStopFee`,
`detentionRatePerHour`, `freeDwellMinutes`, `lateGraceMinutes`, `tonuPay`) is the trip's, else the
driver's, else the driver's terminal's, and the answer says which. While a
rate it needs is not set, the total is null.

- **Miles**: loaded and deadhead miles, entered or calculated, at
  their rates. While one is missing the total is null. A cancelled trip pays no loaded miles: it moved no freight.
- **Extra stops**: service stops (pickups, deliveries, relays, empty moves,
  not skipped) beyond the first two, at the extra-stop fee. None on a
  cancelled trip.
- **Detention**: at service stops only, never at fuel, terminal, maintenance
  or waypoint stops. The clock runs from the later of the arrival and the
  appointment start (a truck early for its appointment waits on its own
  time) to the departure, and the first `freeDwellMinutes` are free. A truck
  that arrives after its appointment (the window's end, for a window) by no
  more than `lateGraceMinutes` earns detention from its arrival; later than
  that, the stop pays none. While a late stop's grace is not set, detention
  and the total read null.
- **TONU**: a trip cancelled as a TONU pays the flat `tonuPay`, plus its
  deadhead and the detention at the stop it waited at. Calculated deadhead is dropped
  when a trip is cancelled: enter what was driven, 0 for none, with a pay correction.

### Pay methods

`payMethod` (a rate like the others: the trip's, else the driver's, else the
terminal's, copied at dispatch) picks how a driver is paid on a trip. Not set
means `per_mile`, so existing terminals and drivers keep their pay.

| Method | Pays | Rates it needs |
| --- | --- | --- |
| `per_mile` | Loaded and deadhead miles, extra stops, detention, TONU (above) | `loadedRatePerMile`, `deadheadRatePerMile`, `extraStopFee`, `detentionRatePerHour`, `freeDwellMinutes`, `lateGraceMinutes`, `tonuPay` |
| `flat` | `flatPerTrip` on a trip that ran (none when cancelled), plus extra stops, detention and TONU; no miles | `flatPerTrip` and the extras' rates |
| `hourly` | Hours times `hourlyRate`, plus TONU; no miles, extra stops or detention (the hours already pay the wait) | `hourlyRate`, `tonuPay` |
| `percent` | A percentage of the trip's share of its loads' revenue; nothing else, since detention and TONU billed to the customer are shared through the revenue | `revenuePercent`, `fuelSurchargePercent`, `accessorialPercent` for each kind of line the loads carry |

**Percent pay.** Each load the trip carries (on a stop not skipped) counts its
revenue lines by type: linehaul, stop-off and (on a TONU) TONU at
`revenuePercent`; fuel surcharge at
`fuelSurchargePercent`; detention, layover, accessorial and other at
`accessorialPercent`. Lumper lines never count: a driver who paid a lumper is
reimbursed through expenses. The lines are the load's live invoice's once it
is invoiced, the load's own before, so a corrected rate con changes the pay
(settlements freeze it when a statement is approved). A load carried by more
than one live trip (a relay) is shared by loaded miles: 300 and 100 miles
share it 75% and 25%. While a carrying trip has no loaded miles the share,
and the total, read null. A trip cancelled as a TONU shares only the loads'
`tonu` lines, wholly; a live trip never shares `tonu` lines, so a TONU is not
paid twice when another trip then carries the load; any other cancelled trip
shares nothing. `pay.percent.loads` lists each load and the trip's `share`
(with `pay:read`); the revenue behind it is the trip's `loadRevenue`, shown
with `rates:read` only, as a load's revenue lines are. Leased owner-operators
paid by percent must get the rated freight bill with their settlement (49 CFR
376.12(g)).

**Hourly pay.** The hours are the time from the first arrival to the last
departure of the trip's stops (skipped stops aside). Where that is wrong (a
lunch break, a trip over two days), enter the hours for a driver with
`PATCH /v1/trips/{id}` and `paidHours: [{driverId, hours}]` (`pay:write`,
two decimals, up to 744; `null` clears it). `pay.hourly.hoursFrom` says which
was used. Hours entered for a driver taken off the trip are dropped. A
trip cancelled before any hours were worked pays no hourly pay (a TONU still
pays `tonuPay`). Once the trip is closed, hours change by a
[correction](#correcting-pay-on-a-closed-trip). An event names `paidHours` as changed.

Teams: each of the two drivers is paid at their own resolved rates on the
whole trip. Set a team's per-mile rate as each driver's share (a $0.70 team
rate split evenly is $0.35 on each driver), as carriers usually quote it.
A rate in the trip's `payRates` is both drivers'. To set one driver's alone,
use `driverRates: [{driverId, payRates}]` on `PATCH /v1/trips/{id}`
(`pay:write` too): it wins over the trip's rate for that driver, shows as
source `trip_driver` in `pay`, and goes when the driver is taken off the trip.

### Correcting pay on a closed trip

A completed or cancelled trip whose pay is wrong or can't be worked out (a
rate nobody set, miles entered late) is fixed without reopening it:

```
PATCH /v1/trips/<id>/pay
{
  "payRates": { "loadedRatePerMile": 0.62 },
  "was": { "payRates": { "loadedRatePerMile": null } }
}
```

It needs `pay:write` (owner and fleet manager), takes `loadedMiles`,
`deadheadMiles`, `payRates`, `driverRates` and `paidHours`, and changes only
the values named. `was` carries each of them as it was read. Refusals:

- 409 `trip-pay-changed`: someone changed a value in between (`fields` names
  it). Nothing was written; read the trip again.
- 409 `settled`: an approved statement counts it. Reopen the statement, or
  once it is paid put an adjustment on the next one. On a team trip, miles and
  `payRates` are held by either driver's statement, `driverRates` and
  `paidHours` only by that driver's. On a relay, `loadedMiles` are also held
  by a statement that paid another leg a percentage of the shared load.
- 409 `trip-state`: the trip is still open; change it with
  `PATCH /v1/trips/{id}`.

The trip's history shows each correction with old and new values and who made
it. The reasons behind these rules are in
[design/pay-corrections.md](../design/pay-corrections.md).

Upgrade: migration 0055 adds the pay method and its rates to terminals,
drivers, trips and dispatch snapshots, all empty (paid by the mile as before),
and the `trip_paid_hours` table. Nothing to do unless you pay by percent, by
the hour or flat: then set `payMethod` and its rates on the terminal or the
driver.

Upgrade: migration 0079 adds the empty `trip_driver_rates` table for
`driverRates`. Nothing to do, and no setting.

Upgrade: migration 0076 adds indexes on the times of trip and load stops, for
the lists' time window. It builds them in the migration (not concurrently), so
trips and loads cannot be written while it runs: about a second for a few
hundred thousand stops. It changes no row and adds no setting.

Upgrade: migration 0037 adds `tonu_pay` and `late_grace_minutes` to
terminals and drivers, empty. Set both on each terminal (for example a TONU
flat and 15 minutes of grace), or TONU trips and trips with a late stop show
a null total.

## Inspecting

- Trips by status: `GET /v1/trips?status=in_transit`, or several:
  `?status=assigned,dispatched,in_transit`.
- One day's trips: `GET /v1/trips?from=2026-12-22T00:00:00-06:00&to=2026-12-23T00:00:00-06:00`
  (write a `+` in an offset as `%2B`). Every trip whose time from first to last
  stop meets the day is there, the ones between stops included. A late stop
  counts on the day it was due and the day of its ETA, a trip dispatched and
  not yet delivered is always on today's list, and a trip with no times is never found. The caller needs
  `stops:read` (or `stops:read:self` with `trips:read:self`), as every built-in
  role that reads trips has; a service account without it gets 403
  `insufficient_scope`.
- The latest trips first: `GET /v1/trips?order=newest` (by when they were made).
- Sorted by a column: `sort=tripNumber`, `start` or `end`, with `-` in front the
  other way round. It replaces `order`; `start` and `end` need the stops, as
  `from` does.
- A trip by what you know of it: `GET /v1/trips?q=<text>`, over the trip, truck,
  trailer and load numbers, driver names, and stop names and places
  (`q=Dallas, TX`).
- A driver's or truck's trips: `GET /v1/trips?driverId=<id>` or `?truckId=<id>`.
- The trips carrying a load: `GET /v1/trips?loadId=<id>`.
- A trip's history: `GET /v1/events?entityId=<trip id>` shows every create,
  change (with the fields that changed and, for a stop, which stop), dispatch,
  cancellation and completion, and who made it, including automatic
  dispatches from a chain.
