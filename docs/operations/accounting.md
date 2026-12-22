# Accounting

The admin and deployer guide to the built-in books: a general ledger that
follows what the server already records. The decisions are AC1 to AC16 in the
accounting decisions record, AP1 to AP4 for vendors and bills.

**What it does.** Once the books are open, every issued invoice, payment,
short pay, write-off, refund, reviewed expense, driver statement, advance,
escrow entry and factoring entry posts by itself, balanced, to a chart of
accounts made for trucking. Change or void the record and the books follow. A
person writes entries only for what no record says: loans, depreciation,
owner's draws, opening balances.

**What it does not do yet.** Bank reconciliation, payroll taxes and tax
returns. Costs the company paid sit in *Cards and unpaid purchases* (2050)
until a bill takes them or someone writes the card payment. Have an accountant look
at the chart and the first month before relying on it.

## Upgrading

Migration 0068 (`0068_accounting`) adds nine tables, each with tenant row-level
security, and triggers on the invoice, payment, expense, settlement, pay
adjustment, escrow and factor entry tables. Adding the triggers waits for
writes under way on those tables. Nothing posts until the books are opened;
until then a trigger only checks whether they are. There are no settings and
no outside services. Turning the feature off is not opening the books.

Migration 0069 (`0069_payables`) adds five tables for vendors, bills and their
payments, and a vendor column on ledger lines. Books already open get the
account *Accounts payable* (2000, or `2000-` and a few letters when the fleet
has a 2000 of its own; renumber it freely). No settings.

Two new scopes, `accounting:read` and `accounting:write`:

- **Built-in identity provider:** owners, fleet managers and billing hold both.
  People get them at their next token.
- **External identity provider:** add the two scopes and grant them as above
  ([identity-providers.md](../identity-providers.md)).

Whoever reads the books reads all of them, driver pay and customer balances
included.

The `accounting.tick` job (default lane, one job for the instance) runs every
minute and posts what changed for each tenant. Reports post what is waiting
before they answer. Each says in `notPosted` how many changed records it leaves
out: 0, except for a while after a large import or opening, and while a record
can't be posted. With `JOBS=off` on
every instance, posting happens only then.

## Opening the books

`POST /v1/accounting/books {startsOn}`. Choose the first day of a fiscal year
or month. Optional: `fiscalYearStartMonth` (1), `basis` (`accrual` or `cash`,
what reports use when not asked), `accrueRevenue` and `accrueDriverPay` (both
true, see closing).

- Everything dated from that day posts in full.
- What happened before it leaves only its balances (unpaid invoices, customer
  credit, unpaid statements, advances, escrow, what factors are owed), dated
  the day before against *Opening balance equity* (3900). Old bank movements
  do not: enter each other opening balance yourself (`POST
  /v1/accounting/entries` dated the day before `startsOn`, against 3900), from
  the trial balance of the old books. When 3900 is right, move it to *Owner's
  capital* or *Retained earnings*.
- Receivables owed from before OllieFMS are entered as invoices (delivery
  method `none`, dated when issued), never as a manual entry.

The first posting runs in the background; `GET /v1/accounting/books` shows
`posting.waiting`. `startsOn` can be moved while no month is closed.

## Accounts and posting rules

`GET /v1/accounting/accounts` lists the chart; rename, renumber, add and
archive freely. Accounts with `controlledBy` follow records (receivables,
customer credit, driver pay payable, escrow, advances, factoring and so on):
only the server posts to them, so they always equal those records.

`GET /v1/accounting/rules` says which account each kind of movement goes to:
each revenue line type, each expense category, pay by driver classification,
each deduction, factoring fees. `PUT /v1/accounting/rules/{key} {accountId,
from?}` moves one from a day on, and posts again what is dated from that day.
Closed months keep what they had.

## Entries

`GET /v1/accounting/entries` is the journal: every entry with its lines, the
record it came from (`source`), and what reversed it. Entries are never
changed or deleted, in the database either; a correction is a reversal and a
new entry. `POST /v1/accounting/entries` writes one by hand, and `POST
…/{id}/reverse` takes a manual one back. An entry posted from a record has no
reverse: change the record.

## Vendors, bills and payments

All under `/v1/accounting`, once the books are open. They record; no money is
sent.

- `vendors`: name, terms, the account their bills usually go to, and the Form
  1099 box, if their payments are reported.
- `bills`: the vendor's own number (one live bill each, so nothing is paid
  twice), its date, and lines. A line is a cost of its own (`amount`,
  `accountId`, a truck, trip or load), or names a reviewed expense already recorded
  (`expenseId`): then the cost is not counted again, and the expense moves from
  *Cards and unpaid purchases* to what is owed to the vendor. `GET
  payables/expenses` lists the company's expenses on no bill yet. A fuel card's
  statement is a bill to the card company made of the fuel expenses on it.
- `bill-payments`: one payment over one or many bills of a vendor, from the
  bank account or the one named. A credit memo is a payment with the method
  `vendor_credit`: name the account it takes back. A credit larger than what is
  owed waits until there is a bill for it.
