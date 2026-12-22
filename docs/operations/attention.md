# What needs attention

The admin and deployer guide to `GET /v1/attention` and
`GET /v1/attention/counts`: the list an app opens each section on, and the
numbers on its menu.

Nothing is stored and no job runs. Each call works the list out from the
records as they are, so an item goes by itself when its cause does: the trip
arrives, the paper is renewed, the invoice is paid. There is nothing to turn
on. Migration 0074 adds one index on positions, for a truck's latest odometer
reading; on a server with many millions of positions it can take a minute, and
positions wait while it is built.

## Who sees what

An item reaches a person who may read what it speaks of **and** could call at
least one operation that puts it right. It lists those operations and leaves
out the ones that person may not call. Roles are never looked at, so a custom
role or an external identity provider's scopes work the same way.

A driver or a truck's device with only `:self` scopes gets its own trips and
no other section. Amounts are shown only with `rates:read`, promised and
follow-up days only with `revenue-settlements:read`, and trip items never
carry money.

## What is listed

| Kind | When | How urgent |
| --- | --- | --- |
| `trip_late` | An appointment has passed with no arrival, or the ETA is late by `RUNNING_LATE_NOTIFY_MINUTES` or finds the facility closed (either way also for a trip not dispatched yet); or driving from now can't make it | now; by the plan alone before departure, today |
| `trip_hours_short` | The drivers' hours, as entered, force a stop that makes the trip late. Only when every driver on it has usable hours | now once dispatched, else today |
| `trip_silent` | Under way, not at a stop, and no position, check call, hours entry or stop time for `ATTENTION_SILENT_MINUTES` | today; now when the next stop is due within four hours, or after twice as long |
| `trip_unassigned` | Its first appointment is within `ATTENTION_PICKUP_HOURS` and it has no truck or no driver | by the time left |
| `trip_held` | At a pickup, delivery or other service stop for `ATTENTION_FREE_MINUTES`, counted from the appointment when the truck came early | now |
| `load_uncovered` | A pickup within `ATTENTION_PICKUP_HOURS` is on no live trip | by the time left |
| `load_papers_missing` | Delivered, and a document its customer requires is not there | today |
| `load_rate_missing` | Delivered with no revenue entered: it can't be billed, and nobody would be told | today |
| `load_ready_to_invoice` | Delivered (or a TONU or administrative load) with revenue and its papers | today |
| `invoice_overdue` | Past due with nothing paid | today; now from 30 days, or when a promise or follow-up day has come |
| `invoice_short_paid` | Paid in part, due or not | as above |
| `maintenance_overdue` | A service is overdue | now; today when the work is already booked |
| `maintenance_due_soon` | A service is due soon ([maintenance.md](maintenance.md)) and not booked | soon |
| `defect_open` | A reported defect nobody has taken up | now when unsafe, else today |
| `compliance_expired`, `compliance_expiring` | A licence, medical card, inspection, registration, permit, filing or policy has run out, or will within the longest of `COMPLIANCE_NOTICE_DAYS` | now from the last day, today within a week, else soon |
| `ifta_return_due` | A fuel tax return is due and not filed, for each such quarter since the IFTA profile was made (two years back at most) | now when late, today within three days, else soon |

"By the time left" is now within four hours, today before midnight where the
fleet is, and soon after that.

**An invoice being chased waits.** While the latest collection note has a
follow-up day ahead, or a promised day not past, the invoice is left out. It
comes back by itself that day, as now. An invoice a factor has bought is the
factor's to collect and is left out too.

## Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `ATTENTION_SILENT_MINUTES` | `240` | Minutes without word from a trip under way (15 to 1440). |
| `ATTENTION_FREE_MINUTES` | `120` | Minutes at a stop before a truck counts as held (0 to 1440). It sets no detention pay or charge. |
| `ATTENTION_PICKUP_HOURS` | `48` | Hours before a pickup that a load with no trip, or a trip with no truck or driver, is listed (1 to 336). |

Each tenant may set its own ([tenancy.md](tenancy.md)), as it may the other
settings named above.

## Load on the server

A call takes a few queries for each section the caller has, however many
records there are, and only for those sections. The exception is planning a
trip against its drivers' hours: each server process keeps a trip's answer for
three minutes, and works it out again as soon as the trip, a stop or the hours
entered change. Several instances need nothing shared.

An app should ask again when it opens, on an event that concerns it, and every
minute or two otherwise, not every few seconds.
