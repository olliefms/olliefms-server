# Per diem

The admin and deployer guide to per diem: meal money for the days a driver is
away from home overnight, paid on their [pay statement](settlements.md). Up to
the IRS limit it is not wages, so neither the driver nor the company pays tax
on it. OllieFMS works out the days itself, from where the driver's truck was
and the trips it was on, and keeps them as the record the IRS asks for. The
decisions behind it are PD1 to PD17 in [per-diem.md](../design/per-diem.md).

It is off until a company turns it on, and is part of the `driver_pay`
[feature](feature-switches.md). There is no environment variable. Upgrading
runs migration 0107 (`0107_per_diem`), which adds the `per_diem_terms` and
`driver_away_day` tables and, for a company that keeps its books here, the
account 5320 "Driver per diem", and 0108 (`0108_per_diem_counted`), which adds
the table of which days were counted for each driver, and what the driver worked
as on each day. If per diem was already on when 0108 ran, the next daily run marks
the last 35 days as counted. Days before that stay in the list and the report,
which says of that time that it wasn't counted.

This is not tax advice. Before replacing part of a driver's pay with per diem
rather than adding to it, ask your accountant: the IRS treats per diem that
only renames wages as wages.

## Turning it on

`PUT /v1/settings/per-diem` (`pay:write`) with a method:

| Method | Pays | Needs |
| --- | --- | --- |
| `per_day` | An amount for each day away; the day a driver leaves and the day they get home at a share you choose | `dailyAmount` |
| `per_mile` | An amount for each loaded and deadhead mile of trips with a night away | `amountPerMile` |
| `none` | Nothing (the default) | |

For half days out and back at $80 a day:

```json
{ "method": "per_day", "dailyAmount": 80, "leavingShare": 50, "returningShare": 50 }
```

The rest is optional:

- `leavingShare`, `returningShare`: 0, 50, 75 or 100 percent; 75 when left
  out, which is the IRS's own method. Per day only: miles decide the amount
  otherwise.
- `startsOn`: the first day paid, today when left out, at most 35 days back.
- `homeMiles`: how near a home place still counts as home; 25 when left out.

A terminal (`PUT /v1/terminals/{id}/per-diem`) and a driver
(`PUT /v1/drivers/{id}/per-diem`) can have terms of their own. Each field comes
from the driver, else their terminal, else the company; `GET` on the same paths
(`pay:read`) shows what is set there and what applies. `PUT` replaces the terms
whole, so send every field to keep. `{"method": "none"}` leaves one driver or
terminal out.

Terminals and drivers with a method of their own may take the amount from above.
A change that would leave one of them without an amount is refused (400) and says
whose. Moving a driver to a terminal with other terms can still do that; their
statement then can't be approved until the terms are set (409 `per-diem-review`
with `termsIncomplete`).

A change applies to every day and trip not yet on an approved statement. To
change an amount from a new pay period on, approve the old period's statements
first.

### Home

