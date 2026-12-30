# Statements from a carrier you are leased to

For an owner-operator, or a small fleet, hauling under another carrier's authority. The
carrier sends a statement, usually each week: what each load paid, what was taken off,
and what it sent you. Record it and OllieFMS says whether every load paid what it should,
pays the invoices, enters the costs and keeps the books.

The decisions behind it are CX1 to CX14 in
[carrier-statements.md](../design/carrier-statements.md). It is not for the statements you
make for your own drivers: those are [settlements](settlements.md).

There is no environment variable. Upgrading runs the migration `carrier_statements`, which
adds four tables, a column on payments and, where the books are open, three accounts: 1240
*Carrier statements*, 1250 *Escrow held by carriers* and 2510 *Loans from carriers*.
Reading takes `revenue-settlements:read`, writing `revenue-settlements:write` (owner, fleet
manager and billing). A company that isn't leased to anyone can switch the
`carrier_statements` [feature](feature-switches.md) off; until a first statement is
recorded, it never speaks up.

Recording a statement approves the expenses it makes, with no `expenses:review`. If your
roles come from an external identity provider, look at who holds `revenue-settlements:write`.

## Before you start

- Have the carrier as a customer (its details, the [lease](leases.md) and its permits go with it), and its loads under it, with the carrier's freight bill
  number as the customer's reference.
- Enter as revenue on a load what the carrier should pay **you**, after its share. That is
  what the statement is compared with.
- If the carrier keeps separate accounts for you, one a truck say, give each statement its
  `accountRef`. Each account has its own running balance.

## Each week

1. **Enter it.** `POST /v1/carrier-statements` with the carrier, the last day it covers,
   the net pay and the lines, below zero for what was taken off. Lines copied from a
   spreadsheet or a CSV can go through `POST /v1/carrier-statements/preview` first.
2. **Look at the checks.** Those with `blocks` have to be put right. The rest are worth a
   look: a load paid short, a balance that doesn't follow from last week, a line that was
   on an earlier statement too, an expense that looks like the same money.
3. **Look at `effects`,** which is what recording it will do.
4. **Record it:** `POST /v1/carrier-statements/{id}/record`.
5. **Enter the day the money came** (`paidOn`), then or later.

A mistake is voided (`POST …/{id}/void`): the payment and the expenses it made go with it.
Then enter it again.

| A line | What recording does |
|---|---|
| Money for a load with an invoice | Pays the invoice. What is short stays owed |
| Money for a load with no invoice | Waits on account. Apply it when you have invoiced |
| A later correction on a load | Other income, or less of it |
| An earning for no load | Other income |
| A cost | An approved expense, dated the line's day. Name the ones you entered before in `expenseIds` and only the rest is made |
| The same, naming an expense from before the books start | Leaves account 2050 off by it: put it right with a journal entry |
| A cost given back | Lowers that cost in the books. The expense list doesn't show it |
| `escrow` | Yours, held by the carrier: account 1250 |
| `advance` | Pays off *Cards and unpaid purchases* (2050), where costs you paid with it are |
| `loan` | Pays down account 2510. Enter the loan itself with a journal entry |

What the server would do with a load's money can be changed on the draft, in `loads`:

- `settle`: pay the invoice and write off what is short, with a reason.
- `extra`: income of its own.
- `counted`: this payment is recorded already.

The server asks (`treatment_needed`) when the load's invoice took a payment entered some
other way, in part or in full: choose `counted` if it is this same money, `extra` if it is
more, or `apply` if it pays what is still owed. It also asks when an earlier statement's
money for the load still waits on account: apply that to the invoice first. When it can't tell how short one load of a
shared invoice is, or a statement's money for it still waits on account, it refuses
`settle` (`settle_unclear`): choose `apply`, and write the rest off on the invoice.

## Did every load pay?

`GET /v1/carrier-statements/loads` has each load's revenue, what statements paid for it,
and the difference: `paid`, `short`, `over`, or `missing` when it was delivered and no
statement or other payment has it. After 15 days, the longest a carrier may take
(49 CFR 376.12(f)), a missing one is on the [needs-attention list](attention.md) as
`load_not_on_statement`.

## Old statements

Enter statements from before with `historyOnly`. They are compared with the loads and
remembered for categories, and no payment, expense or entry comes of them. Record the
oldest first: the running balances are compared with the statement before.

For the first real one, the opening balance goes to *Opening balance equity*, since
nothing here says where it came from. If an earlier one is entered later, that corrects
itself.

## In the books

A recorded statement is owed by the carrier (1240) from its last day until `paidOn`; what
is left there is the balance carried forward. `GET /v1/accounting/checks` compares it with
the statements. On the cash basis nothing of it counts before `paidOn`, save the expenses you had
entered before, which keep their own day. So enter that day:
a statement left unpaid is not in the year's cash income. The day after recording, or as soon as a report is opened, the entries are
there, like those of every other record ([accounting.md](accounting.md)).
