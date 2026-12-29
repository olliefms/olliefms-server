# Statements from a carrier: decisions

A record of what was chosen (2026-12-29) for the statements a carrier such as Landstar
sends an owner-operator leased to it. Asked for by the owner
([#234](https://github.com/olliefms/olliefms-server/issues/234), from the old version's
[#396](https://github.com/olliefms/ollie/issues/396)). How to use it is in the
[guide](../operations/carrier-statements.md); the rules are in `docs/STATE_MACHINES.md`
section 64. Not the statements a company makes for its own drivers
([settlements](../operations/settlements.md)).

## What others do

- [TruckLogics](https://www.trucklogics.com/products/leased-operators) takes a leased
  operator's carrier settlements by hand or by email, and records income, deductions,
  reimbursements and escrow for a profit and loss report. It says nothing of comparing
  them with what a load was booked at.
- [ATBS](https://www.atbs.com/landstar-services), the accountant many Landstar operators
  use, sorts each statement into a monthly summary and, for more, a profit and loss
  report. People do the sorting.
- [Rose Rocket](https://www.roserocket.com/blog/us-owner-operator-settlements-truth-in-leasing-chargebacks-escrow-2026)
  writes for the carrier's side: what a lease and a statement must say.
- The law gives the operator something to check against: payment within 15 days of the
  papers, a copy of the rated freight bill where pay is a percentage, each chargeback
  itemized, and an account of escrow
  ([49 CFR 376.12](https://www.law.cornell.edu/cfr/text/49/376.12)).

**Where we improve on them:** every load's booked revenue stands beside what was really
paid, over all statements, and a delivered load that no statement paid within 15 days is
put in front of someone. A correction weeks later is traced to its load. A cost is tied to
the expense entered on the road, so nothing is counted twice. The statement's own sums are
checked, and what recording it will do is shown first and taken back by one void.

## Decisions

- **CX1. The carrier is a customer.** Its loads are already entered that way, and so are
  the invoices, credit and history that a statement settles.
- **CX2. Draft, recorded, void.** A draft changes nothing else, so an agent or a person
  can enter one and another look at it. A recorded one's figures never change: void it and
  enter it again.
- **CX3. It must add up.** Opening balance + lines = net pay + closing balance, or it is
  not recorded. A balance carried between statements is kept for each account.
- **CX4. A line is an earning or a deduction, with a category we already have:** the
  revenue line types, or the expense categories and three that are no cost: escrow,
  advance and loan. The words printed are kept, since carriers invent new ones.
- **CX5. Freight bills find their loads** by our number, the customer's, the invoice's and
  a stop's, only among this carrier's loads and only when one fits. Else a person picks.
- **CX6. Categories are remembered.** The same words from the same carrier get the
  category they were last recorded with; the first time, a guess, marked as one.
- **CX7. The money for a load pays its invoice.** What is short stays owed until someone
  writes it off. With no invoice yet it waits on account. A later correction, up or down,
  is income of its own and doesn't reopen an invoice.
- **CX8. A load paid already is asked about,** never guessed at: the statement may be that
  same payment, or more money. The same goes for one paid in part by a payment entered some
  other way. After an earlier statement that covered the load it is plainly a correction.
  On an invoice for several loads, each load answers for its own part only, and nothing is
  written off when other money on the invoice makes that part uncertain. A payment of just
  this much that is on no invoice is pointed out.
- **CX9. A cost becomes an approved expense,** or names the ones entered before; the part
  they don't cover becomes one more. An expense is on one live bill or statement at most.
  An unnamed expense that looks the same is pointed out. Money given back lowers the cost
  in the books only, for an expense is never below zero.
- **CX10. Recording needs `revenue-settlements:write` alone,** although it approves
  expenses, which billing may not otherwise do. The carrier took the money already: there
  is nothing left to approve.
- **CX11. The carrier owes it until it pays.** The books get an account for that (1240),
  one for escrow carriers hold (1250) and one for their loans (2510), and the ninth check
  of the books against the records. On the cash basis it counts from the day the
  money came, the costs it made included, so a statement of December paid in January is next year's income. One that
  came to nothing counts from its last day, for nothing will be paid.
- **CX12. History only.** Statements from before can be entered to compare loads without
  touching money that is in the records already.
- **CX13. A feature of its own,** `carrier_statements`, on like the rest. It says nothing
  until a carrier's first statement is recorded.
- **CX14. No reading of a carrier's own PDF.** Formats of one vendor are premium
  ([ADR 0002](../adr/0002-modules-and-tenancy.md)), and reading scans was dropped. Lines
  can be pasted from a spreadsheet, and an agent that reads the PDF sends them in one call.

## Left for later

A statement's other income is in the books but not in the revenue of
`GET /v1/performance`, which counts what loads were booked at. A statement's year to date
and escrow balance are kept as printed and not checked: carriers count them differently.