Days are counted from a driver's home places: their terminal's facility (the
default terminal's for a driver with none) and, where it is somewhere else,
their own `homeFacilityId`, the place they keep the truck. **Set the terminal's
`facilityId`, and make sure that facility has coordinates.** With no home place
no day can be counted, and a statement with trips on it can't be approved
(409 `per-diem-review` with `homeMissing`).

A driver who parks the truck at their own house, farther than `homeMiles` from
the terminal, needs a `homeFacilityId`; otherwise their weekends look like days
away. The server marks whole days parked between trips for review for that reason.

## Who gets it

Drivers whose `classification` is `company`, on their own statement.
Owner-operators and lease-purchase drivers are paid none: money paid to a
contractor is income to them, whatever it is called. Their days are counted all
the same while anyone at the company is paid per diem, and
`GET /v1/drivers/{id}/days-away/pdf?year=2026` prints a year of them for the
driver's own taxes, with the IRS daily rate. Days they were paid tax-free, or
worked as an employee earlier that year, have no amount: those can't be deducted.
Change a driver's classification on the day it changes, for each day keeps the
one the driver had when it was first counted.

A company driver can print it too, as a record of days without amounts. An
employee generally can't deduct meals on a federal return, whether per diem was
paid or not (IRS Notice 2026-10, section 3).

Days are counted only while someone at the company is paid per diem, from 35 days
before it is switched on, and only for a driver with a home place. The report names the part of the year that wasn't
counted, and `counted` in the list of days has the parts that were. For a whole
year of days, an owner-operator needs their own log for the rest.

## How days are counted

The `per_diem.count` job runs hourly for the last week, and once a day (at 4 in
the morning, in the default terminal's time zone) for the last 35 days, so a
tablet that was offline is caught up. Starting or approving a statement counts
its driver's days first.

With `POSITION_RETENTION_DAYS` under 39, days are counted only as far back as
the locations go, less 4 days; older ones stay as they were. Keep it well over
your pay period: under 5, no day is counted at all.

A time away begins when the truck leaves the home area and ends when it is back
for 6 hours or more. It counts when it runs over at least one midnight, one of
the driver's trips is in it, and the driver rested away from home (7 hours in
one place, or away 24 hours in all). Days are the driver's terminal's local
days. The first is the day out, the last the day home, and those between are
full days; if a two-day drive ends at home, only the second day is the day home.
Today is counted tomorrow.

Where the truck was comes from its tablet or telematics while the driver was
seated in it, or on the trip and for a day after it (the way home) when no seat
was kept and nobody else has the truck; else from the driver's own
phone, with a truck or without; else from the trip's arrival and departure
times. A trip counts from its first arrival, not from its dispatch, so one
dispatched days ahead, or entered after it was driven, is no trouble. A driver
taken off a trip on the road keeps the days up to then.

### Days to look at

A day is marked `needsReview`, and holds up approval, when nothing says for
sure: the truck wasn't heard from and had moved since, only the trip's stop
times are known, or the truck stood all day between trips. So is every day that
may have been the one the driver left or got home, when a silence hides which,
and every day they were signed in to one truck while their trip was on another.
A tablet switched off overnight is no reason, as long as the truck is where it
was.

`GET /v1/drivers/{id}/days-away?from&to` (`driver-settlements:read`; a driver
sees their own) lists the days with the town where each ended.
`POST /v1/drivers/{id}/days-away/corrections` (`driver-settlements:write`)
settles up to 31 days at once:

```json
{ "from": "2026-12-08", "to": "2026-12-10", "counts": "as_found" }
{ "from": "2026-12-11", "to": "2026-12-11", "counts": "none", "reason": "Flew home" }
```

`counts` is `leaving`, `full`, `returning`, `none`, `as_found`, or `null` to take
a correction back. It can add a day the count missed, but not today or later.
`as_found` leaves days already corrected as they are, with their reason.
Corrections outlast later counts, and who made one and why is kept with the day.

A company without truck locations can still use per diem: every day away then
comes from stop times and has to be confirmed.

## On the statement

One `per_diem` line, up to the IRS limit and tax-free. If the terms pay more, a
second line, `per_diem_excess`, has the rest: **that part is wages, and belongs
in payroll with the driver's other pay.** `perDiem` on the statement has both
totals (`taxFree`, `overLimit`), the days still to look at and anything else in
the way of approval. The PDF lists the days.

The limit is the IRS's special meal rate for transportation workers: $80 a day
in the lower 48 states and $86 elsewhere (Notice 2026-60, for October 2026
through September 2027). New rates come with a server update; until one does,
the last known go on.

- Per day, each day's limit is that rate at the same share as the day's pay.
- Per mile, the limit is that rate for each day away the miles took, with three
  quarters for the first and last. A driver out Monday to Friday has a $360
  limit: 2,500 miles at $0.16 comes to $400, of which $40 is wages.

Per day, the line can be held over like any other (its `itemKey` is
`per_diem:<driver>`). Per mile it goes with its trips: hold those. A trip paid by
the mile that ended today waits until tomorrow, when its last day is known.

Approval marks the days as paid; they refuse corrections (409 `settled`) until
the statement is reopened. A day corrected late, or counted late, goes on the
next statement.

## In the books

Tax-free per diem goes to account 5320, "Driver per diem", apart from wages
because only part of it is deductible; what is over the limit goes with company
driver pay. Point the rule `driver_per_diem` elsewhere to change it.

## Things to know

- Per diem covers meals and small expenses. Don't also reimburse the driver's
  meals as expenses.
- Some courts have counted per diem that rises with miles or hours worked as
  wages when working out overtime. That matters only for drivers owed overtime.
- Per diem isn't in the driver pay accrued at a month's end; it is booked with
  its statement.
- Where a driver rested is personal data. It is kept with the day for as long
  as the pay record is, longer than the locations it came from
  (`POSITION_RETENTION_DAYS`), and is in the company's export.
