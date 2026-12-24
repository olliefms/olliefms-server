# Feature switches: decisions

A record of what was chosen on 2026-12-23, and why. How to use it:
[switching features off](../operations/feature-switches.md). The rules are in
docs/STATE_MACHINES.md section 58.

The owner asked whether customers can turn off features that don't matter to their business.
They could not: the apps show what a person's scopes allow, so a one-truck operator leased to
a large carrier saw factoring, fuel tax and receivables that the carrier does for them.

## What others do

Read on 2026-12-23:

| Product | Switching features off |
| --- | --- |
| [Verkada](https://help.verkada.com/command/organization-settings/manage-your-admin-page-settings/feature-manager) | An administrator can switch features off for the organization. The page doesn't say what becomes of the data, or whether the API refuses too |
| [QuickBooks Online](https://quickbooks.intuit.com/learn-support/en-us/reports-and-accounting/how-to-turn-off-inventory-tracking/00/740761) | Inventory can be switched off; its accounts and items stay. The page mentions no warning about what is unfinished |
| [Samsara](https://kb.samsara.com/hc/en-us/articles/360045924671-Configurable-Fleet-Settings), [Fleetio](https://help.fleetio.com/en_US/settings-overview) | Many fleet settings. The pages read don't say whether a whole feature can be switched off |

**Where we go further:** the switch means the same everywhere (apps, API, agents, tablets,
reminders, dispatch checks) and not only in the menu; it says what is unfinished before you
switch; and what a feature needs in the background goes on being gathered, so switching
back on leaves no hole.

## Decisions

- **FS1. Fourteen features, each a part of a business someone else may do.** Loads, trips,
  customers, facilities, drivers, equipment and documents are not among them: every other part
  stands on those. Tablets have [their own switches](truck-tablets.md).
- **FS2. Off means refused, not only hidden.** An agent or an integration never sees a menu. If
  only the app hid it, an old integration would go on writing invoices nobody looks at.
- **FS3. Reading goes on.** Old records are the company's, and the law wants some kept for years.
  Refusing to show them would make switching off feel like deleting. It is no secret, either:
  scopes still decide who may read.
  Taking something back goes on too: voiding an invoice, reversing a payment, reopening a
  statement, revoking a link. Without that a dispatcher could not cancel an invoiced load, and
  would need the owner to switch invoicing on for it.
- **FS4. Nothing is changed or deleted,** so switching on again brings everything back. There is no
  tidying up on the way out that could go wrong.
- **FS5. Reminders stop, records of what happened don't.** The point of switching off is not to be
  bothered. A notice about something done while it was on still arrives.
- **FS6. Background gathering goes on.** Truck positions for fuel tax and postings to the ledger can't
  be made up afterwards. The cost is a little work nobody sees.
- **FS7. Needs are explicit, and never followed silently.** Switching off `expenses` with `ifta` on is
  refused and names both. Switching four things off because someone asked for one would be a
  surprise. Accounting needs invoicing because its income is the invoices.
- **FS8. What is unfinished is a warning, not a refusal.** A company with one old unpaid invoice may
  well want receivables gone. The one refusal is factoring while a customer or an open
  invoice is told to pay a factor, because then money would go to the wrong place with nobody able to see it.
- **FS9. Safety that is not the company's choice stays.** Licence, medical card, registration, annual
  inspection and out of service hold back a trip whatever is off. Permits and insurance records
  belong to `compliance` and go with it: a lease operator's carrier holds those.
- **FS10. A signed inspection is never lost.** Drivers sign without signal. A report signed before the
  switch is taken however late it comes, from a tablet too, and so is a review.
- **FS11. Brokers see a pause.** A tracking link says "paused", as for a single load, and works again
  later. What happened in between is not sent as a burst.
- **FS12. New features are on.** Only what is off is stored, so an upgrade never hides something, and a
  company that chose nothing has no row. A route added under a feature follows it by its path; a
  test fails for one that is neither the core's nor a feature's.
- **FS13. The company's own setting, `system:admin`.** No new scope. Its owner, an agent of theirs or a
  service account sets it; an operator sets it when making the company, in the same
  transaction, so there is never a company half set up.
- **FS14. Everyone may know what is on.** `GET /v1/me` has it for any caller, tablets included, since every
  app has to lay out its menu.

These switches are not what a plan includes. A company switches off what it doesn't want, and can
switch it on again itself. Selling fewer features would be a different thing, and none
is planned in the open core.

An independent review before the merge found no way from one company into another and none round
the refusals. It did find that a tablet's late inspection was refused, that open invoices could be
left telling customers to pay a factor, that an invoiced load could not be cancelled, and nine
smaller things. All are fixed, or said in the guide.
