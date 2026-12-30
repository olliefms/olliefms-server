# Driver bonuses

The admin and deployer guide to bonus pay: safety, performance, fuel, clean inspection,
referral, anniversary and sign-on bonuses, or any other a company thinks of. OllieFMS
keeps score from the trips and records, shows drivers where they stand, and puts what the
office approves on the [pay statement](settlements.md). The decisions behind it are BN1 to
BN23 in [bonuses.md](../design/bonuses.md).

Nothing is paid until a company sets up a program and approves what it comes to. Bonuses
are part of the `driver_pay` [feature](feature-switches.md); the safety record and driver
measures are always there. There is no environment variable. Upgrading runs the migration
`bonuses`, which only adds tables; `pay_period_bonuses` (0115) then allows pay-period programs. Set up
the first program with a `pay_period`, or with `days` on a must, once every copy of the server runs the
new version: an older one can't read the first, and leaves the `days` out. The `compliance:*` [scopes](../scopes.md) now also cover
the safety record and driver measures: look at who holds them in an external identity
provider.

Bonuses are wages, so they show as taxable pay and never mix with [per diem](per-diem.md).
OllieFMS doesn't withhold tax or work out overtime. If a driver is owed overtime, a promised
bonus raises their overtime rate for the weeks it covers; the statement names the period
for whoever runs payroll. This is not legal or tax advice.

## Setting one up

`POST /v1/bonus-programs` (`pay:write`). A quarterly safety and performance bonus: 2 cents
a mile with no preventable accident or violation, and on top 1 cent a mile at 95% on time:

```json
{
  "name": "Safe and on time",
  "category": "safety",
  "description": "Every quarter, on all your miles.",
  "period": "quarter",
  "startsOn": "2027-01-01",
  "rules": {
    "musts": [
      { "measure": "preventable_accidents", "goal": 0 },
      { "measure": "violations", "goal": 0 }
    ],
    "base": { "basis": "per_mile", "rate": 0.02 },
    "extras": [
      { "measure": "on_time_percent", "basis": "per_mile", "steps": [{ "goal": 95, "rate": 0.01 }] }
    ]
  }
}
```

