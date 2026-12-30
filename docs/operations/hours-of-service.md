# Hours of service planning

The admin and deployer guide to hours available and the trip planner. The
decisions are HS1 to HS13 in the hours of service decisions record, and SP1 to
SP12 for split rests and hours in a check call.

**A planning aid, not a log.** Nothing here is a record of duty status, an
ELD or proof of compliance, and every plan says so. The driver's own log
decides what the driver may legally do.

## Upgrading

Migration 0066 (`0066_hours_of_service`) adds the `driver_hours` table, with
tenant row-level security. Nothing else changes until hours are entered.

The scopes `hos:read`, `hos:write` and `hos:read:self` were reserved before and
are now in use; `hos:write:self` is new.

- **Built-in identity provider:** owners and fleet managers hold all four,
  dispatchers and safety `hos:read` and `hos:write`, drivers the two `:self`
  forms. People get them when they next sign in, not when a token
  renews ([new permissions](../../README.md#new-permissions)).
- **External identity provider:** add the four scopes and grant them as above
  ([identity-providers.md](../identity-providers.md)).
- **Truck tablets** enter and show hours while `hours` is on for them, as it
  is by default ([truck-tablets.md](truck-tablets.md)). Whoever pairs one
  needs the hos scopes too, as an owner or fleet manager has.

Migration 0074 (`0074_hos_split_and_check_call_hours`) adds five empty columns
to `driver_hours` (the first part of a split rest), `hours_id` to `check_call`
and `sleeper_berth` to `truck`. No new scope. Trucks start with
`sleeperBerth: null` (not known), which allows a split to be suggested: set it
to `false` on day cabs (`PATCH /v1/trucks/{id}`).

Since 2026-12-24 hours carry on by themselves from the truck's positions
([below](#hours-that-carry-on-by-themselves)). No migration and no new scope.
It is on after the upgrade: to keep hours as they were, set
`HOS_FROM_POSITIONS=off`.

## Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `HOS_CYCLE` | `70_8` | The on-duty limit: `70_8` (70 hours in 8 days) or `60_7` (60 in 7, for a carrier that does not run every day). |
| `HOS_AVERAGE_SPEED_MPH` | `50` | The speed plans drive at, stops for fuel and traffic included (20 to 75). A request may give its own. |
| `HOS_SERVICE_MINUTES` | `120` | On duty at a pickup or delivery (0 to 1440), until the facility has a usual time of its own. |
| `HOS_PRE_TRIP_MINUTES` | `15` | On duty before the truck first moves in a plan, and before driving after each 10-hour rest or the long part of a split one (0 to 120). |
| `HOS_SPLIT_SLEEPER` | `suggest` | `suggest`: a plan that is late with full rests says when a split sleeper berth would make every appointment, and so does the dispatch warning. `off`: no suggestions, for a carrier that does not run splits. A split asked for in a request, or entered with a driver's hours, is planned either way. |
| `HOS_FROM_POSITIONS` | `on` | `on`: hours entered are carried on from what the driver's truck was seen to do since. `off`: a driver entered on duty counts as driving ever since, and nothing else is worked out. |

Each tenant may set its own ([tenancy.md](tenancy.md)). Nothing here calls an
outside service, runs a job or differs between one instance and several.

## Entering hours

`POST /v1/hos/hours` with what the ELD or log shows: `status`,
`driveMinutes`, `windowMinutes`, `cycleMinutes`, and if known `breakMinutes`,
`restingSince` and `recapMinutes` (what comes back at each coming midnight).
A driver enters their own, a truck device those of a driver seated in it, the
office anyone's. A mistake is corrected by entering the hours again, with the
same or a later `asOf`: the latest `asOf` counts.

A driver splitting their rest adds `split`: the last rest of 2 hours or more
before the one under way, with when it ended (`endedAt`), its length
(`minutes`), whether 7 hours of it in a row were in the berth (`sleeper`) and
the driving since (`drivenMinutes`, taken at its most when left out). Set
`countedInWindow: true` when `windowMinutes` still runs through that rest. Many
logs show it that way until the second part is taken, or until the driver
switches on the split clocks (a setting per driver in Motive and Samsara). Left
out, the window is taken as already leaving the rest out, the safe reading. A
window of 0 gets nothing back either way until the second part is taken: a log
does not show how long ago it ran out.

**What an entry leaves out.** A tablet or a quick entry often has the four
clocks and nothing more. The new entry is then kept with the rest filled in
from the driver's entry before it, but only where nothing in between can have
ended it. In doubt it is left empty, which plans for fewer hours, never more:

- `recapMinutes`: those not yet come back, by the midnights since in the home
  terminal's zone. Empty when the driver may have had 34 hours off in between,
  when the cycle hours do not fit the entry before, or when that one was typed
  within 15 minutes after midnight. A driver with no home terminal keeps it
  only while it is the same day across the mainland US, so **give drivers a
  home terminal**.
- `split`: while the time between the entries, less the driving time used,
  leaves no room for another rest of 2 hours (15 minutes are allowed for
  typing), and the window has not grown. The driving since is added to
  `drivenMinutes`.

Send `recapMinutes: []` or `split: null` to say there is none, as when an entry
before was wrong. After changing the fleet between 60 and 70 hours, have the
recaps entered again. Hours given to a plan without being kept take nothing
from earlier ones.

**In a check call.** `POST /v1/trips/{id}/check-calls` takes the same fields as
`hours` (without `asOf`: the call's `recordedAt` counts). They are kept with all
the other hours and used by plans from then on; the call shows them to whoever
may read that driver's hours. It needs `hos:write`, or `hos:write:self` for the
caller's own, beside the scope for check calls. On a team's trip the office or a
tablet with both drivers seated names the driver (`driverId`). If the hours are
refused, so is the whole call.

`GET /v1/hos/available` shows what is left now:

- entered on duty, the time since counts as driving, the worst case, for up
  to 14 hours;
- entered at rest, the driver counts as resting ever since, for up to 7 days,
  or until a trip stop time shows otherwise. A sleeper on a team keeps their
  rest through the stops made while the other driver was entered as on duty.

After that `now` is empty and `unusable` says why; ask for the hours again.

### Hours that carry on by themselves

Where the driver's truck sends its position (the tablet, telematics or, failing
those, the driver's own phone), the time since the entry is read from it:

| The truck | Counts as |
| --- | --- |
| Drove, or halted under 30 minutes | Driving |
| Stood 30 minutes or more | On duty, not driving: the 30-minute break is taken |
| Stood 10 hours or more, a pickup or delivery included | A full rest, **as an estimate** |
| Was silent, and next seen in the same place | Parked there all along, unless its odometer turned or a stop far away has a time in between |
| Was silent, and is still, or was next seen elsewhere | Driving, the worst case; 10 hours or more of it: not known (`unusable` is `too_old`) until its next rest or entry |

Nobody is asked to confirm anything. A parked truck does not prove its driver
was off duty, and ten hours waiting for a dock look like a night's sleep, so a
plan that counts on such a rest carries the warning `rest_estimated`; its
verdict is given all the same. A driver who worked through it corrects the
hours, and hours somebody enters always win.

`estimate` in `GET /v1/hos/available` shows the rests counted, and in `parked`
the time a driver may put right: the latest of 10 hours or more, else the
latest of 30 minutes or more (`atStop`: at a pickup or delivery). Send its
`ifOffDuty` or `ifOnDuty` to `POST /v1/hos/hours` with the `driverId`. "On duty"
also takes back every other rest that was only estimated.

It works for a driver alone in the truck, for 7 days after an entry. **Seat
drivers in their trucks** ([drivers-and-assets.md](drivers-and-assets.md)); one
seated in none is followed only during their dispatched trips. Teams stay as entered.
Positions kept less than 7 days (`POSITION_RETENTION_DAYS`) shorten it.

## Planning

`GET /v1/trips/{id}/hours-plan` for a trip, `POST /v1/hos/plan` for stops not
booked yet. Where a plan's figures come from:

- **Miles:** the trip's deadhead miles to the first stop and its loaded miles,
  shared over the legs by distance. With routing on, as it is by default
  ([computed-miles.md](computed-miles.md)), entered loaded miles are shared
  over the legs with freight aboard by their road miles, and empty legs between
  loads take their own. Entered deadhead may then be the run to the first stop
  or all the trip's empty miles: the run is never planned shorter than its own
  road miles, or the deadhead entered if that is less. Finally, miles not entered, or calculated, are the road's leg by leg. With routing
  off, or until it has answered, they are estimated as the straight line
  between facilities plus a fifth (`miles_estimated`).
- **Progress:** under way, from the truck's position of the last two hours:
  within 5 miles of the routed line, the same miles left as the trip's map shows
  (`milesToNextStop`), else a straight line plus a share for bends. With no such position, by the time since the last stop was left, less any rest entered
  (`progress_estimated`; the verdict is then `unknown` at best). A truck inside
  its next stop's geofence is there: no miles left, though the arrival is only
  written after `GEOFENCE_DWELL_SECONDS`. Not while that stop's `geofencePaused` is set.
- **Inspection:** `HOS_PRE_TRIP_MINUTES` before driving, unless the truck is
  already on the road: it has left a stop, or its own positions since dispatch
  show it over a mile on, or the last one at 10 mph or more. After its drivers
  were entered as at rest only later positions count, and the plan then says
  `truck_moved` and is `unknown` at best: enter their hours again. `leaveBy` is
  null once the truck is on the road, or at its first stop. A truck that drove
  to the stop it is at needs none to go on, unless its drivers rest or change
  there, or it has been there 7 hours.
- **Trips before it:** the trips it follows and the one its driver is on are
  planned first, each with its own drivers. When a co-driver or the truck is on
  some other trip, the plan says so (`busy_elsewhere`) and is `unknown`.
- **Time at a stop:** the middle of the facility's latest stops (up to 200) in
  the last year once it has three, else `HOS_SERVICE_MINUTES`. It counts as on
  duty. Time spent waiting for the facility to open is left out.
- **Days:** midnight in the driver's home terminal's time zone, else the
  fleet's.
- **The cycle:** when the 60 or 70 hours run out, hours back at midnight or a
  34-hour restart, whichever is less late.

`verdict` is `on_time` only with usable hours for every driver, known miles
and nothing guessed but a rest while parked (`rest_estimated`); `unknown` is not a yes. `leaveBy` is a late start, to a
quarter of an hour, that still makes every appointment. Now and then a later
one exists, but the one given works.

### Split sleeper berth

The rule (49 CFR 395.1(g)(1)(ii) and (iii)): two rests of at least 2 hours, one
of them at least 7 hours in a row in the sleeper berth, together 10 hours or
more, stand in for 10 hours off. The 11 and the 14 hours are then counted from
the end of the first rest, and the 14 leaves the rests out. A full 10-hour rest
may be the first of the two (FMCSA's question 22, July 2026). The 60 and 70
hours are not changed by a split.

- **Asked for:** `splitSleeper=true` on either plan takes every rest in the
  berth and splits one where that is less late, or done sooner. Time spent off
  duty waiting at a dock counts as a part when it is long enough. The plan tries
  the points where a split could go in turn, not every combination: what it
  gives is within the rule, but now and then a better one exists.
- **Suggested:** left out, a plan rests 10 hours at a time. When that is late and
  a split would make every appointment, `splitSuggestion` gives the rests it
  takes, when it ends and what rest must still follow (`owes`). Never on hours nobody entered.
- **Under way:** a driver whose hours were entered with a `split` is planned with
  one until a full 10 hours off, unless `splitSleeper=false` asks for full rests
  from here; the first part then gives nothing more back.
- **Not wanted:** `splitSleeper=false` for one plan, `HOS_SPLIT_SLEEPER=off` for
  the suggestions, `sleeperBerth: false` for a truck without a berth
  (`no_sleeper_berth` when a split was asked for).

A `split_rest` event is one part of a split. `split_unfinished` warns that the
driving in a plan counts on a rest that must still follow (or that a full rest
off duty was not, its part in the berth missing): without it that driving would
be over the limit. FMCSA's pilot of 6/4 and 5/5 splits is for its
own participants and not planned.

### Facility hours

Where a facility has hours ([facilities.md](facilities.md)), a truck that finds
it closed waits, off duty, until it opens; a long wait counts as rest. A set
appointment made on time is served as booked whatever the hours. Warnings, none
of which changes the verdict:

| Code | Meaning |
| --- | --- |
| `closed_on_arrival` | The truck gets there while it is closed, and waits |
| `outside_hours` | The appointment itself is for when it is closed: check it |
| `closes_before_done` | It closes before the work there is likely done |
| `rebook` | Late, past any [grace](loads-and-customers.md#customers-with-loose-appointments), at a facility that takes trucks by appointment only |

`POST /v1/hos/plan` takes a `facilityId` and `type` (`pickup` or `delivery`) on
each stop, to plan a load not booked yet with that facility's hours and usual
time. That needs `facilities:read`, which drivers don't have.

A driver on a team sees both drivers' hours in the plan of their trip. A trip
finished first that the caller can't read shows only when it ends.

Not worked out: adverse driving conditions, the 16-hour
and short-haul exceptions, personal conveyance, and the rules of Canada,
Mexico, Alaska or Hawaii (`outside_rules`).

Dispatch adds a warning when the hours entered would miss an appointment. It
never refuses a trip for hours.

## Inspecting and fixing

- `GET /v1/hos/hours?driverId=` lists what was entered, by whom (`source`,
  `createdBy`) and when. Rows in `driver_hours` are never changed or deleted.
- A plan warning `truck_moved`: the truck went more than 5 miles since its
  driver was entered as at rest. Enter the hours again.
- A driver shown `moved_since` arrived at a stop after the rest they entered:
  enter their hours again.
- A driver shown `too_old` soon after an entry: their truck was out of sight for
  10 hours or more. It ends with the next rest, or enter their hours.
- A night's rest that was not counted: the truck was moved in between, has been
  silent since (a tablet set to pause off its charger: it counts once the truck
  is heard from again in the same place), or another driver is still seated in
  it or on a trip of it left open.
- A rest counted that was none, such as ten hours of loading: enter the hours,
  or send `ifOnDuty` from `estimate.parked`.
- `restBroken` on a driver, or in the answer to hours just entered: the entry
  repeats the start of an earlier rest, but the driver drove in between. The rest
  counts from the entry's `asOf`. If a later rest began before that, enter the
  hours again with when it did. If they really were off duty all along (personal
  use of the truck, or a shop moved it), enter all three clocks just as their log
  shows them: those of an unbroken rest are believed.
- `estimate` always null: no positions since the entry, a team, the driver still
  at rest as entered, or `HOS_FROM_POSITIONS=off`.
- An entry with a wrong, too late `asOf` counts until a later one is entered.
  `asOf` can't be more than 15 minutes ahead, so entering again fixes it.
- Arrivals that look too late or early everywhere: check
  `HOS_AVERAGE_SPEED_MPH`, then the trip's miles.
