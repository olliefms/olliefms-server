# Drivers, trucks and trailers: setting up and running

For whoever sets up and administers an olliefms server. The rules are in
`docs/STATE_MACHINES.md` (sections 22 to 24); the API is in `src/llms.txt` and
`openapi.json`.

## What there is

- **Drivers** (`/v1/drivers`): the people who drive. Each has a home terminal,
  contact and licence details, optional pay rates of their own, and optionally
  a link to their user account.
- **Trucks** and **trailers** (`/v1/trucks`, `/v1/trailers`): the equipment,
  each with a unit number, a home terminal, identification (VIN, plate) and an
  out-of-service flag. A truck may say whether it has a sleeper berth
  (`sleeperBerth`; null when not known), which hours of service plans use
  ([hours-of-service.md](hours-of-service.md#split-sleeper-berth)). A truck's unit number is unique among active trucks; a
  trailer's among active trailers of the same owner (since migration 0054), so
  your trailer 1234 and a Landstar trailer 1234 can both be on record. Your own
  trailers (`ownership: fleet`) share one set of numbers whatever `ownerName`
  says; another owner's are told apart by `ownerName`, case ignored.
- **Seats**: who is seated in which truck. A truck seats nobody, one driver, or
  a team of two, and a driver sits in one truck at a time.
- **Hitches**: which trailers a truck pulls, front to back, up to three.

Nothing records whether a driver or truck is "available" or "dispatched". Trips
(a later release) will say that, so it can never disagree with them.

## Settings and upgrade

This feature adds no environment variable and needs nothing installed. Its
tables come with migration 0033, which also adds five nullable pay-rate columns
to `terminal`. Drivers holding the built-in `driver` role already have
`me:read` and `me:write`, so they can use their own profile with no change to
their accounts. The migration only adds; existing terminals keep working with no
pay rates set. Stop servers running the older version before migrating, as
usual.

Migration 0034 makes each device's `truckId` point at a real truck. Devices
enrolled before it could name any id, so for each truck id that no truck has,
the migration makes a stand-in truck with unit number `unknown-<id>` and a note
saying so: active while one of its devices is not revoked, archived otherwise.
No device is changed or lost. After upgrading, look for them with
`GET /v1/trucks?q=unknown-&archived=any`: give each active one its real unit
number and details, or revoke its devices and archive it. It adds no setting.

Migration 0039 adds, all nullable or with a default, so it only adds:
`classification` (default `company`) and `terminated_on` on `driver`;
`ownership` (default `fleet`), `owner_name`, `inspection_due_on` and
`registration_expires_on` on `truck`; the two dates on `trailer`; and
`dropped_facility_id` on `trailer_hitch`. Existing drivers become company
drivers and existing trucks fleet-owned: correct owner-operators and leased
trucks after upgrading (`GET /v1/drivers`, `PATCH` each). It adds no
environment variable. It also adds two built-in roles, `billing` and `safety`
(see Roles), which no existing account holds until you give it to them. With an
external identity provider, add the two roles there if you want them; nothing
changes for accounts that do not hold them.

Migration 0053 adds, all nullable or with a default: the driver's emergency
contact and mailing address columns on `driver`; `added_by` and
`needs_review` (default false) on `trailer`; and `time_zone`,
`distance_unit` and `language` on `principal` (a person's preferences, set
with `PATCH /v1/me`). It adds no environment variable. It adds the
`assets:write:self` scope (drivers hooking trailers, below) to the `driver`
role and the truck device bundle. Since migration 0088 a tablet has it while
`trailers` is on for its truck ([truck-tablets.md](truck-tablets.md)).

## Roles

| Role | Can do here |
|---|---|
| `owner`, `fleet_manager` | Everything, including deleting records with no history and pay rates |
| `dispatcher` | Read and change drivers, trucks, trailers, rosters and hitches, compliance dates included |
| `safety` | The same as a dispatcher here, plus `compliance:read` and `compliance:write`; no loads, rates or pay |
| `billing` | Nothing here: billing reads loads, invoices and keeps customers |
| `driver` | Their own profile (`/v1/me/driver`) only |

Give `olliefms user add --role safety` (or `user role add <user> safety`) to
whoever keeps driver files and equipment paperwork, and `billing` to whoever
invoices. Both are narrower than `dispatcher`, so an owner or fleet manager can
create and change them.

## Setting up

1. Create at least one terminal first (`POST /v1/terminals`). The first one is
   the default, and drivers, trucks and trailers created without a
   `terminalId` are based there. Without any terminal they are based nowhere
   until one is set.
2. Set pay rates in the company's pay plan ([pay-plans.md](pay-plans.md); needs
   `pay:write`, which owners and fleet managers have).
3. Create drivers, trucks and trailers. Unit numbers are unique among active
   trucks (and, separately, among active trailers), ignoring case, so a number
   can be reused once the old unit is archived.
4. Link each driver who signs in to their user account: create the account
   (`olliefms user create` or the admin API), then set the driver's
   `principalId` to the account's principal id (`olliefms principal list`, or
   `GET /v1/principals`). Only a user's principal can be linked, and only to
   one driver. The link is what lets a driver see and update their own
   profile now, and their own trips later.