| Part | What it says |
| --- | --- |
| `who` | `classifications` (company drivers when left out; `null`: any), `driverIds`, `fleetIds` (drivers in one of these [fleets](fleets.md)), `payPlanIds` (drivers paid now by one of these [pay plans](pay-plans.md)), and `minDaysEmployed` by the period's end. A driver has to fit all that are given |
| `period` | `pay_period`, `month`, `quarter` or `year` by the calendar, or `event`. It never changes |
| `musts` | Miss one and the bonus pays nothing. With `days`, it looks back further than the period ([below](#a-weekly-bonus-on-top-of-a-weekly-minimum)) |
| `base` | What it pays when the musts are met |
| `extras` | What it pays on top, each by itself, at the best step reached |
| `maxAmount` | The most for one period |
| `graceMinutes` | How late still counts as on time; 15 when left out. A stop within its own [grace](loads-and-customers.md#customers-with-loose-appointments) is on time whatever this says |
| `paperworkHours` | How long after leaving a delivery its POD is on time; 24 when left out |

Pay is `per_mile` (dollars for each mile, loaded and deadhead), `amount` (dollars) or
`percent` (of what the driver's trips pay at their full rates, before any
[per diem](per-diem.md) comes out of them, and never of per diem or reimbursements). A rate is
at most 1 dollar a mile, so that cents typed as dollars are caught.

A driver earns a period's bonus if they still worked at the company on its last day and
had a trip in it. Trips count on the day they were delivered, in the driver's pay time
zone, once completed. Each of a team gets all the trip's miles, as in their pay.

### A weekly bonus on top of a weekly minimum

A dedicated fleet, paid by the week, that guarantees $1,750 and pays 5 cents a mile on top to
whoever had no preventable accident in 90 days:

1. Give the fleet a [pay plan](pay-plans.md) of its own, with its rates and weekly
   `paySchedule`, and put the [fleet](fleets.md) on it. Drivers elsewhere keep theirs.
2. `PUT /v1/pay-plans/{id}/minimum-pay` with `{ "basis": "pay", "amount": 1750 }`. Bonuses don't
   count towards a minimum unless you say so (`countsBonuses`), so they come on top.
3. `POST /v1/bonus-programs`:

```json
{
  "name": "Weekly safety bonus",
  "category": "safety",
  "period": "pay_period",
  "startsOn": "2027-01-03",
  "rules": {
    "who": { "payPlanIds": ["…"] },
    "musts": [{ "measure": "preventable_accidents", "goal": 0, "days": 90 }],
    "base": { "basis": "per_mile", "rate": 0.05 }
  }
}
```

**`pay_period`** is each driver's own, by the schedule of their pay plan or the company; without
one, the week from Sunday to Saturday. A driver who settles through another goes by that
driver's. `startsOn` and `endsOn` can be any day, and a period is cut to them. For a cut
period, set amounts and `maxAmount` are for its share of the days (`result.cut`): 3 days of a $70 week
pay $30.

Approve the week's bonuses before its statements. One approved later goes on the next
statement. 
**Finish the last weeks before you change something.** What isn't decided yet goes by how things are now:

- *Another pay schedule:* open weeks are counted anew by it. Days already decided are left out, so a
  period can be cut, and a week that earned nothing is counted again as part of the new ones. Goals such
  as "at least 2,500 miles" aren't lowered for a cut period.
- *A driver joins the fleet or plan:* the review offers their earlier weeks too, up to 100 days back.
  Decline those from before they came.
- *A driver leaves it:* weeks not approved yet are gone from the review. Approve them first.

**`days`** counts that many days up to the period's last day, from 1 to 1096, and never fewer
than the period. It is for what comes from the safety record: `preventable_accidents`,
`violations`, `failed_inspections`, `complaints` and `clean_inspections`. A must can be there
once for each number of days, such as none in 90 and at most one in 365.

- A driver who misses it earns nothing until enough days have passed. `clearOn` is the first
  day they are clear if nothing more happens: a period that ends then or later pays again.
  Drivers see it too, with the record that counts.
- Records from before the program began count.
- A record nobody has decided holds up every period that looks back at it. Decide it, or pay by
  hand with a reason.
- Correct or void a record, and the periods that looked back at it come up again: decided ones as
  `changed`, and those it cost the driver to review. The review goes 100 days back; ask with `from` for
  older ones.

### What can be measured

| Measure | From |
| --- | --- |
| `miles`, `trips`, `loads` | Completed trips |
| `on_time_percent` | Pickups and deliveries with an appointment and an arrival time |
| `paperwork_percent` | Each load delivered: when its first POD was added; for customers that take a BOL, also one added after the truck got to the delivery |
| `inspections_percent` | Trips with an [inspection report](inspection-reports.md) signed in the truck, from a day before to a day after |
| `preventable_accidents`, `violations`, `failed_inspections`, `complaints`, `clean_inspections` | The safety record |
| `fuel_mpg`, `idle_percent`, `speeding_events`, `hard_braking_events`, `safety_score` | The monthly driver measures |

For accidents, violations, failed inspections, complaints, idling, speeding and braking
the goal is a most; for the others it is a least. The monthly driver measures can't be
used with `pay_period`.

With nothing to measure, a must is met and an extra pays nothing.

### Bonuses paid by the event

With `"period": "event"`, `rules.event` takes the place of musts, base and extras:

| `on` | Pays | Example |
| --- | --- | --- |
| `clean_inspection` | Each clean roadside inspection, by its level if you like | `{ "on": "clean_inspection", "amount": 50, "levels": [{ "level": 1, "amount": 100 }] }` |
| `anniversary` | Each year since the hire date; `perYear` multiplies by the years | `{ "on": "anniversary", "amount": 150, "perYear": true }` |
| `hired` | A sign-on bonus, so many days after the hire date | `{ "on": "hired", "installments": [{ "days": 30, "amount": 500 }, { "days": 180, "amount": 1000 }] }` |
| `referral` | The driver who referred a new one, so many days after that one was hired | `{ "on": "referral", "installments": [{ "days": 90, "amount": 750 }] }` |

A driver without a hire date has no sign-on, referral or anniversary bonus, so fill it in.
Each of these is paid once for a driver, however often their hire date changes: for one
who left and came back, add a new sign-on bonus by hand as a
[pay adjustment](settlements.md#pay-adjustments).

A sign-on or referral bonus is for drivers hired on or after `startsOn`, and pays while
they (and whoever referred them) are still here. Say who referred a driver with
`PUT /v1/drivers/{id}/referral` (`drivers:write`).

### Trying it first

`POST /v1/bonus-programs/preview` (`pay:write` and `driver-settlements:read`) takes `period`,
`rules`, `from` and `to`, up to a year, and answers who would have earned what and what it
would have cost. It saves nothing.

### Changing or ending one

`PATCH /v1/bonus-programs/{id}`. New rules count from the next period (for events, from
tomorrow; for pay periods, for those that begin from tomorrow, so `rules` are those of periods that begin today), so what drivers are working towards stays as they were told; `next` shows them
until then. `endsOn` is the last day of a period (any day for pay periods and events), today or later. Installments promised
before a program ended still come due. A program set up by mistake can be deleted while
none of its bonuses were decided.

A bonus agreed before you set it up here may start up to 400 days back.

## The safety record

`/v1/safety-records` (`compliance:read`, `compliance:write`: the owner, fleet manager and
safety roles write; dispatchers read). Each has a driver, a day, a `kind` and a `finding`,
left empty until someone decides:

| Kind | Finding |
| --- | --- |
| `accident` | `preventable` or `not_preventable` |
| `roadside_inspection` | `violations` or `clean`, with its `level` |
| `violation` | `upheld` or `dismissed` |
| `complaint` | `upheld` or `dismissed` |

`undecided=true` lists those still open. A trip, truck, document, reference and description
are optional. A mistake is voided with a reason, not deleted.

**Never let a report cost a driver a bonus.** Federal rules (29 CFR 1904.35) let you pay
for a period without injuries only if drivers still feel free to report them. OllieFMS
counts no reported defect or injury against anyone, and an accident only once you judged it
preventable. Judge the driving, not the reporting.

## Driver measures

`PUT /v1/driver-measures` (`compliance:write`) sets values for a month, up to 1,000 at a
time, typed in or sent by a script from your camera, ELD or fuel system:

```json
{ "month": "2026-12", "items": [{ "driverId": "…", "measure": "fuel_mpg", "value": 7.2 }] }
```

Over a quarter or a year, counts are added up and the rest is averaged by the miles driven
each month. A month the driver had trips in needs a value; the bonus waits for it.

## Excusing what the driver couldn't help

`PUT /v1/trips/{id}/stops/{stopId}/bonus-excuses/on_time` or `…/paperwork`
(`driver-settlements:write`) with a `reason` leaves that stop out of the count. For
paperwork, name the load's delivery stop. `DELETE` counts it again. Drivers read the reason.

## Approving

From the day after a period ends (by the driver's own time zone), `GET /v1/bonus-awards/review`
(`driver-settlements:read`) lists what waits for the office, and holders of that scope get
a `bonus.review_ready` notification. It looks back 3 months, 2 quarters, a year, or 100
days for pay periods and events; `from` looks back further. Drivers who earned nothing aren't on it: see
`GET /v1/bonus-programs/{id}/results`.

| `status` | What it means | What to do |
| --- | --- | --- |
| `to_review` | Worked out | Approve or decline it |
| `waiting` | `result.waiting` says what is missing: a trip not closed, miles, pay, a finding, a month's measure, paperwork still in time, a hire date | Fill it in, or pay an amount by hand with a reason |
| `changed` | A record changed after you decided, such as an accident or the driver's last day | Undo the decision and decide again, or `POST /v1/bonus-awards/{id}/keep` |

`POST /v1/bonus-awards` (`driver-settlements:write`) approves or declines up to 200 at once,
all or none. `seen` is the amount you were shown: if it no longer comes to that, nothing is
approved (409 `bonus-changed`). Paying another amount, or declining, needs a reason, which
the driver reads.

An approved bonus becomes a pay adjustment dated the last day of the period, and goes on
the driver's next statement as a line of its own, `Bonus: Safe and on time, Q1 2027`
(or `Safety bonus, Q1 2027`, when the program's name says bonus), with
how it was worked out in the line's `detail.bonus`. The adjustment's amount, note and day change
only here (409 `bonus-decided`): `POST /v1/bonus-awards/{id}/undo` voids it, unless an
approved statement pays it already (409 `settled`). Nothing is ever taken back by itself.

One-off bonuses can still be added by hand, as a [pay adjustment](settlements.md#pay-adjustments).

## What drivers see

`GET /v1/drivers/{id}/bonuses` (their own with `driver-settlements:read:self`): each program
they are in, where they stand on every target with the very stops, trips and records that
counted against them, what it is worth so far and the next step; what the office has still
to decide; and what it decided, with reasons. An approval sends them a `bonus.approved`
notification. They never see another driver's.
