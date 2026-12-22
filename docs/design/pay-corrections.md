# Pay corrections: decisions

A record of what was chosen (2026-12-22) for fixing a driver's pay after a
trip is closed, approving a statement at the figures reviewed, and what an
escrow account's target and minimum do. The rules themselves are in
`docs/STATE_MACHINES.md` (TR9, TR11, TR15, TR17, ST-I3, ST-I5, ST-I8); how to
use them is in the [trips](../operations/trips.md#correcting-pay-on-a-closed-trip)
and [settlements](../operations/settlements.md) guides.

A completed trip refused every pay change, so filling in a missing rate meant
reopening it, changing it and completing it again. A dropped connection
between those steps left the trip open and off the driver's draft statement,
and the trip lost who completed it and when. A cancelled trip could not be
fixed at all, and its unknown pay blocked every new statement of its driver.

- **PC1. One call, and the trip stays closed.** `PATCH /v1/trips/{id}/pay`
  sets miles, rates and hours on a completed or cancelled trip in one
  transaction. Completion and cancellation keep their time and person. On an
  open trip it answers 409 `trip-state`: there `PATCH /v1/trips/{id}` works,
  with `trips:write`.
- **PC2. It needs `pay:write` alone.** After a trip is closed its miles are
  what pay is worked from. They also split revenue by truck and driver in the
  profit reports, so a correction moves those figures too, as it should. The scope's holders do not change (owner and fleet manager),
  so whoever approves statements still cannot set what they come to, unless
  they hold both.
- **PC3. Each value comes with the one that was read.** The body's `was`
  names every value being changed as the caller saw it, and one that is
  different now refuses the whole call (409 `trip-pay-changed`, naming it). A
  record version was the alternative; it would refuse a rate because somebody
  edited a note. A value already as asked passes, so a call whose answer was
  lost can be sent again without an Idempotency-Key.
- **PC4. A rate can be one driver's.** `driverRates` on a trip wins over the
  trip's `payRates`, for one driver of a team, on open trips
  (`PATCH /v1/trips/{id}`) and closed ones. Before, a trip rate that filled in
  one driver's pay also replaced the co-driver's own. `pay[].rates` says
  `trip_driver` where it applies. It goes with the driver when they are taken
  off the trip, as their entered hours do.
- **PC5. The settlement lock is per driver where the change is.** Miles and
  `payRates` pay everyone on the trip, so any approved statement counting it
  refuses them. `driverRates` and `paidHours` are refused only when that
  driver's pay is on an approved statement: a co-driver paid last week does not
  hold up this one's correction. On a relay, `loadedMiles` also decide the
  other legs' share of the load, so they are refused while an approved
  statement paid a percentage by them; otherwise the legs together would be
  paid more or less than the whole load.
- **PC6. Approval can name what was reviewed.** `POST …/approve` takes
  `earnings`, `deductions`, `netPay` and `carriedOut`, compared with the
  figures about to be stored, under the locks that keep them still. Net pay
  alone misses changes: two different shortfalls both show 0, and a loan or
  escrow deposit takes up extra pay. All are optional, so existing callers
  keep working; a client that shows a draft should send all four.
  The existing slug `settlement-changed` says so, now with the new figures.
- **PC7. An escrow target is enforced.** Deposits fill the account up to
  `targetAmount`, the last one in part, and stop. A withdrawal makes
  room and they start again on the next statement; on the same one, a driver
  paid $60 for tires would have the $60 taken straight back. Nothing more is
  taken from a driver whose `terminatedOn` is by the period's end, target or
  not, since the fund is then due back. Interest and opening
  balances are never refused. Taking more than the agreed fund from a leased
  driver is the error worth preventing, and nobody should have to remember to
  archive a deduction.
- **PC8. An escrow minimum is enforced at approval, with two ways out.** A
  withdrawal that leaves less than `minimumAmount` is refused (409
  `escrow-minimum`), like one past the balance. It does not apply once the
  driver's `terminatedOn` is by the period's end, because the fund must then be returned within 45
  days (49 CFR 376.12(k)), and the office can lower or clear it, which is on
  record in the account's events. An account below its minimum that is only
  being paid into is never refused. A minimum above the target is refused
  (400), since deposits would stop short of it.
- **PC9. `driverNotes` stay fixed once approved.** They print on the statement
  the driver was sent. Only the description of `settlements.update` was wrong,
  and it now says so; `internalNotes` change at any time.

## Compared with other products

From their public help pages on 2026-12-22:

- [Alvys](https://docs.alvys.com/help/accounting-settlements/driver-settlements-faq)
  lets miles and trip value be edited from the draft statement, which works
  out again; a generated statement is reverted first. Splitting a team's pay
  unevenly is not directly supported: each statement is adjusted by hand.
- [Alvys escrow accounts](https://docs.alvys.com/help/accounting-settlements/escrow-accounts.md)
  have a maximum and a minimum balance. The maximum is "a reference threshold
  only": deposits go on until somebody edits or removes them. The minimum
  raises an alert.
- [TruckingOffice](https://help.truckingoffice.com/hc/en-us/articles/8693443049620-How-do-I-change-the-driver-pay-for-previous-trips)
  has each earlier trip opened and saved again to take a new rate.

Where this is better: a correction cannot overwrite somebody else's, a team's
drivers can be paid different rates on one trip, an approval stores the totals
the approver saw or nothing, and a full escrow account stops taking the
driver's money by itself.