- To correct one, `PATCH` a bill (its lines only while nothing was paid on it)
  or void the payment or bill. A void counts from the day it is made.
- `GET bills?dueBy=` is what to pay next. `GET payables/aging?asOf=` is what
  was owed on any day, by age.

An expense on a live bill is fixed: changing or voiding it is refused
(`accounting-state`) until the bill is void or no longer names it. Notes and
receipts can still change. An expense from before the books start may be on a
bill inside them; include it in the opening balance you enter for 2050, or
2050 is left with the opposite balance.

A payment is not dated before its bill. Once a payment was made on a bill,
void or not, the bill's lines are fixed; void both and enter it again.

On the cash basis a bill counts when it is paid, in the proportions of its
lines. An expense on it counted when it was incurred, as before.

`GET reports/1099?year=` totals what each vendor marked with a box was paid,
and each owner-operator's gross pay on statements paid in the year (before
deductions, without receipts paid back). Whether a driver was an
owner-operator is taken as it was when the statement was posted. Card payments are shown apart, since
the card company reports those. `notOnBills` is what was spent under the
vendor's name with no bill: enter a bill for it if it was paid by check or
transfer. The threshold is $600 through 2025 and $2,000 for 2026; from 2027 it
follows inflation, and `thresholdFinal: false` means look the figure up. A
taxpayer number is never stored, and the forms are filed elsewhere. Have an
accountant decide who gets one: payments to a lawyer, for example, follow
other rules.

## Closing a month

1. `GET /v1/accounting/close` is the checklist for the next month: records
   that could not be posted (these stop the close), expenses to review, draft
   statements, loads delivered and not billed, trips delivered and on no
   statement, trips
   whose pay can't be worked out, and the checks below.
2. `POST /v1/accounting/close {through?, note?}` closes through the last day of
   a month. It books revenue delivered and not billed (to *Delivered, not
   billed*, 1150) and driver pay earned and on no statement (*Accrued driver
   pay*, 2250) on that day, and takes both back out the next day, when the
   real invoice and statement replace them. This happens on the accrual basis
   only; the two settings turn it off. A fleet that bills or settles outside
   OllieFMS should turn that one off, or every load ever delivered counts as
   unbilled. Other changes wait while a close or reopening runs: usually well
   under a second, longer with thousands of unbilled loads.
3. From then on nothing is dated in the month. When a record of that month
   changes, the difference is dated the first open day and keeps the day it
   is about (`belongsOn`); `GET /v1/accounting/entries?late=true` lists these.

`POST /v1/accounting/reopen {reason}` takes back the last close, and moves the
changes that had to wait to their own days. Each close and reopening stays on
record (`GET /v1/accounting/closes`).

Escrow interest, short pays and expenses count on the day given on the record;
a void counts on the day it was made, in the default terminal's time zone.
Moving that terminal to another zone moves nothing by itself, but a void near
midnight may move by a day when its record next changes, and `checks` counts
it in the new zone at once.

## Reports

All under `/v1/accounting/reports`, on either basis (`basis=accrual|cash`):

- `trial-balance` and `balance-sheet` as of any day. Profit of earlier fiscal
  years shows in *Retained earnings* with no closing entry.
- `profit-and-loss` over any period, whole or by `month`, `customer`, `truck`
  or `driver`. By truck or driver a load's revenue is shared over the trips
  that carried it by loaded miles, and income, cost and profit are given per
  mile. Column `key: null` is what belongs to no truck or driver.
- `GET /v1/accounting/accounts/{id}/ledger`: one account's lines with a running
  balance.

On the cash basis revenue counts when a payment is applied to an invoice,
driver pay and reimbursed costs when the statement is paid, and costs the
company paid when they were incurred.

`GET /v1/accounting/checks?asOf=` works out receivables, payables, customer
credit, advances, expenses to settle, driver pay, escrow and factoring again from their
own records and compares. `difference` is 0 when they agree. A closed month's
balance differs from its records by `postedLater`, the changes made after it
was closed.

## Books kept elsewhere

`POST /v1/accounting/exports {through, basis?}` takes every entry not exported
yet as one batch, and `GET /v1/accounting/exports/{id}/csv` downloads it: one
row a line, with journal number, date, account, debit, credit, description and
name, the columns journal imports ask for. An entry is in one batch per basis,
so nothing is carried over twice; a later change arrives in the next batch as
a reversal and a new entry. Create the accounts there first, with the same
names. Some programs want a customer on every receivable line, or refuse
several receivable lines in one entry; import into a clearing account there if
so. Live connections to accounting programs are separate modules.

## When something is wrong

- `posting.failed` above 0: `GET /v1/accounting/books` names each record and
  the error, usually a missing account or rule. It is tried again every hour,
  when the record changes, and when a posting rule is changed. Reports leave
  it out meanwhile.
- `difference` not 0 with nothing failed or waiting: report it, with the check
  and day. The ledger is derived: `PATCH /v1/accounting/books` with another
  `startsOn` and back (no month closed) compares every record again.
- `books-not-open` (409): open them. `accounting-state` (409): the detail says
  what stands in the way.
