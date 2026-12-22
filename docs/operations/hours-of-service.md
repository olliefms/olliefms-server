# Hours of service planning

The admin and deployer guide to hours available and the trip planner. The
decisions are HS1 to HS13 in the hours of service decisions record.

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
  forms. People get them at their next token.
- **External identity provider:** add the four scopes and grant them as above
  ([identity-providers.md](../identity-providers.md)).
- **Truck devices** keep the scopes they were enrolled with. One enrolled
  before this version must be enrolled again to enter or show hours.
  Whoever enrols one needs the hos scopes too, as an owner or fleet manager
  has.

## Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `HOS_CYCLE` | `70_8` | The on-duty limit: `70_8` (70 hours in 8 days) or `60_7` (60 in 7, for a carrier that does not run every day). |
| `HOS_AVERAGE_SPEED_MPH` | `50` | The speed plans drive at, stops for fuel and traffic included (20 to 75). A request may give its own. |
| `HOS_SERVICE_MINUTES` | `120` | On duty at a pickup or delivery (0 to 1440), until the facility has a usual time of its own. |
| `HOS_PRE_TRIP_MINUTES` | `15` | On duty before the truck first moves in a plan, and before driving after each 10-hour rest (0 to 120). |

Each tenant may set its own ([tenancy.md](tenancy.md)). Nothing here calls an
outside service, runs a job or differs between one instance and several.

## Entering hours

`POST /v1/hos/hours` with what the ELD or log shows: `status`,
`driveMinutes`, `windowMinutes`, `cycleMinutes`, and if known `breakMinutes`,
`restingSince` and `recapMinutes` (what comes back at each coming midnight).
A driver enters their own, a truck device those of a driver seated in it, the
office anyone's. A mistake is corrected by entering the hours again, with the
same or a later `asOf`: the latest `asOf` counts.

`GET /v1/hos/available` shows what is left now:

- entered on duty, the time since counts as driving, the worst case, for up
  to 14 hours;
- entered at rest, the driver counts as resting ever since, for up to 7 days,
  or until a trip stop time shows otherwise. A sleeper on a team keeps their
  rest through the stops made while the other driver was entered as on duty.

After that `now` is empty and `unusable` says why; ask for the hours again.

## Planning

`GET /v1/trips/{id}/hours-plan` for a trip, `POST /v1/hos/plan` for stops not
booked yet. Where a plan's figures come from:

- **Miles:** the trip's deadhead miles to the first stop and its loaded miles,
  shared over the legs by distance. Miles not entered are estimated as the
  straight line between facilities plus a fifth (`miles_estimated`).
- **Progress:** under way, from the truck's position of the last two hours,
  else by the time since the last stop was left, less any rest entered
  (`progress_estimated`; the verdict is then `unknown` at best).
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
and nothing guessed; `unknown` is not a yes. `leaveBy` is a late start, to a
quarter of an hour, that still makes every appointment. Now and then a later
one exists, but the one given works.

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
| `rebook` | Late at a facility that takes trucks by appointment only |

`POST /v1/hos/plan` takes a `facilityId` and `type` (`pickup` or `delivery`) on
each stop, to plan a load not booked yet with that facility's hours and usual
time. That needs `facilities:read`, which drivers don't have.

A driver on a team sees both drivers' hours in the plan of their trip. A trip
finished first that the caller can't read shows only when it ends.

Not worked out: split sleeper berth, adverse driving conditions, the 16-hour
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
- An entry with a wrong, too late `asOf` counts until a later one is entered.
  `asOf` can't be more than 15 minutes ahead, so entering again fixes it.
- Arrivals that look too late or early everywhere: check
  `HOS_AVERAGE_SPEED_MPH`, then the trip's miles.
