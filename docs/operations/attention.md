# What needs attention

The admin and deployer guide to `GET /v1/attention` and
`GET /v1/attention/counts`: the list an app opens each section on, and the
numbers on its menu.

Nothing is stored and no job runs. Each call works the list out from the
records as they are, so an item goes by itself when its cause does: the trip
arrives, the paper is renewed, the invoice is paid. There is nothing to turn
on. Only the notification for a quiet tablet, `tablet.silent`, comes from a job.
Migration 0075 adds one index on positions, for a truck's latest odometer
reading; on a server with many millions of positions it can take a minute, and
positions wait while it is built.

## Who sees what

An item reaches a person who may read what it speaks of **and** could call at
least one operation that puts it right. It lists those operations and leaves
out the ones that person may not call. The server can still refuse one for the
record's own state, such as a dispatch while a paper has lapsed. Roles are never looked at, so a custom
role or an external identity provider's scopes work the same way.

A driver or a truck's device with only `:self` scopes gets its own trips and
no other section. A load's or invoice's amounts are shown only with `rates:read` (an expense's, statement's, bonus's and bill's are part of what they are), promised and
follow-up days only with `revenue-settlements:read`, and trip items never
carry money. When a silent trip last reported is shown only with
`positions:read`, `check-calls:read` and `hos:read`, and a missing paper that
shows money (a rate confirmation) only with `rates:read`. How a silent truck's
tablet was when last heard is shown only with `devices:read`.

## What is listed

