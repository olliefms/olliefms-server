# Drivers paid back outside a statement: decisions

A record of what was chosen (2026-12-31) for expenses a driver was paid back
for some other way than a settlement statement, and why. How to use it: the
[expenses guide](../operations/expenses.md#paid-back-outside-a-statement). The
rules: STATE_MACHINES section 67.

An approved expense the driver paid for the fleet went on every draft until a
statement counted it. Money already sent by bank transfer could not be
recorded: holding the expense over had to be repeated on every draft, calling
it company-paid was untrue, and a deduction against it cluttered the pay
record. One forgotten hold paid the driver twice.

## What others do

From their public help pages on 2026-12-31:

| | Records a payment made elsewhere | Date and reference | Several at once | Taking it back |
| --- | --- | --- | --- | --- |
| [Expensify](https://help.expensify.com/articles/expensify-classic/send-payments/Reimbursing-Reports) | "I'll do it manually", on a report | Not described | No | Not described |
| [Zoho Expense](https://www.zoho.com/expense/help/reports/reimburse-reports/) | Recorded with the account it was paid from | Notes and a reference; a date when several | Yes | Yes, with a reason; the record is deleted |
| [Alvys](https://docs.alvys.com/en/help/accounting-settlements/driver-settlements.md) | Not described for a driver's reimbursement | | | |

**Where we go further.** The payment is one record that matches the bank's one
transaction, whatever number of expenses it covered, and its amount is checked
against them. The driver's open draft drops them at once, and a draft reviewed
before that can't be approved at the old total. Taking it back keeps the record
and the reason. The office says whether the books post it.

## Decisions

- **PO1. A payment is a record of its own,** with the day, the method, a
  reference and the expenses it covered. A date and a reference on each expense
  would have lost that eleven of them were one bank transaction.
- **PO2. Not a back-dated statement.** The other way asked for was a
  reimbursement-only statement that may overlap others. It would take a number,
  a PDF and a pay date for something that was not payroll, and the rule that a
  driver's periods never overlap keeps other sums right (minimum pay, per
  diem).
- **PO3. The expense stays what it is:** approved, reimbursable, paid by the
  driver, with its card. `payEffect` still says reimburse; `reimbursement` says
  how that was done.
- **PO4. In full.** A payment pays back the approved part of each expense. A
  driver who agreed to less has the expense reviewed again at less first.
- **PO5. One driver a payment.** All its expenses are recorded, or none. When
  one bank transfer paid an owner for several drivers' expenses, record one
  payment for each driver with the same reference.
- **PO6. The amount can be checked.** With `amount`, a sum that differs from
  what the expenses come to is refused, which finds the one left out.
- **PO7. Nothing is posted unless asked.** The books are often kept elsewhere, and
  have the payment already, so `inBooks` is false when left out: no entry. The built-in books then go on showing the expenses in *Driver
  expenses to settle*, which only the server posts to. With `inBooks` the
  payment posts like a statement's: out of the bank, clearing that account, and
  on the cash basis the costs count that day.
- **PO8. It locks the expense** as an approved statement does. Changing it,
  reviewing it again or voiding it waits until the payment is undone; notes and
  receipts still change.
- **PO9. Undone, never edited or deleted.** A wrong date is undone and recorded
  again. The expenses are owed again and the next draft counts them.
- **PO10. The pay office records it.** It decides whether a driver is still
  owed money, so it needs `driver-settlements:write`, not `expenses:review`,
  which dispatchers hold. No new scope.
- **PO11. The history is the expense's.** Recording and undoing each write
  `expense.updated` on every expense, with the payment before and after. The
  reason for an undo is on the payment only, because dispatchers read an
  expense's history but not how a driver was paid. The driver sees the payment on their own expense.
- **PO12. What is owed can be listed:** `GET /v1/expenses?owedToDriver=true`.
- **PO13. The database refuses a second payment too.** During an upgrade, or
  after going back a version, an older server doesn't know of these payments. A
  trigger refuses the statement line it would write, so its approval fails
  instead of paying the driver twice.
- **PO14. The driver is told** (added 2026-12-31): one alert per payment,
  `expense.reimbursed`, whatever number of expenses it covered, so they can tie
  the money in their bank to their receipts. An undo tells them that the
  expenses are owed again, without the office's reason. A payment dated more than
  30 days before it was recorded is an old one put on record: neither it nor its
  undo is told. Nor is a
  payment the driver recorded, nor one for a driver who settles through another:
  that one got the money.

## Left out

- **Deductions settled outside a statement** (a driver who hands over cash for a
  chargeback). Nobody has asked; an adjustment covers it.
- **Finding the bank's transaction by itself.** Bank reconciliation matches a
  payment that is in the books.
