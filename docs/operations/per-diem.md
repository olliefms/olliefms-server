# Per diem

The admin and deployer guide to per diem: meal money for the days a driver is
away from home overnight, paid on their [pay statement](settlements.md). Up to
the IRS limit it is not wages, so neither the driver nor the company pays tax
on it. OllieFMS works out the days itself, from where the driver's truck was
and the trips it was on, and keeps them as the record the IRS asks for. The
decisions behind it are PD1 to PD24 in [per-diem.md](../design/per-diem.md).

It is off until a company turns it on, and is part of the `driver_pay`
[feature](feature-switches.md). There is no environment variable. Upgrading
runs migration 0107 (`0107_per_diem`), which adds the `per_diem_terms` and
`driver_away_day` tables and, for a company that keeps its books here, the
account 5320 "Driver per diem", and 0108 (`0108_per_diem_counted`), which adds
the table of which days were counted for each driver, and what the driver worked
as on each day. If per diem was already on when 0108 ran, the next daily run marks
the last 35 days as counted. Days before that stay in the list and the report,
which says of that time that it wasn't counted. 0109 (`0109_per_diem_funding`)
adds where per diem comes from to the terms, and to the rates kept with a
dispatched trip; nothing changes until a company chooses. **Choose only once
every server runs the new version, and don't go back to the older one after**:
it knows nothing of the choice, so it would pay the full rates and per diem on top.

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

## Where it comes from

`funding`, for the company or a terminal, says what per diem does to the rest of
the pay:

| Funding | What a driver gets | Weigh |
| --- | --- | --- |
| `on_top` (default) | Their pay, and per diem extra | Costs the company the most |
| `lower_rate` | Trips at `wagePercent` of the regular rates, and per diem beside it | Trips with no night away pay less too |
| `from_total` | The same total: part of the pay for trips is paid as per diem instead | **The IRS can treat all of it as wages** |

A driver at $0.60 a mile runs 2,500 miles from Monday to Friday, at $80 a day
with half days out and back ($320):

| Funding | Taxable pay | Per diem | Total | The same miles, home every night |
| --- | --- | --- | --- | --- |
| `on_top` | $1,500 | $320 | $1,820 | $1,500 |
| `lower_rate` at 80 | $1,200 | $320 | $1,520 | $1,200 |
| `from_total` | $1,180 | $320 | $1,500 | $1,500 |

**A lower rate** applies to what the miles, percent, hours or flat amount pay,
not to extra stops, detention or TONU pay. For exact cents use up to four decimal
places: $0.30 for $0.49 is 61.2245. A trip sent before the driver was on per
diem pays its full rates and no per diem. One canceled on the way pays the lower
rate too, for its days away still count by the day. A trip's days away wait for the
statement that pays the trip (`perDiem.daysWaiting`), so a trip that runs past the
end of a period has its pay and its per diem together on the next one.

**A trip keeps the way it was dispatched with**, percent included. A change of
`funding` or `wagePercent` is for trips sent from then on, so a statement can
have trips and per diem of both kinds, and two per diem lines, for a while. A day
away goes with its trip, and one after the last delivery with the trip before it. A driver who is no longer
paid per diem at all (switched off, now an owner-operator, settling through
someone else) gets the full rates on every trip not on an approved statement.
A trip already paid at the lower rate doesn't change, so before you take a driver
off, approve what per diem of it is left: any you held over, and days after its
statement's period, such as the last day home.

**Out of a fixed total**, the statement shows the pay for the trips, less the per
diem, and then the per diem added back tax-free. It never takes more than the
trips on that statement pay, what is over the IRS limit simply stays pay, and a
day away waits for the statement its trip is on. Held over, it comes out of the
pay on a later statement, so it waits for one with trips sent this way: if you are
leaving `from_total`, let held per diem back first.

> **Before you choose `from_total`, ask your accountant.** In Rev. Rul. 2012-25
> the IRS rejected an employer that paid the same total whether or not its people
> traveled, and called only part of it per diem when they did: all of the per diem
> was wages, with the payroll taxes due on it. The same ruling accepted one that
> lowered its wages ahead of time for everyone and paid expenses beside them,
> which is what `lower_rate` does. Several large carriers do pay out of a fixed
> total, but we know of no ruling that clears it. Changing to it needs
> `"acceptTaxRisk": true`, and the history keeps who did it and when.

With either of the last two:

- Tell drivers before it starts. Many states want notice of a change in pay in
  writing.
- **What is left as taxable pay should still cover the minimum wage** for the
  hours worked, and OllieFMS doesn't check that. One appeals court counted per
  diem paid by the mile toward it (Baouch v. Werner, 2018); don't rely on that.
- Lower wages mean lower Social Security, unemployment and workers' compensation
  benefits, and a smaller 401(k) match. Say so to drivers.

### Letting drivers choose

With `driversChoose` true, nobody is paid per diem until they join: the office
records it with `"joined": true` in the driver's own terms. It counts from that
day unless `startsOn` says otherwise. `"joined": false` takes a driver out again.
When `driversChoose` is switched off, per diem starts that day for those who never
joined, unless you give another `startsOn`; those who had joined keep their first day.

## Pay plans and drivers

A pay plan (`PUT /v1/pay-plans/{id}/per-diem`, [pay-plans.md](pay-plans.md)) and a driver
(`PUT /v1/drivers/{id}/per-diem`) can have terms of their own. Each field comes
from the driver, else their plan, else the company; `GET` on the same paths
(`pay:read`) shows what is set there and what applies. `PUT` replaces the terms
whole, so send every field to keep; only `funding`, `wagePercent`,
`driversChoose` and `joined` stay as they are when left out (null clears one).
A driver has no shares or funding of their own. `{"method": "none"}` leaves one driver or
plan out. In a company with no pay plans yet, terminals
(`PUT /v1/terminals/{id}/per-diem`) stand where plans do here.

Plans and drivers with a method of their own may take the amount from above.
A change that would leave one of them without an amount is refused (400) and says
whose, and so is putting such a driver on a plan without one. Without pay
plans, moving a driver to a terminal with other terms can still do that; their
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
the morning, in the company's time zone) for the last 35 days, so a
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

One `per_diem` line (two when trips were sent two ways, and out of a fixed total
an `adjustment` line that takes it from the pay), up to the IRS limit and tax-free. If the terms pay more, a
second line, `per_diem_excess`, has the rest: **that part is wages, and belongs
in payroll with the driver's other pay.** `perDiem` on the statement has both
totals (`taxFree`, `overLimit`, and `fromPay`, what a fixed total gave), the days still to look at and anything else in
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

Per diem out of a fixed total comes off company driver pay by the same amount.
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