| Kind | When | How urgent |
| --- | --- | --- |
| `trip_late` | An appointment has passed with no arrival, or the ETA is late by `RUNNING_LATE_NOTIFY_MINUTES` or finds the facility closed (either way also for a trip not dispatched yet); or driving from now can't make it by the hours entered; or even a fully rested driver couldn't ([below](#late-even-if-fully-rested)) | now; by the plan alone, or for a fully rested driver, before dispatch, today unless due within four hours |
| `trip_hours_short` | The drivers' hours, as entered, force a stop that makes the trip late. Only when every driver on it has usable hours | now once dispatched, else today |
| `trip_silent` | Under way, not at a stop, and no position, check call, hours entry or stop time for `ATTENTION_SILENT_MINUTES`. A driver alone who was entered as off duty or in the sleeper gets ten hours first, and a truck whose tablet reports less often off its charger gets at least an hour ([truck-tablets.md](truck-tablets.md)) | today; now when the next stop is due within four hours, or after twice as long |
| `trip_unassigned` | Its first appointment is within `ATTENTION_PICKUP_HOURS` and it has no truck or no driver | by the time left |
| `trip_held` | At a pickup, delivery or other service stop for `ATTENTION_FREE_MINUTES`, counted from the appointment when the truck came early | now |
| `trip_unconfirmed` | A trip changed, was taken back, cancelled or given to someone else, and a driver has not confirmed it for ten minutes. Only for a driver who used their own sign-in in the last 30 days ([trips.md](trips.md#changes-a-driver-has-to-confirm)) | now when the trip is no longer theirs or the next stop is due within four hours; else today |
| `trip_dispatch_due` | It has its truck and driver, both free, its next stop is due within four hours, and it is not dispatched. Left out for whoever is given another item saying how the trip goes; `trip_unconfirmed` does not | now |
| `trip_miles_missing` | Delivered more than an hour ago, within the last 182 days, with no loaded or no empty miles, which revenue per mile, fuel tax and bonuses need. The newest 500, and none that an approved pay statement counts, since its miles can't change; nor a closed relay leg's loaded miles once a statement paid another leg a percentage of the load | soon |
| `tablet_silent` | A truck's tablet has stopped calling the server: after `ATTENTION_SILENT_MINUTES` (at least an hour) when its truck has a trip and it last had power, twelve hours when it did not, three days with no trip ([all the cases](truck-tablets.md#a-tablet-that-goes-quiet)). Left out for whoever is given the same trip's `trip_silent` | today at work, soon with no trip |
| `load_uncovered` | A stop of a load not delivered is due within `ATTENTION_PICKUP_HOURS` and no trip makes it: usually the pickup, or a later leg nobody planned | by the time left |
| `load_papers_missing` | Delivered, and a document its customer requires is not there | today |
| `load_rate_missing` | Delivered with no revenue entered, a TONU with no fee, or an administrative load with no lines: it can't be billed, and nobody would be told | today |
| `load_ready_to_invoice` | Delivered (or a TONU or administrative load) with revenue and its papers | today |
| `invoice_overdue` | Past due with nothing paid | today; now from 30 days, or when a promise or follow-up day has come |
| `invoice_short_paid` | Paid in part, due or not | as above |
| `load_not_on_statement` | Delivered 15 days ago or more for a carrier whose statements are recorded, and on none of them, nor paid otherwise ([carrier-statements.md](carrier-statements.md)) | today |
| `maintenance_overdue` | A service is overdue | now; today when the work is already booked |
| `maintenance_due_soon` | A service is due soon ([maintenance.md](maintenance.md)) and not booked | soon |
| `defect_open` | A reported defect nobody has taken up | now when unsafe, else today |
| `compliance_expired`, `compliance_expiring` | A licence, medical card, inspection, registration, permit, filing or policy has run out, or will within the longest of `COMPLIANCE_NOTICE_DAYS` | now from the last day, today within a week, else soon |
| `ifta_return_due` | A fuel tax return is due and not filed, for each such quarter since the IFTA profile was made (two years back at most) | now when late, today within three days, else soon |
| `expense_to_review` | An expense is submitted and nobody has approved or rejected it, also one sent back for review. For whoever holds `expenses:review` and `expenses:read`. The 1,000 that have waited longest | today |
| `settlement_to_approve` | A driver's pay statement is a draft, whatever still keeps it from being approved | now past its pay date, today on it, else soon |
| `settlement_to_pay` | A statement is approved, not marked as paid, and its pay date has come | today; now once that has passed |
| `bonus_to_review` | Each bonus the review of bonuses asks about ([bonuses.md](bonuses.md)): to decide, short of something, or changed since it was decided (then to keep or undo). A decision or a changed program shows at once, a changed trip or record within ten minutes or so | today |
| `invoice_unsent` | An invoice was never sent, or the email failed and none went after it. Not one that is paid in part, past due (`invoice_overdue`) or a factor's, nor one for a customer whose delivery method is `none` | today |
| `bill_due` | A vendor's bill is due within a week and not paid in full | now when late, today on the day, else soon |
| `bank_lines_to_match` | A bank account has lines neither matched nor ignored. One item an account, with how many | today |
| `trailer_to_check` | A driver added the trailer and the office has not checked it | soon |
| `tip_to_review` | A tip about a facility is disputed, outdated, or a hazard nobody checked. At most 200 | soon |

"By the time left" is now within four hours, today before midnight where the
fleet is, and soon after that.

A stop within its customer's, load's or its own [grace](loads-and-customers.md#customers-with-loose-appointments)
is not late, and `minutesLate` counts from the appointment.

### Late even if fully rested

A trip is listed as `trip_late`, with `basis` `best_case`, when no driver could
get there on time, whether or not anybody entered hours, and also with hours of service switched off. It is free in the open core
and needs no setting. Only what is certain is listed, so every doubt goes in
the trip's favour:

- The truck goes straight to the stop at 75 mph, whatever
  `HOS_AVERAGE_SPEED_MPH` says, past the stops before it and waiting for no
  appointment. Entered and routed miles are not used. A facility without
  coordinates is never out of reach.
- A stop the truck may have made since its last recorded stop, or since dispatch, by its
  positions and the time between them, is left out: perhaps nobody recorded it.
- A driver alone is fully rested, and takes a 10-hour rest only after 13 hours
  of driving (11, and the two more for bad weather met on the way), or a
  30-minute break after 8. No rests are counted for a team, for a trip and truck
  within one state, for one with a stop outside the lower 48 states, for a truck seen
  outside them, or since a stop that other drivers left.
- The truck counts from its latest positions on this trip, at the times it was
  there, and from the last stop with a recorded time. The latest three of these
  must all put the stop out of reach, so one stray position does nothing. With none
  since this truck and these drivers were given the trip, or since it was
  dispatched, nothing is said.
- It must be late by `RUNNING_LATE_NOTIFY_MINUTES`; `minutesLate` is the least
  it will be.

So a real delay is often longer than it says, and a trip that is only *likely*
to be late is not listed. Warnings of that kind, with live traffic and ELD
hours, belong to the premium modules
([ADR 0002](../adr/0002-modules-and-tenancy.md)). Entering the drivers' hours
gives a closer answer: where they make the trip late, that item stands instead,
for everyone who may read hours.

To put one right, change the appointment, or give the trip a truck that is
nearer. A second driver only saves the 10-hour rests: that helps on a run too
long for one shift, and not where the driving alone takes too long. If the truck did get further than the list knows, record the
stop's times. The rests are those of the federal rules for general freight:
emergency declarations and the farm exemptions are not known here, though 75 mph
in a straight line leaves more room than the farm ones give. An item that rests on where the truck was seen goes only to those
with `positions:read`. A driver's phone counts as the truck. The reasons are in
[design/certainly-late.md](../design/certainly-late.md).

A trip not dispatched yet is checked, by hours or without, from two days before its
next appointment.

**An invoice being chased waits.** While the latest collection note has a
follow-up day ahead, or no follow-up day and a promised day not past, the
invoice is left out. It comes back by itself, as now, on the follow-up day or
the day after the promise. An invoice a factor has bought is the factor's to
collect and is left out too.

**What it does not do yet.** An item can't be dismissed: a paper nobody will
renew goes when its record, truck or driver is archived, and a fleet that
invoices in another system sees every delivered load as ready to invoice.
Revenue lines added to a load already invoiced are not listed; they need a
supplemental invoice.

## Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `ATTENTION_SILENT_MINUTES` | `240` | Minutes without word from a trip under way, or from the tablet of a truck at work (15 to 1440; a tablet gets at least 60). |
| `ATTENTION_FREE_MINUTES` | `120` | Minutes at a stop before a truck counts as held (0 to 1440). It sets no detention pay or charge. |
| `ATTENTION_PICKUP_HOURS` | `48` | Hours before a pickup that a load with no trip, or a trip with no truck or driver, is listed (1 to 336). |

Each tenant may set its own ([tenancy.md](tenancy.md)), as it may the other
settings named above.

## Load on the server

Invoices never sent, statements, bonuses, bills and trailers to check stop at
1,000 of a kind, the longest waiting first, so a count of 1,000 may be more.

A call takes a few queries for each section the caller has, however many
records there are, and only for those sections.

Planning a trip against its drivers' hours costs more, some twenty queries, so
each server process shares the answers. One is worked out again when the trip,
a stop or the hours entered change, and otherwise renewed every ten minutes or
so while somebody asks. Three plans run at a time in a process, and a call
waits a second and a half for them at most: after a restart, a large fleet's
`trip_hours_short` items can take a few calls to appear. Several instances
need nothing shared.

Bonuses to review cost most: working them out reads three months of trips or
more. Each process keeps the answer per company, works it out again when a
bonus is decided, kept or taken back or a program changes, and otherwise
renews it behind a caller after ten minutes. Only a company with bonus
programs pays for this.

`hoursEstimated` on such an item says that a driver's hours were carried on by
what their truck was seen to do since they were entered
([hours-of-service.md](hours-of-service.md#hours-that-carry-on-by-themselves)).

An app should ask again when it opens, on an event that concerns it, and every
minute or two otherwise, not every few seconds.
