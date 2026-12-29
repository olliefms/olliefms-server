# Minimum pay

The admin and deployer guide to minimum pay: a guarantee that a driver's
[pay statement](settlements.md) comes to at least so many dollars, or is paid as
if they had driven at least so many miles. What is missing is added to the
statement as its own line. The decisions behind it are MP1 to MP13 in
[minimum-pay.md](../design/minimum-pay.md).

It is off until a company turns it on, and is part of the `driver_pay`
[feature](feature-switches.md). There is no environment variable. Upgrading runs
migration 0110 (`0110_minimum_pay`), which adds the `minimum_pay_terms` table and
`minimum_pay_days_missed` on `settlement`; nothing needs backfilling. Turn it on
once every copy of the server runs the new version: the old one can't post its
lines to the books.

## Turning it on

`PUT /v1/settings/minimum-pay` (`pay:write`). At least $1,200 a week:

```json
{ "basis": "pay", "amount": 1200 }
```

At least 2,500 miles a week, missing ones paid at the driver's loaded rate:

```json
{ "basis": "miles", "miles": 2500 }
```

A pay plan ([pay-plans.md](pay-plans.md)) can have terms of its own, `PUT /v1/pay-plans/{id}/minimum-pay`. A
driver's own count whole in place of their plan's, and a plan's in place of the company's. That is how one
dedicated fleet gets a guarantee and the rest of the company doesn't:
[an example with a weekly bonus on top](bonuses.md#a-weekly-bonus-on-top-of-a-weekly-minimum).

The rest is optional:

| Field | Default | What it does |
| --- | --- | --- |
| `per` | `week` | `week`: the figure is for 7 days, whatever the pay period's length. `period`: for a whole pay period of the driver's schedule; a statement for other days, such as an early final one, has its share |
| `ratePerMile` | the driver's `loadedRatePerMile`, else their pay plan's (their terminal's, without plans) | With `miles`: what a missing mile pays. Set it when drivers aren't paid by the mile |
| `daysPerWeek` | 5 | The days a driver is to be available in a week |
| `whenMissed` | `reduce` | What days not available do: `reduce` the minimum by their share, or `lose` it for that period |
| `countsEmptyMiles` | true | With `miles`: deadhead miles count too |
| `countsStopPay` | true | With `pay`: extra stop and detention pay count towards it. false: they come on top |
| `countsOtherPay` | true | With `pay`: `other_earning` adjustments, such as layover or breakdown pay, count towards it |
| `countsBonuses` | false | With `pay`: `bonus` adjustments count towards it |
| `creditsLaterTrips` | true | A trip paid later gives back what was made up for its days (below) |
| `startsOn` | today | It counts on statements whose period begins that day or later; at most 35 days back |

Reimbursements, per diem and what corrects another statement never count.
Where per diem comes out of the pay (a lower rate, or a fixed total), a trip
counts at the driver's full rates, so the minimum doesn't fill in what per diem
took off. What is missing is made up in full, as wages.

A driver (`/v1/drivers/{id}/minimum-pay`) can have terms of their own. They count
whole: nothing is taken from the company's, so send every field that matters.
`{"basis": "none"}` leaves a driver out, and `DELETE` gives them the company's
again. `GET` (`pay:read`) shows what is set there and what applies. The company's
terms are for company drivers; an owner-operator or lease-purchase driver has a
minimum only by terms of their own. A driver who settles through another has
none: their pay goes to that driver.

A change counts on every statement not yet approved. For a raise from next week,
approve the current statements first, then change the amount. `startsOn` can't be
moved later while a minimum applies (400).

## On the statement

A `minimum_pay` line adds what is missing. A driver guaranteed $1,000 whose trips
paid $750 gets $250. A draft's `minimumPay` shows the minimum for that period,
what counts towards it, what is short, the days without a trip, and trips still
to come: driven in the period and under way, not completed, or held over. It is wages: it goes to driver pay in the books and into an
owner-operator's 1099 total.

`POST /v1/settlements/run` drafts a statement for a guaranteed driver with no trip
at all, too. For one who shouldn't have it, enter the days missed, or set their
terms to `none`.

### Days the driver wasn't available

Nothing in OllieFMS records time off, so when pay is made up and the trips cover
fewer days than a full week, approval waits (409 `minimum-pay-review`) until
someone says how many days the driver was to work and wasn't available:
`PATCH /v1/settlements/{id}` with `minimumPayDaysMissed`, by half days. `0` means
available throughout, so the whole minimum is owed. With five days a week and
`reduce`, two days missed make $1,000 into $600. Changing the period's dates
clears it. Someone hired or terminated partway is guaranteed the days they were
employed, with nothing to enter for the rest. Days an earlier statement was for
are never guaranteed again, that of a driver they settled through included.
A trip cancelled before its first stop doesn't fill days, nor does one still open
more than a week after its last stop: complete or cancel those.

### A trip paid later

A trip is paid on the statement of the period it ends in. One driven over the
cutoff leaves the first period short, and that is made up; when the trip is then
paid, a `minimum_pay_credit` line takes back what was made up for the days
driven in the first period. It is never more than was made up, nor more than that part of the
trip pays at the driver's full rates. For example, at $1,000 a week:

| | First week | Second week |
| --- | --- | --- |
| A $2,400 trip, four days in each week | | $2,400 |
| Minimum pay | $1,000 | |
| Already paid | | −$1,000 |
| Paid | $1,000 | $1,400 |

In the second week only the four days driven in it, $1,200, count towards that
week's minimum. The same goes for a trip whose paperwork came late and one held
over. Tell drivers
of this before you turn it on. With `creditsLaterTrips: false` they
keep both. Switching it later doesn't change what was made up before: a trip
gives back by the setting its days were made up under.

## Inspecting and fixing

- **Why there is no top-up.** `minimumPay` is null: no terms apply, or the
  period begins before `startsOn` (`GET /v1/drivers/{id}/minimum-pay` shows
  which). Otherwise compare `counted` with `minimum`.
- **409 `minimum-pay-review`.** With `rateMissing`, set `ratePerMile` in the terms
  or the driver's `loadedRatePerMile`; otherwise enter the days missed.
- **409 `pay-incomplete` with a miles minimum.** A trip on the statement has no
  miles: enter them, or hold it over.
- **How a line was worked out** is in its `detail`: the terms as they were, what
  counted, and for a credit the statement and trips.
- **A wrong top-up on a paid statement.** Add an adjustment naming it to the next
  statement, as for any other pay.
- **Pay added later for a week that was made up.** An adjustment that corrects an
  earlier statement is paid in full, whatever the minimum. If the driver would
  have reached the minimum with it, add only the difference.

This is not legal or tax advice: check your terms with your accountant, above all
if you also pay per diem. A guarantee doesn't show that pay meets minimum wage
or overtime rules, and taking back what was made up may need the driver's written
agreement in some states.
