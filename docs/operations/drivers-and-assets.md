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
  out-of-service flag.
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

## Setting up

1. Create at least one terminal first (`POST /v1/terminals`). The first one is
   the default, and drivers, trucks and trailers created without a
   `terminalId` are based there. Without any terminal they are based nowhere
   until one is set.
2. Set each terminal's default pay rates (`payRates` on the terminal; needs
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
| `name`, `terminalId`, `principalId`, `notes` | the fleet |
| `licenseNumber`, `licenseState`, `licenseExpiresOn` | the fleet |
| `cdlClass` (A, B or C), `cdlEndorsements` (H, N, P, S, T, X) | the fleet |
| `medicalCardExpiresOn`, `hiredOn`, `dateOfBirth` | the fleet |
| `payRates` | the fleet, with `pay:write` |

`dateOfBirth` and `licenseNumber` identify the person, so they are shown only
to callers holding `compliance:read` (owners, fleet managers and dispatchers in
the built-in roles) and to the driver on their own profile. Anyone else with
`drivers:read`, such as a dispatch board's service account, gets driver
answers without those two fields. Grant `compliance:read` to a service account
or external role only if it needs them. Setting them still needs only
`drivers:write`; the answer to that write leaves them out for a caller without
`compliance:read`.

"The fleet" means anyone with `drivers:write`: owners, fleet managers and
dispatchers. A driver changes their own fields through `PATCH /v1/me/driver`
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

A terminal's rates are the defaults for drivers based there. A driver's own rate
replaces the terminal's for that one field only; a rate left null on the driver
falls back to the terminal. A trip can override both (R22,
`docs/operations/trips.md`). A rate that is
null on the trip, the driver and the terminal is unset, and pay for it cannot be
worked out, so set every rate on every terminal that has drivers.

Who sees them: callers holding `pay:read` (owners and fleet managers). For
anyone else, a driver or terminal answer leaves `payRates` out entirely.
Setting any rate needs `pay:write` as well as the record's own write scope
(403 `insufficient_scope` otherwise). Events name `payRates` as changed to
every reader; their old and new rates (`payload.before`, `payload.after`) are
answered by `GET /v1/events` only to callers holding `pay:read`. The journal
itself stores them, so anyone with database access sees them.

## Day to day

- **Out of service**: `PATCH` a truck or trailer with `outOfService: true` and
  an optional `outOfServiceReason`; `false` puts it back and clears the reason.
  `GET /v1/trucks?outOfService=true` lists them.
- **Someone leaves**: take them off their truck's roster, then archive the
  driver (`archived: true`). A seated driver cannot be archived (409
  `driver-in-use`). An archived driver's account no longer reaches the
  driver's records under `:self` scopes; restoring the driver restores that.
  Archiving does not disable the account: it can still sign in and sees its
  own notifications. Disable it as well (`olliefms user disable <user>`, or
  `POST /v1/principals/{id}/disable` with the driver's `principalId`, which
  needs `users:write`), and enable it again if the driver comes back.
- **A unit is sold or scrapped**: clear its roster and trailers and revoke its
  devices (a truck), or drop it from its truck (a trailer), then archive it.
  One in use is 409 `asset-in-use`.
- **A record made by mistake**: `DELETE` works (`drivers:delete` or
  `assets:delete`, owners and fleet managers) only while it has no history: no
  seat, no hitch, no device (even a revoked one) and, later, no trip. Otherwise 409
  `driver-in-use` or `asset-in-use`: archive it instead.
- **Retiring a terminal**: move or archive the drivers, trucks and trailers
  based there first; otherwise 409 `terminal-in-use`.

## Truck devices

A truck device's `GET /v1/me` lists the drivers seated in its truck now.
Actions a device posts in later releases are credited to the drivers seated at
that moment, from the seat history, so a roster change never rewrites who did
what.

Enrolment (`POST /v1/devices`) needs the id of a truck that exists and is not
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
`dropped_at`, `position`). Rows with a null end are current. Change seats and
hitches only through the API, which keeps the one-truck-per-driver and
one-truck-per-trailer rules and writes the events.