5. Seat drivers in trucks (`PUT /v1/trucks/{id}/roster` with `driverIds`) and
   hook trailers (`PUT /v1/trucks/{id}/trailers` with `trailerIds`, front to
   back). Each call sets the whole list. A driver or trailer already in
   another truck moves to this one, and both trucks get a `truck.updated`
   event.

## Driver profile fields

Who may change each field of a driver profile:

| Field | Changed by |
|---|---|
| `phone`, `email` | the driver, or the fleet |
| `hasPet`, `smokes` (the driver's declarations) | the driver, or the fleet |
| `emergencyContact` (`name`, `phone`, `relationship`), `mailingAddress` (`line1`, `line2`, `city`, `state`, `postalCode`, `country`, US when left out) | the driver, or the fleet |
| `name`, `terminalId`, `principalId`, `notes` | the fleet |
| `licenseNumber`, `licenseState`, `licenseExpiresOn` | the fleet |
| `cdlClass` (A, B or C), `cdlEndorsements` (H, N, P, S, T, X) | the fleet |
| `medicalCardExpiresOn`, `hiredOn`, `dateOfBirth` | the fleet |
| `classification` (company, owner_operator, lease_purchase), `terminatedOn` | the fleet |
| `payRates` | the fleet, with `pay:write` |

`dateOfBirth` and `licenseNumber` identify the person, so they are shown only
to callers holding `compliance:read` (owners, fleet managers, dispatchers and
safety in the built-in roles) and to the driver on their own profile. Anyone else with
`drivers:read`, such as a dispatch board's service account, gets driver
answers without those two fields. Grant `compliance:read` to a service account
or external role only if it needs them. Setting them still needs only
`drivers:write`; the answer to that write leaves them out for a caller without
`compliance:read`.

"The fleet" means anyone with `drivers:write`: owners, fleet managers,
dispatchers and safety. A driver changes their own fields through `PATCH /v1/me/driver`
while signed in with the account linked to their profile (setting up, step 4);
a driver who is not linked, or whose profile is archived, gets 404 there.
`GET /v1/me/driver` shows the driver their profile and lists the fields they
may change in `editableFields`. The fleet sees the profile through
`/v1/drivers` as before; drivers cannot read other drivers.

`hasPet` and `smokes` start empty (null, not declared) and record what the
driver says; `declaredAt` shows when either last changed. Nothing in olliefms
acts on them: they are there for your own truck assignment decisions.

Which fields are driver-editable is fixed in the code
(`DRIVER_EDITABLE_FIELDS` in `src/drivers/editable.ts`), not a setting. A
change to it is a code change and shows in the API description.

## Pay rates

The rates are: pay per loaded mile, per empty (deadhead) mile, per service stop
beyond the first two of a trip, per hour of detention, the free minutes at
a stop before detention starts, the minutes a truck may be late for its
appointment and still earn detention there (`lateGraceMinutes`), and a flat
amount for a trip cancelled as a TONU (`tonuPay`). The last two came with R22
and are null on existing terminals and drivers until set. Money keeps up to four decimal places exactly
(0.525 a mile is stored as 0.5250).

How a driver is paid is a rate too, `payMethod`: `per_mile` (the default when
not set), `percent` (with `revenuePercent`, `fuelSurchargePercent` and
`accessorialPercent`, each 0 to 100), `hourly` (with `hourlyRate`) or `flat`
(with `flatPerTrip`). Set it on the terminal for everyone based there, or on a
driver: an owner-operator on 75% of linehaul and 100% of fuel surcharge, a
local driver by the hour. What each method pays is in
`docs/operations/trips.md` ("Pay methods").

A pay plan's rates ([pay-plans.md](pay-plans.md)) are the defaults for the drivers
on it, or, in a company with no plans yet, a terminal's for drivers based there. A driver's own rate
replaces the plan's for that one field only; a rate left null on the driver
falls back to the plan. A trip can override both (R22,
`docs/operations/trips.md`). A rate that is
null on the trip, the driver and the plan is unset, and pay for it cannot be
worked out, so set every rate on every plan that pays drivers.

Who sees them: callers holding `pay:read` (owners and fleet managers). For
anyone else, a driver or terminal answer leaves `payRates` out entirely.
Setting any rate needs `pay:write` as well as the record's own write scope
(403 `insufficient_scope` otherwise). Events name `payRates` as changed to
every reader; their old and new rates (`payload.before`, `payload.after`) are
answered by `GET /v1/events` only to callers holding `pay:read`. The journal
itself stores them, so anyone with database access sees them.

## Classification and ownership

A driver's `classification` says how they work for the fleet: `company`
(an employee), `owner_operator` (drives their own truck under your authority)
or `lease_purchase` (drives a truck they are buying from you). A truck's
`ownership` is `fleet`, `leased` (from a leasing company) or `owner_operator`,
with `ownerName` for whose it is. Today both are records and list filters
(`?classification=`, `?ownership=`). The pay method (above) is set on its own,
not derived from the classification: an owner-operator is often paid by
percent, but not always. Settlements read the classification: a chargeback to
an owner-operator or lease-purchase driver needs its paper, and their unpaid
statements raise `settlement.pay_due` ([settlements](settlements.md)).

A driver an owner-operator hired can be paid through them:
`settlesThroughDriverId` (needs `pay:write`, shown with `pay:read`) names the
owner-operator, and the hired driver's pay goes on that driver's settlement
statement ([settlements](settlements.md#hired-drivers-settling-through-an-owner-operator)).

## Compliance dates

- **Drivers**: `licenseExpiresOn`, `medicalCardExpiresOn`, and `terminatedOn`,
  the last day of employment. Termination is kept apart from archiving: 49 CFR
  391.51 keeps a driver's qualification file three years after employment
  ends, so keep the record, with its date, rather than deleting it. From that
  date (in the company's time zone) the driver cannot be seated in a
  truck or put on a trip (409 `driver-unavailable`), and it cannot be set to today or earlier
  while they are seated (409 `driver-in-use`); a future date (notice) can.
  They stay seated past a future date until someone takes them off: nothing
  unseats them automatically. Clearing the date (a rehire) lets them be seated
  again. `terminatedOn` is never before `hiredOn` (400).
- **Trucks and trailers**: `inspectionDueOn` (the annual inspection, 49 CFR
  396.17) and `registrationExpiresOn`. `GET /v1/trucks?complianceDueBy=2027-01-31`
  (and the same on trailers) lists units with either falling on or before that
  date; run it monthly. Nothing refuses dispatching an overdue unit yet:
  warnings at dispatch and expiry notifications come with R25.

## Day to day

- **Out of service**: `PATCH` a truck or trailer with `outOfService: true` and
  an optional `outOfServiceReason`; `false` puts it back and clears the reason.
  `GET /v1/trucks?outOfService=true` lists them.
- **Someone leaves**: take them off their truck's roster, set their
  `terminatedOn`, then archive the driver (`archived: true`). A seated driver cannot be archived (409
  `driver-in-use`). An archived driver's account no longer reaches the
  driver's records under `:self` scopes; restoring the driver restores that.
  Archiving does not disable the account: it can still sign in and sees its
  own notifications. Disable it as well (`olliefms user disable <user>`, or
  `POST /v1/principals/{id}/disable` with the driver's `principalId`, which
  needs `users:write`), and enable it again if the driver comes back.
- **A unit is sold or scrapped**: clear its roster and trailers and revoke its
  devices (a truck), or drop it from its truck (a trailer), then archive it.
  One in use is 409 `asset-in-use`.
- **A trailer left somewhere**: when dropping it (leaving it out of
  `PUT /v1/trucks/{id}/trailers`), give `dropFacilityId`, an active facility.
  The trailer then shows `droppedAt`, `droppedFacilityId` and, to a caller with
  `facilities:read`, `droppedFacility` (name, city and state) until it is hooked
  again, and `GET /v1/trailers?droppedFacilityId=<id>` lists every trailer
  sitting there. A trailer moved straight to another truck is not a drop and
  records no facility.
- **A change entered late**: both roster calls take `effectiveAt`, the time
  the change really happened, up to 7 days back. Device actions since then are
  credited to the drivers seated from that time. It is refused (409
  `roster-history-conflict`) when it is before a change already recorded for
  that truck or any driver or trailer it names, since that would put a driver
  in two trucks at once; enter changes in the order they happened. A time in
  the future is 400. The 7 days are fixed in the code (`MAX_BACKDATE_DAYS` in
  `src/assets/store.ts`), not a setting.
- **A record made by mistake**: `DELETE` works (`drivers:delete` or
  `assets:delete`, owners and fleet managers) only while it has no history: no
  seat, no hitch, no device (even a revoked one) and, later, no trip. Otherwise 409
  `driver-in-use` or `asset-in-use`: archive it instead.
- **Grouping by who runs together**: put them in a [fleet](fleets.md). It is
  apart from the terminal, and optional.
- **Retiring a terminal**: move or archive the drivers, trucks and trailers
  based there first; otherwise 409 `terminal-in-use`.

## Drivers hooking trailers

Since migration 0053 a driver (and a truck device) hooks and drops trailers on
their own truck, as v2's driver portal allowed. Seats stay the office's.

- `GET /v1/me/equipment` shows the truck the driver is seated in (a device:
  its truck), its trailers front to back, open defects and maintenance due. No
  costs, owners or pay rates.
- `GET /v1/me/equipment/trailers/available?unit=` finds trailers to hook: the
  fleet's own not hooked to a truck, and other owners' trailers recorded
  before, with where each was last dropped.
- `PUT /v1/me/equipment/trailers` sets the whole list, by `trailerId` or by
  `unitNumber` (with `ownerName` for another owner's trailer), and
  `dropFacilityId` for where the ones taken off were left. It writes the same
  hitch history as `PUT /v1/trucks/{id}/trailers`, credited to the driver, and
  the truck's trips take the new trailers
  ([which ones](trips.md#a-trips-trailers)).
- **A trailer nobody recorded** (a Landstar BCO hooking a Landstar trailer) is
  added on the spot when the driver gives `ownerName`, `ownership` (`carrier`,
  `customer` or `other`; never `fleet`) and `type`, plus the plate if they
  have it. It is marked `needsReview: true` with `addedBy`, and the office is
  told (`trailer.added_by_driver`). Check it and `PATCH /v1/trailers/{id}`
  with `needsReview: false`; a mistyped duplicate is archived. The same unit
  number and owner again is the same trailer; the same number under another
  owner is another trailer (since migration 0054). A bare `unitNumber` with no
  `ownerName` means the fleet's own by that number, else the only trailer
  recorded by it; when several owners have one, the driver is asked to name
  the owner (400 `validation`).
- **A trailer the records place on another truck** is hooked anyway (records
  lag the yard): that truck's hitch ends and dispatch is told
  (`trailer.moved_by_driver`). An archived trailer is refused, and so is
  hooking one that is out of service (409 `asset-unavailable`). One that goes
  out of service while hooked may stay in the list, so the driver can still
  drop or hook the others. A trailer on another truck's trip under
  way is refused too (409 `on-another-trip`) when this truck has one: that trip
  has to let go of it first.
- It needs `assets:write:self`, in the `driver` role and the truck device
  bundle. A tablet has it while `trailers` is on for its truck
  ([truck-tablets.md](truck-tablets.md)).

## Truck devices

A truck device's `GET /v1/me` lists the drivers seated in its truck now.
Actions a device posts in later releases are credited to the drivers seated at
that moment, from the seat history, so a roster change never rewrites who did
what.

What a tablet may do and how to pair one: [truck-tablets.md](truck-tablets.md).
Enrolment (`POST /v1/devices`, or a pairing code) needs the id of a truck that exists and is not
archived; otherwise it is 409 `asset-unavailable` and nothing is written. A
truck that is out of service can still get a device. While a truck has a
device that is not revoked it cannot be archived (409 `asset-in-use`): revoke
the device first (`POST /v1/devices/{id}/revoke` or `olliefms device revoke`).
A device whose principal is only disabled still counts, since it can be enabled
again.

## Looking at the data

The history is in two tables. Who has sat in a truck, newest first:

```sql
select d.name, s.seated_at, s.unseated_at
from truck_seat s join driver d on d.id = s.driver_id
where s.truck_id = '<truck id>'
order by s.seated_at desc;
```

What a truck has pulled: the same over `trailer_hitch` (`hooked_at`,
`dropped_at`, `position`, `dropped_facility_id`). Rows with a null end are current. Change seats and
hitches only through the API, which keeps the one-truck-per-driver and
one-truck-per-trailer rules and writes the events.
