# Tolls plaza by plaza: decisions

A record of what was chosen for toll charges, transponders and toll company
files (2026-12-29) and why. The issue is #235, from the previous version's #398. How to use
it: [operations/tolls.md](../operations/tolls.md). The states: STATE_MACHINES
section 65.

A toll was an expense category: somebody typed the month's Bestpass bill in as
one sum. Nobody could say which truck, driver or trip it was for, which plaza
cost what, or whether a charge was right.

## What others do

| | Takes in | Matches to | Checks |
| --- | --- | --- | --- |
| Alvys | Bestpass every night, [PrePass by CSV](https://docs.alvys.com/help/integrations/prepass-toll-integration) | [The truck](https://docs.alvys.com/help/integrations/bestpass-toll-integration), by transponder or plate; not a trip or driver. Two tolls at one plaza in the same minute can become one | None described |
| Bestpass, PrePass | Their own tolls | The transponder | [Duplicates, plate mismatches, tolls above the usual](https://www.freightwaves.com/news/the-most-useful-part-of-a-toll-charge-is-not-the-amount), as a service |
| MapUp TollMatch | Statements and GPS | The truck's track | [Twelve kinds of error](https://www.mapup.ai/products/tollMatch), as a separate paid product |

**Where we go further.** A toll is matched to the trip and the driver as well as
the truck, from what the records say of that very minute. It is checked against
the truck's own positions at no extra charge. One that looks wrong can't reach an
owner-operator's pay before a person has looked. Two like tolls are never made
into one. And a toll already typed in as part of a sum is not counted twice.

## Decisions

- **TL1. The expense stays the only money.** A toll charge is detail behind an
  ordinary `toll` expense, and moves no money itself. Review, chargebacks,
  statements, the ledger, trip costs and totals go on as they were, and a
  company that types its tolls in as one sum may keep doing so.
- **TL2. An account, its transponders, its files.** An account is one with a toll
  company or service. A transponder has a dated list of the vehicles it was in,
  so a tag moved from truck 12 to truck 15 puts last week's tolls on truck 12. It
  is in one vehicle at a time.
- **TL3. Paying into a prepaid account is no cost.** The tolls it pays for are, so
  replenishments are kept apart, and the account shows what it should hold.
  Counting both would double every toll.
- **TL4. Files are CSV, or lines from a program.** The headings Bestpass, PrePass
  and the E-ZPass agencies use are known. Others are named once and kept with the
  account. A preview shows what was read first. A file taken in twice, or two that
  overlap, add nothing twice: a toll is known by the service's id, or by its
  minute, place, tag and amount. Its time counts as the file gives it, so a time
  zone put right later doubles nothing; a column that only numbers rows is refused as the id. Tolls alike in every way are counted, never
  merged. Whether a file writes tolls below zero is remembered from the first file that
  shows it, and asked for when it is unclear: a wrong guess turns costs into credits. A new amount for a known id replaces the old one until an expense
  counts it; after that it is reported (`differs`).
- **TL5. The transponder says which vehicle, then the plate, then the unit
  number.** Where two of them disagree the toll is `wrong_vehicle`. A number two
  vehicles in use share says nothing.
- **TL6. The records say who and what for.** The truck's trip under way at that
  minute, and who sat in it. A trailer's tag counts for the truck that pulled it.
  A toll with a day but no time is matched only to a driver who had the truck all
  day, and to that day's only trip. A vehicle a person names stays, whatever is matched later.
- **TL7. The truck's positions are a witness.** `truck_elsewhere`: more than 25
  miles from the plaza all along. `truck_parked`: it didn't move. A statement's
  clock can be hours off (another time zone, posted late), so three hours either
  side count, and a gap of over 45 minutes in the positions means no verdict. The verdict is kept, because
  positions are deleted in time. Most files don't say where a plaza is; without
  that, only `truck_parked` is judged. `confirmed` means it was within 5 miles.
- **TL8. What looks wrong waits for a person.** `duplicate`, `wrong_vehicle`,
  `truck_elsewhere` and `truck_parked` keep a toll out of expenses until somebody
  says it is right (`ok`). That holds for the charge as they saw it: another
  vehicle, driver, amount or doubt, and it waits again. `disputed` keeps it out too. `billed_by_plate` (dearer, though
  the truck has a transponder) is shown and holds nothing up: it is still owed.
- **TL9. One expense a trip.** Tolls on no trip make one for each vehicle, driver
  and month. It is submitted and reviewed like any other, and an owner-operator's
  is charged to them by the usual rule. The plazas count as the paper behind a
  deduction (49 CFR 376.12(h) asks for how it was worked out). The statement itself is
  never linked to a driver's expense: it shows other drivers' tolls. Money back for a
  trip already booked comes off another expense of the same vehicle and driver; for one held back, it waits too.
- **TL10. Not twice.** Where a toll expense without plazas is there already for
  the same trip, or the same truck and days, making expenses stops and names it. What was
  seen in a dry run can be held to by its amount (`expectedAmount`).
  Tolls can be put under that expense instead, when they come to its amount to the
  cent, so nothing about its review or anyone's pay changes. A carrier's
  deduction is broken down the same way.
- **TL11. An expense made from tolls follows them.** Its amount, payer, day, driver,
  vehicle and trip can't be changed by hand. Deleting or voiding it frees the
  tolls to be put right and made into one again.
- **TL12. Drivers see their own.** A driver sees the tolls behind their own
  expenses and of the trucks they drove, not what the office thinks of them.
  Accounts, tags, files and totals are the office's. No new scope: whoever records
  expenses handles tolls, and the `expenses` switch turns both off.

## Left out

- **A feed from Bestpass or PrePass.** It sends data to an outside service, on the
  customer's contract. A program can already send lines through the API.
- **Vehicle class and price checks.** They need every agency's rate tables.
- **Excel files.** Save as CSV first.
