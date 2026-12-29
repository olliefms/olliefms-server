# Driver bonuses: decisions

A record of what was chosen (2026-12-26) for bonus pay, asked for by Jim, who saw
the [proposal](https://claude.ai/artifact/8jTYr24i2aHb8V4xP7Kp1R) first and decided
that it is free for everyone. How to use it is in the
[bonus guide](../operations/bonuses.md); the rules are in `docs/STATE_MACHINES.md`
section 62.

## What others do

- **Carriers** mostly pay cents a mile or a set amount, for a month, a quarter or an
  event. [MTS](https://www.mtstrans.com/driver-bonuses) pays 2 cents a mile when fuel,
  idling, safety and on-time targets are all met, and $75 a clean inspection;
  [Barr-Nunn](https://blogs.barr-nunntruckingjobs.com/best-paying-otr-trucking-companies/)
  pays quarterly set amounts and $150 for each year worked.
- **McLeod** sends the scores of its driver scorecard to payroll, and **EBE** can put a
  bonus on the settlement when targets are met
  ([CCJ](https://www.ccjdigital.com/business/article/14928613/performance-based-driver-pay-part-2-feedback-automation-drive-results),
  an older article).
- **Motive** gives points for safe driving and pays rewards to its own card, apart from
  the pay statement.

**Where we improve on them:** the rules, the score, the proof and the pay statement are
in one place. A driver sees the very stops and trips that counted against them while
there is still time to do better, the office can excuse what the driver couldn't help,
and a company can try a program on past months before it promises anything.

## Decisions

- **BN1. One mechanism, not a list of bonus types.** Who, period, musts, extras and pay
  make up every scheme we found but a contest. Safety, fuel and the rest are only labels.
- **BN2. No ranking of drivers against each other.** A driver should control their own
  result.
- **BN3. Musts and extras.** Missing a must pays nothing; each extra pays by itself, at
  the best step reached. All-or-nothing is there for who wants it, and isn't the only way.
- **BN4. Targets never change on the way.** Rules are kept in versions, and a change
  counts from the next period. An installment is what was promised on the day of hire.
- **BN5. Results are worked out when read; only decisions are stored.** Nothing has to be
  kept in step when a trip is corrected. A decision keeps how it was worked out.
- **BN6. Nothing is paid without approval, or taken back without a person.** Approval names
  the amount that was seen and is refused if it changed. A record that changes later puts
  the bonus back in front of the office, and leaves the pay alone.
- **BN7. A driver safety record,** for the server had nowhere to put an accident, a roadside
  inspection, a violation or a complaint. Records are voided, never deleted. It is the
  core's, not the compliance feature's: a company that switches that off still has accidents.
- **BN8. Measures of other systems are a value for a driver's month,** typed in or sent.
  Averages are weighed by the miles of each month, fuel economy by gallons. Fuel is
  recorded by truck, so the server can't tell a driver's own. Automatic feeds are premium.
- **BN9. Missing is not failing.** With nothing to measure a must is met and an extra pays
  nothing. With something still missing the result waits and says for what; the office may
  pay an amount by hand, with a reason.
- **BN10. Late stops and late paperwork can be excused** by the office, and then leave the
  count altogether, so that nobody has to speed to save a bonus after a shipper held them.
- **BN11. Reporting never counts against a driver.** No measure counts defects, injuries or
  reports made. An accident counts only once the office judged it preventable (29 CFR
  1904.35 and OSHA's letter of 11 October 2018).
- **BN12. An approved bonus is an ordinary pay adjustment** of kind `bonus`, dated the last
  day of its period. Statements, holds, the lock and the books work as they do for any
  other. It changes only through the bonus.
- **BN13. A percent is of trip pay,** at the full rates whatever
  per diem took from it, and never of per diem, reimbursements or other extras. A
  mile is a mile of a completed trip, and each of a team gets all of them, as in their pay.
- **BN14. A period without a trip pays nothing,** so that a set amount for "no accidents"
  isn't paid for a month at home.
- **BN15. Who a program is for** is a list for each kind (classification, driver, fleet), all of
  which a driver has to fit, answered in one function (`meant`). Terminals are left out:
  pay is moving away from them. A bonus already decided isn't asked again, so moving a
  driver changes nothing that was approved.
- **BN16. Company drivers by default.** A company that includes owner-operators says so.
- **BN17. Programs are set with `pay:write`** and decided with `driver-settlements:write`,
  the same split as pay rates and statements. The safety office keeps the safety record
  without seeing pay.

- **BN18. Sign-on, referral and anniversary bonuses are paid once for a driver,** also when
  their hire date changes. A corrected date and a second hiring look the same in the
  record, and paying twice is the worse mistake; a new sign-on bonus is added by hand.

Added 2026-12-26, when Jim set up the pay of a dedicated fleet (a weekly minimum, and a
weekly safety bonus on top of it):

- **BN19. `pay_period` follows each driver's own pay schedule,** that of their pay plan or
  the company, so a weekly bonus is on the statement of its week and a company that pays two
  groups by different weeks needs one program. Without a schedule it is the week from Sunday
  to Saturday, rather than nothing without a word. A program may begin and end on any day; a
  period is cut to it.
- **BN20. No day is paid twice when a schedule changes.** Pay periods are worked out from the
  schedule of today. What was decided keeps its days, and the new periods are cut by them.
  A set amount and the highest amount are for the
  share of the days that are left, or a change of schedule would pay them again for each
  piece. The other way, keeping every schedule a driver ever had, needs a history that pay plans
  don't have.
- **BN21. A must can look back,** such as no preventable accident in 90 days up to the
  period's last. It is part of the rule, and the standing is worked out from the safety record:
  there is no green or red switch on a driver for someone to forget. Voiding a record, or
  finding it not preventable, clears the driver at once and shows the weeks it cost them, and
  everyone sees the day a driver is clear again (`clearOn`). A new driver starts clear.
- **BN22. The office still approves each week,** all drivers at once if it likes. A payment
  without anyone looking is what BN6 is against, and an accident is often judged days later.
- **BN23. Not by terminal.** A dedicated group is a [fleet](fleets.md) with a
  [pay plan](pay-plans.md) of its own: the plan has the weekly minimum, and the bonus names
  the fleet or the plan.

**Where these improve on others:** a driver who lost a bonus sees which record did it and the
date it stops counting, in the app, and the date moves by itself when the record is corrected.

## Not done

- Overtime. A promised bonus raises the overtime rate of a driver who is owed overtime (29
  CFR 778.209); the statement names the period so that payroll can work it out.
- What a driver was classified as, or which fleet they were in, in an earlier month isn't kept. A bonus not decided yet
  goes by what they are now, as minimum pay does. By the week this matters more, so the guide says
  to finish the last weeks before moving a driver.
