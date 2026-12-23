# Driver inspection reports

The admin and deployer guide to pre-trip and post-trip inspection reports
(DVIRs). Why it works this way, and what the federal rules ask:
[design/inspection-reports.md](../design/inspection-reports.md).

## Upgrading

Migration 0093 (`0093_inspection_reports`) adds four tables (`inspection_report`,
`inspection_unit`, `inspection_defect`, `inspection_review`) and an empty
`repeat_of_id` column on `maintenance_defect`. It rewrites no rows and takes a
moment. There is no environment variable, no egress and nothing to run on one
instance only. With an external identity provider nothing changes either: reports use
`maintenance:read:self`, `maintenance:write:self`, `maintenance:read` and
`maintenance:write`.

One change to what you had: a truck or trailer with two unsafe defects now stays
out of service until both are dealt with. Before, the first repair put it back.

## What the driver does

1. The app reads `GET /v1/me/inspections/form`: the truck they are in and its
   trailers, what to go through, the defects already open, the reports to review
   and the words to sign. It keeps that for when there is no signal.
2. Before driving, they review the last report that lists a defect on their truck
   or trailers and sign (`POST /v1/me/inspections/{id}/review`).
3. They inspect, say what is wrong with any item that is not right, say whether
   it is unsafe to drive, type their name and sign
   (`POST /v1/me/inspections`).
4. An unsafe defect takes that truck or trailer out of service at once, and
   dispatch refuses it.

A driver needs a driver profile linked to their sign-in, and must have been
seated in the truck ([drivers and assets](drivers-and-assets.md)). The office
can't sign for a driver. Keep a paper report as a document of type `inspection`
linked to the truck.

## What the office does

- **Alerts.** One notification for each report with something new on it
  (`maintenance.inspection_defects`), to everyone holding `maintenance:read`.
  The defects are also on the [attention list](attention.md).
- **Certify each defect before the unit is driven again.** Either complete the
  work order that names it, which certifies it as repaired, or close it with the
  reason it needs no repair. Your name and the time go on the driver's report, so
  do it only when it is true. See [maintenance](maintenance.md#defects-from-the-road).
- **Read reports** with `GET /v1/maintenance/inspections` (filters `kind`,
  `truckId`, `trailerId`, `driverId`, `withDefects`, `awaitsReview`,
  `from`, `to`), or as a PDF at
  `/v1/maintenance/inspections/{id}/pdf` for an audit.
- **See what still waits for a driver** with `awaitsReview=true`. Only the last
  report that lists a defect on a truck or trailer waits; an older one stops
  waiting when a later one lists a defect, reviewed or not. An archived or
  parked unit waits until somebody drives it. With `trailerId`, only that
  trailer is looked at.
- **A repair that did not hold** comes back as a new defect with `repeatOfId`
  naming the first.

## Choosing what is asked

`PATCH /v1/maintenance/inspections/checklist` (`maintenance:write`; owners, fleet
managers, dispatchers and safety):

| Field | Default | What it does |
|---|---|---|
| `truck`, `trailer` | none | Up to 30 items of your own each, after the standard ones. A list replaces the one before: send an item's `key` to keep it; with other words it is a new item with a new key. `category` is what a defect on it is filed under (`other` when left out) |
| `askPreTrip` | on | Apps ask for a pre-trip report every day |
| `askPostTrip` | on | Apps ask for a post-trip report every day |

The standard items can't be removed. The two switches change only what the apps
ask for: nothing is blocked when a report is missing. Federal rules ask for a
report only when something is wrong, so asking for one every day is your
company's rule. A change is an event (`inspection_checklist.updated`).

**On the truck's tablet** reports are off until you switch `inspections` on, for
every truck or one ([truck tablets](truck-tablets.md)). Nobody signs in to a
tablet: the driver picks their name among those seated in the truck, and the
report says it was signed there (`signature.viaTablet`). Where a firm signature
matters to you, have drivers sign on their own phone.

## Who may do what

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver |
|---|---|---|---|---|---|---|
| Sign and review reports (needs a driver profile too) | yes | yes | yes | no | yes | yes |
| Read every report | yes | yes | yes | no | yes | no |
| Change the checklist, certify defects | yes | yes | yes | no | yes | no |

A driver reads the reports they signed and those on the truck and trailers they
have now, with the photos of their defects.

## How long they are kept

For good: there is no route or job that deletes a report, its reviews or its
defects. Federal rules ask for three months. A driver, truck or trailer named on
a report can be archived, not deleted.

## Looking into it

- **A report arrived long after it was signed.** `inspectedAt` is when the driver
  signed, `receivedAt` when it got here. The phone had no signal in between.
- **A driver's report was refused** with `link-unavailable`: they were not seated
  in that truck, or the trailer was not hooked to it while they were, at any time
  from a day before they signed to two days after. Check the truck's roster and
  hitch history. The refusal names the trailer: the app can send the report
  without it, and the driver tells the office about that trailer. A trailer
  that is out of service can't be hooked, so it can't be on a report either.
- **The same person is asked to sign again.** A repair on that report was
  certified, or reopened and certified again, after they signed
  (`awaitsReview`).
- **The truck is still out of service after a repair.** Another unsafe defect on
  it is open: `GET /v1/maintenance/defects?unsafe=true&unresolved=true&truckId=<id>`.
  The truck's `outOfServiceReason` names the one that holds it.
- **A tablet answers `tablet-feature-off`.** Switch `inspections` on for it.
