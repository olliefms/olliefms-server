# Minimum pay: decisions

A record of what was chosen (2026-12-26) for guaranteeing drivers a minimum,
asked for by Jim: "either a minimum miles or minimum pay setting for driver
pay". How to use it is in the [minimum pay guide](../operations/minimum-pay.md);
the rules are in `docs/STATE_MACHINES.md` section 60.

## What others do

- **Carriers** guarantee company drivers a weekly amount and pay the difference
  when mileage falls short. [Hornady](https://www.truckinginfo.com/news/hornady-transportation-offers-guaranteed-minimum-pay-program-for-drivers)
  set $1,000 to $1,200 a week by the driver's rate per mile, less in holiday
  weeks. [Others](https://www.overdriveonline.com/business/article/15065837/more-fleets-trying-guaranteed-driver-pay)
  tie $1,000 a week to being available for five days, or guarantee a day.
- **The fine print** is where they [differ](https://truckdriversus.com/?p=943544):
  what days off do to it, whether stop pay, detention and bonuses count towards
  it or come on top, and which check a trip over the cutoff lands on.
- **Alvys** [lists](https://docs.alvys.com/en/help/accounting-settlements/driver-settlements)
  "minimum pay" as a rate type; its guide doesn't say how it is worked out or
  whether it is for a trip or a period.

**Where we improve on them:** pay goes by the trip and a guarantee by the week,
so a trip over the cutoff is normally paid for twice: the short week is made up,
and the trip is paid in full a week later. Here a trip paid later gives back what
was already made up for the days it was driven. The statement also shows which
days had no trip, so whoever approves it can see what they are paying for.

## Decisions

- **MP1. Dollars or miles.** A missing mile is paid at a rate of the terms, else
  the driver's loaded rate. Miles suit drivers paid by the mile; dollars suit
  any way of paying.
- **MP2. Set for the company or a driver, and a driver's own counts whole.**
  Unlike rates, the fields only make sense together: a driver's 2,500 miles with
  the company's $1,000 would be nobody's intention. (Since pay plans, a plan can have terms too: [pay-plans.md](pay-plans.md).) There is no terminal level:
  groups of drivers get pay plans of their own, which this will move to.
- **MP3. The company's is for company drivers.** A guarantee to
  an owner-operator is a contract term, so it is set on that driver.
- **MP4. For a week or for the pay period.** A week's counts by days, so it fits
  half-month periods. The minimum is measured over the whole period: a good week
  makes up for a poor one in a two-week period. A pay period's is spread over
  the days of the period on the driver's schedule, so a statement off the
  schedule guarantees its share and not the whole again.
- **MP5. Days not available lower it, or lose it.** By the company's choice; in
  proportion to the days a week the driver is to work, five by default.
- **MP6. Somebody says how many days were missed.** Nothing here records time off,
  and no trip can mean "no freight" (owed) or "at home" (not owed). So approval
  asks, but only when pay is being made up and trips don't account for a full
  week. A trip cancelled before its first stop accounts for no day, nor does one
  left open more than a week after its last stop. Guessing would pay for vacations or short drivers who waited.
- **MP7. Only days employed, and on no earlier statement, are guaranteed.** Two
  statements may cover the same day, when a schedule changes for one. The
  statement of a driver they settled through counts as theirs once it paid them.
- **MP8. Stop and detention pay and other pay count towards it, bonuses don't,**
  each a switch. A bonus that a short week swallows is no incentive.
- **MP9. Per diem never counts.** It repays expenses. If it counted, the top-up
  would shrink as per diem grew, and the total would be the same whether or not
  the driver was away: the arrangement Rev. Rul. 2012-25 treats as wages. For the
  same reason the top-up is wages, never per diem.
  Where per diem comes out of the pay (PD18 on), trips count at the full rates
  and what is missing is made up in full, so a driver in the package and one
  outside it get the same top-up for the same work.
- **MP10. A trip paid later gives back what was made up for its days,** split by
  the days it was driven, never more than was made up or than that part pays. It
  covers trips under way at the cutoff, late paperwork and trips the office held
  over. For the same reason only the days a trip was driven in this period count
  now, so last week's work never uses up this week's minimum. On by default; a company
  that means its top-ups to be kept switches it off. The switch as it was when
  the days were made up decides, so changing it never pays a trip twice or not at
  all.
- **MP11. Terms apply to what isn't approved yet**, from the first period that
  begins on `startsOn`: today unless given, so switching it on doesn't reach into
  the week under way, and at most 35 days back. While a minimum applies the day
  can't move later: with one set of terms, the weeks before it would lose theirs.
- **MP12. The top-up is driver pay in the books** and in the 1099 totals.
- **MP13. In the open core.** It is how a driver is paid, not an outside service.

## Known limits

- It is not a minimum wage check: hours worked aren't compared with anything.
- A trip's days run from its first arrival to its last stop. Driving to the
  first stop isn't seen, so a trip that began that way late on a period's last
  day counts whole in the next one.
- The books' month-end accrual counts trips, not a top-up still to come.
- A driver who starts settling through another keeps what was made up before:
  nothing gives it back on the other driver's statement.
- Other pay and bonuses count on the statement they are on, whatever day they
  are dated.
