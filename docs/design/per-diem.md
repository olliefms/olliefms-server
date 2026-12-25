# Per diem: decisions

A record of what was chosen (2026-12-25) for paying drivers per diem, asked for
by Jim, who saw the scheme first and asked for partial days and for a choice
between per day and per mile. How to use it is in the
[per diem guide](../operations/per-diem.md); the rules are in
`docs/STATE_MACHINES.md` section 59.

## What others do

- **Alvys** pays per diem by the day, by the mile or by the statement; for days
  someone picks the dates on a calendar for each driver.
- **Per Diem Plus** counts days from ELD data and applies the IRS rules, as a
  separate product (an add-on to Samsara, among others) that knows nothing of
  the pay statement.
- **Large carriers** (Schneider, for one) commonly pay by the mile as an option
  the driver takes, with the limit checked in payroll.

**Where we improve on them:** the days count themselves, from the truck and the
trips, inside the system that pays them. Each paid day keeps its proof (where,
when, which trip), the IRS limit is applied on the statement itself, by the day
or by the mile, and only days nobody can be sure of reach a person.

## Decisions

- **PD1. Two methods, chosen per company, terminal or driver.** Per day and per
  mile, each field inherited on its own, as pay rates are.
- **PD2. Shares for the day out and the day home are separate settings** of 0,
  50, 75 or 100 percent, defaulting to 75. Rev. Proc. 2019-48 section 6.04 allows
  three quarters or another reasonable method applied consistently; so a driver
  has no shares of their own, only the company and its terminals.
- **PD3. Only company drivers.** An accountable plan is for employees.
  Contractors get a yearly report of days instead.
- **PD4. The limit is enforced, not just shown.** What is over it is its own
  taxable line. An employer that pays more and doesn't track it turns all of it
  into wages (Rev. Rul. 2006-56). Each statement is the periodic check of
  section 4.04, which wants one at least monthly.
- **PD5. Per mile is checked against days.** Miles say what is paid; the days
  those trips took, at the IRS's own shares, say how much is tax-free. Only trips
  with a night away earn it.
- **PD6. "Away" is a rest away from home, not a distance.** 7 hours in one place
  or 24 hours in all, over a midnight, with a trip in it. The tax rule is whether
  the driver needed sleep or rest away from home.
- **PD7. Home is an area** around the terminal and the driver's own place, 25
  miles by default. 6 hours there ends a time away; less is passing through.
- **PD8. Unclear days stop approval** instead of being guessed or dropped.
  Paying a wrong day is a tax problem, and dropping one shorts the driver.
- **PD9. Days are stored, not worked out when read.** Locations are deleted
  after a while; the record of a tax-free payment has to outlive them. Only the
  day's place is kept, not the track.
- **PD10. A paid day is locked** and a statement names it, so no day is paid
  twice whatever changes. Someone not on per diem has their days closed with each
  statement, paying nothing, so switching it on later doesn't reach back.
- **PD11. Terms apply to whatever isn't approved yet**, like every other rate on
  a draft. The proposal had them start with a new pay period; that would have
  meant dated versions of the terms for a case that approving first already
  covers.
- **PD12. IRS rates ship with the server,** dated, with the higher one for
  Alaska, Hawaii, Canada and Mexico by where the day ended. Unknown places take
  the lower one.
- **PD13. The books keep it apart** (5320), because only part is deductible, and
  the 1099 totals leave it out.
- **PD14. In the open core.** It is how a driver is paid, not an outside service.

- **PD15. A trip begins at its first arrival, and its crew is what the crew was
  told.** Dispatching says nothing of where anyone is, so a trip dispatched ahead
  is no reason to be away, and one entered afterwards still counts. Who was on it
  and in which truck comes from its plan's versions, so a replaced driver keeps
  the days they drove.
- **PD16. When two sources disagree on the truck, the one that went away is
  taken and the days are marked.** A driver left signed in to a parked truck would
  otherwise lose the week without anyone being told.

- **PD17. The yearly report says what it doesn't know, and gives tax figures only
  to those who can use them.** Per diem switched on in December gives a list that
  looks like a whole year, so the days counted at all are kept for each driver
  and the rest is named. Employees get no amounts: since 2018 the law allows them no deduction for
  it, made permanent in 2025 (Notice 2026-10, section 3), and what was paid
  tax-free is never deducted again (Publication 463).

## Known limits

- When a silence hides the day a driver left, only the last day it can have been
  is listed (marked); an earlier one is added by hand.
- A date on which a driver both gets home and leaves again is one day, the first
  of the two.
- Which of the two last days of a long drive home is half paid is fixed: the one
  the driver gets home.
- A trip with no locations and no times recorded at its stops counts no days.
- Business travel without a trip (a repair out of town) has to be added by hand.
