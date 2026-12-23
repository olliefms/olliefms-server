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

Migration 0053 (`0053_me_and_defects`) adds driver defect reports: the
`maintenance_defect` and `maintenance_defect_ack` tables, a `defect` link kind
and a `photo` document type. It adds no setting and one notification type,
`maintenance.defect_reported`, and three scopes (below).

Migration 0078 (`0078_maintenance_reading_days`) adds two empty columns to
`maintenance_record`, the day each reading was taken. It rewrites no rows and
takes a moment. A reading entered before it counts from the day its record was
completed, else from when it was started or entered, whichever is earlier.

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
  lower typed reading never moves a reminder back. Each due item shows the
  readings it used in `current`, with the day each was read
  (`odometerReadOn`, `engineHoursReadOn`, in the fleet's time zone): the
  position's day, the expense's `incurredOn`, or for a record the day the
  reading was entered or the day the work was done, whichever is earlier.
  What is left is as of that day, so an old one means the truck has probably
  gone further since.
- **Costs over a period** (`GET /v1/maintenance/costs?from=&to=`): approved
  expenses naming a record, by unit (with a truck's miles over the period
  from its readings, and cost per mile) or by category. Needs `expenses:read`
  as well as `maintenance:read`.

## Defects from the road

- **Reporting.** A driver reports a defect on the truck they are seated in, or
  a trailer hooked to it, with `POST /v1/me/defects` (`truckId` or
  `trailerId`, `category`, `description`, optional `unsafe`, `odometer` and
  photos as `documentIds`: upload them first as documents of type `photo`).
  A truck device does the same for its truck. That is the defect part of a
  driver vehicle inspection report (49 CFR 396.11). The office (holding
  `maintenance:write`) may report on any unit through the same route.
- **Unsafe** defects take the unit out of service at once (reason
  "Defect: <description>") and the office is told urgently
  (`maintenance.defect_reported`, to every `maintenance:read` holder). Every
  defect raises that notice; only the push urgency is fixed at high.
- **Repairing.** Name defects in `defectIds` when opening a maintenance record
  (or `PATCH` them onto one): they become `scheduled`. Completing the record
  resolves them (`repaired`) and puts the unit back in service if a defect
  took it out, unless another unsafe defect on it is still open: then that one
  holds it. On a driver's inspection report this is the carrier's certification
  that the defect was repaired. Cancelling the record, or taking a defect off it, opens the
  defect again.
- **No repair needed.** `POST /v1/maintenance/defects/{id}/close` with a
  `note` records who decided and why (396.11(a)(3)). A scheduled defect is
  closed by its record instead (409 `defect-state`).
- **The next driver.** Open defects show on `GET /v1/me/equipment` to whoever
  drives the unit next, who confirms each with
  `POST /v1/me/defects/{id}/acknowledge` (396.13). Acknowledgements are
  listed on the defect.
- **The office's view**: `GET /v1/maintenance/defects` (filters `status`,
  `unresolved`, `unsafe`, `truckId`, `trailerId`, `maintenanceId`) and
  `GET /v1/maintenance/defects/{id}`. Defects are never deleted.

- **Whole inspection reports**, pre-trip and post-trip, signed by the driver and
  reviewed by the next one: [inspection reports](inspection-reports.md). Their
  defects are these same records (`inspectionIds` names the reports).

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
| Report a defect on own equipment, acknowledge one (`maintenance:write:self`) | yes | yes | yes | no | yes | yes |
| See defects and maintenance due on own equipment (`maintenance:read:self`) | yes | yes | yes | no | yes | yes |
| Close a defect as needing no repair (`maintenance:write`) | yes | yes | yes | no | yes | no |

- Delete only takes a record no expense or document names (409
  `maintenance-in-use`). Records are kept (49 CFR 396.3 asks for a year, and
  six months after the unit leaves); cancel one instead.
- Events `maintenance.created`, `.updated`, `.completed`, `.cancelled`,
  `.reopened`, `.deleted` and `maintenance_program.created`, `.updated` go to
  `maintenance:read` holders; costs in them need `expenses:read`.
- `maintenance:read:self` and `maintenance:write:self` are in the `driver`
  role and the truck device bundle. A truck's tablet has them only while
  `defects` is switched on for it ([truck-tablets.md](truck-tablets.md)). With an external identity provider,
  map the new scopes to your driver role ([identity providers](../identity-providers.md)).
- Events `maintenance_defect.reported`, `.acknowledged`, `.scheduled`,
  `.unscheduled`, `.resolved`, `.reopened` and `.marked_unsafe` go to `maintenance:read`
  holders.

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
  start in the program when `maintenanceId` is null), intervals and `current` readings.
- **The miles left look too high.** Check `current.odometerReadOn`: an old day
  means nothing has reported the odometer since. A position carrying
  `odometerMiles`, or an odometer on a fuel expense, brings it up to date.
- **A reminder did not come.** Check the person holds `maintenance:read` and
  `notifications:read` and has opened the app lately (the audience), that the
  program is not archived, and the tenant setting `maintenance_scan` (today's
  date once the day's scan ran). A service is raised once per state from each
  last-done record (dedupe key `maintenance.due:<unit>:<service>:<basis>:<state>`).
- **A unit stayed out of service.** The record releases it only if the unit's
  `outOfServiceAt` is still the moment the record set it. If someone changed
  it, clear it on the truck or trailer (`PATCH /v1/trucks/{id}`
  `{outOfService: false}`).
- **A unit is out of service for a defect.** `GET /v1/maintenance/defects?unsafe=true&unresolved=true`
  lists them; repair it through a record, or close it with a note.
- **Costs look wrong.** Only approved expenses count in the totals; voided
  ones count nowhere. `GET /v1/expenses?maintenanceId=<id>` lists every
  expense naming a record.
