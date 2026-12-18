# Maintenance

The admin and deployer guide to truck and trailer maintenance: work orders,
preventive maintenance programs, what is due, and what maintenance costs.
The decisions behind it are MA1 to MA10 in the maintenance and `me`
decisions doc (approved by Jim on 2026-12-18).

Upgrading runs migration 0052 (`0052_maintenance`), which adds four tables
(`maintenance_record`, `maintenance_program`, `maintenance_service`,
`maintenance_assignment`), a `maintenance_id` column on `expense` and a
`maintenance` link kind on `document_link`. Nothing needs backfilling. It adds
three settings (below) and one notification type, `maintenance.due`.

## What there is

- **Records** (`/v1/maintenance`) are work orders on exactly one truck or one
  trailer, which never changes. Each has a `category` (`preventive_maintenance`,
  `inspection`, `oil_change`, `tires`, `brakes`, `engine`, `electrical`,
  `body`, `reefer`, `recall`, `repair`, `other`), a description, and
  optionally a three-digit VMRS system code (`systemCode`, such as `013` for
  brakes), a vendor and its facility, the shop's work order number, the
  odometer and engine hours, the day it is booked for, documents, and the
  program service it does.
- **Status** is worked out from the dates, never stored: `open`, then
  `in_progress` once `startedAt` is set, then `completed` (`completed.on`) or
  `cancelled` (with a reason). A completed or cancelled record can be
  reopened.
- **Work already done** is recorded in one step with `complete` on create.
- **Out of service.** `outOfService: true` on a record takes the unit out of
  service (`outOfServiceReason` "Maintenance: <description>"), and completing
  or cancelling the record puts it back, unless someone changed the unit's
  flag in between: then the office's own reason stays. Dispatch refuses an
  out-of-service truck or trailer as before.
- **Annual inspections** (49 CFR 396.17): a record in the `inspection`
  category with `annualInspection: true`. Completing it moves the unit's
  `inspectionDueOn` to a year after `completed.on` (or `nextInspectionDueOn`),
  so the compliance reminders and the dispatch check follow.
- **Costs are expenses.** A record holds no money. An expense names it with
  `maintenanceId` (one record can have several: parts, labour, tow), must be
  on the record's truck or trailer (filled in when left out), and the record
  shows `costs`: approved and waiting totals and the expense ids. Linking or
  unlinking an approved expense does not send it back for review.
- **Programs** (`/v1/maintenance/programs`) are named lists of services for
  trucks or for trailers, each due every so many miles, engine hours or days
  (any mix; whichever comes first). One program applies to many units; a
  unit can override a service's interval for itself. A unit is counted from
  its `startedOn` (and `startOdometer`, `startEngineHours`) until a completed
  record names the service (`serviceId`); then from that record. Archiving a
  program stops its reminders; programs are never deleted.
- **What is due** (`GET /v1/maintenance/due`): every service on every unit
  in an active program, with when it was last done, when it falls due, how
  far off that is, and any open record already booked for it. `due_soon` is
  within `MAINTENANCE_DUE_SOON_DAYS`, `_MILES` or `_ENGINE_HOURS`; `overdue` is
  past any interval. A miles or engine-hours service with no reading yet says
  `needsReading`.
- **Readings.** A truck's odometer is the highest of its latest position
  (`odometerMiles` from telematics), its maintenance records and its
  expenses. Engine hours come from records only. Odometers only go up, so a
  lower typed reading never moves a reminder back.
- **Costs over a period** (`GET /v1/maintenance/costs?from=&to=`): approved
  expenses naming a record, by unit (with a truck's miles over the period
  from its readings, and cost per mile) or by category. Needs `expenses:read`
  as well as `maintenance:read`.

## Reminders and dispatch

- The hourly `compliance.scan` job also raises `maintenance.due`, once a day
  per tenant from 06:00 in the default terminal's time zone, for each service
  that is due soon or overdue: once when it becomes due soon and once when it
  becomes overdue, until a record completes it. It goes to everyone holding
  `maintenance:read` (owner, fleet manager, dispatcher, safety), never to
  drivers or truck devices. The last day scanned is the tenant setting
  `maintenance_scan`.
- Dispatching a trip whose truck or trailers have an overdue service adds a
  warning (`Truck 101: Oil change is overdue`) to the answer. It never blocks:
  only out of service blocks.

## Who may do what

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver |
|---|---|---|---|---|---|---|
| Read records, programs, what is due (`maintenance:read`) | yes | yes | yes | no | yes | no |
| Open, work, complete, cancel records; manage programs (`maintenance:write`) | yes | yes | yes | no | yes | no |
| Delete a record entered by mistake (`maintenance:delete`) | yes | yes | no | no | no | no |
| See a record's costs and the cost totals (`expenses:read` too) | yes | yes | yes | no | no | no |
| Link an expense to a record (`expenses:write`) | yes | yes | yes | no | no | no |

- Delete only takes a record no expense or document names (409
  `maintenance-in-use`). Records are kept (49 CFR 396.3 asks for a year, and
  six months after the unit leaves); cancel one instead.
- Events `maintenance.created`, `.updated`, `.completed`, `.cancelled`,
  `.reopened`, `.deleted` and `maintenance_program.created`, `.updated` go to
  `maintenance:read` holders; costs in them need `expenses:read`.
- Drivers reporting defects from the road come with the next change (the
  `me` endpoints).

## Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `MAINTENANCE_DUE_SOON_DAYS` | `14` | A service is due soon this many days before its date (0 to 365). |
| `MAINTENANCE_DUE_SOON_MILES` | `1000` | ... this many miles before its mileage (0 to 100000). |
| `MAINTENANCE_DUE_SOON_ENGINE_HOURS` | `50` | ... this many engine hours before its hours (0 to 10000). |

They are the instance's values; a tenant may set its own with
`olliefms tenant settings set` ([tenancy](tenancy.md#settings-per-tenant)).
Every instance uses a change within ten seconds. No egress, nothing to run on
one instance only: the scan is part of the existing `compliance.scan` job.

## Looking into it

- **"Why is this due?"** `GET /v1/maintenance/due?unit=<id>&state=ok` shows
  every service on the unit with its `lastDone` (the record, or the unit's
  start in the program when `maintenanceId` is null), intervals and readings.
- **A reminder did not come.** Check the person holds `maintenance:read` and
  `notifications:read` and has opened the app lately (the audience), that the
  program is not archived, and the tenant setting `maintenance_scan` (today's
  date once the day's scan ran). A service is raised once per state from each
  last-done record (dedupe key `maintenance.due:<unit>:<service>:<basis>:<state>`).
- **A unit stayed out of service.** The record releases it only if the unit's
  `outOfServiceAt` is still the moment the record set it. If someone changed
  it, clear it on the truck or trailer (`PATCH /v1/trucks/{id}`
  `{outOfService: false}`).
- **Costs look wrong.** Only approved expenses count in the totals; voided
  ones count nowhere. `GET /v1/expenses?maintenanceId=<id>` lists every
  expense naming a record.
