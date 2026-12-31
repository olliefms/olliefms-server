# Accounting

The admin and deployer guide to the built-in books: a general ledger that
follows what the server already records. The decisions are AC1 to AC16 in the
accounting decisions record, AP1 to AP4 for vendors and bills, and
BK1 to BK4 for bank reconciliation.

**What it does.** Once the books are open, every issued invoice, payment,
short pay, write-off, refund, reviewed expense, driver statement, advance,
escrow entry and factoring entry posts by itself, balanced, to a chart of
accounts made for trucking. Change or void the record and the books follow. A
person writes entries only for what no record says: loans, depreciation,
owner's draws, opening balances.

**What it does not do.** Live bank feeds, payroll taxes and tax returns. Costs the company paid sit in *Cards and unpaid purchases* (2050)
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

Migration 0070 (`0070_bank_reconciliation`) adds six tables for bank accounts
and their statements. No settings and no outside services.

Two new scopes, `accounting:read` and `accounting:write`:

- **Built-in identity provider:** owners, fleet managers and billing hold both.
  People get them when they next sign in, not when a token renews
  ([new permissions](../../README.md#new-permissions)).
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

What a carrier you are leased to takes off its statement is no bill: record the
[statement](carrier-statements.md).

An expense on a live bill is fixed: changing, resubmitting or voiding it is refused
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

## Bank and card accounts

Prove an account of the books to the bank's own statement. All under
`/v1/accounting`; nothing connects to a bank, and no login or full account
number is kept.

**Set up once.** `POST bank-accounts {accountId, kind: bank|card}` for each
bank and card account of the ledger: usually 1000, and 2050 for the card the
company's expenses are on. With more than one card, give each an account and a
bank account of its own. Then tell it what the bank had before the first file:
`POST bank-accounts/{id}/clear {clearedOn, all: true, except: [...]}`, leaving
out checks not cashed yet, and reconcile to that day's statement.

**Each week or month:**

1. Download the account's CSV from the bank and send its text to `POST
   bank-accounts/{id}/imports {csv, name}`. `…/imports/preview` shows how it
   would be read and keeps nothing. The usual headings are found by themselves.
   For others say which columns to use, by heading or by number when the file
   has no headings: `format: {columns: {date: 1, amount: 2, description: 5},
   dates: mdy|dmy|ymd, flip}`. `flip: true` is for card files that show charges
   above zero, and `direction` names a column that says debit or credit beside
   amounts without a sign (the usual ones are found). The account remembers it for the next file.
   Files may overlap: a line loaded before is `known` and not added. Lines
   marked pending, or with no date yet, are left out. A wrong file comes back
   out with `POST bank-imports/{id}/undo`; when a later file held some of the
   same lines, load that one again.
2. `GET bank-accounts/{id}/suggestions` lists the open lines with what each
   most likely is, and `because` says why. One deposit of several checks is
   proposed as such. Confirm one page before asking for the next.
3. Confirm the ones that are right with `POST bank-accounts/{id}/matches
   {matches: [{lineId, items: [{item}]}]}`. Nothing is matched by itself. For
   what the books don't have, such as a fee, interest or a transfer, give
   `difference: {accountId}`: an entry is written on the bank's day. A line
   like it is offered the same account next time. Record a customer's payment
   or a vendor's as such first, not as a difference.
4. `GET bank-accounts/{id}/worksheet?through=&statementBalance=` shows what is
   still open and the difference. When it is zero, `POST
   bank-accounts/{id}/reconciliations {through, statementBalance}` keeps the
   proof. What is owed on a card is below zero.

**When something changes later.** A match is to the record, not to the entry.
When a payment or expense is corrected after it was reconciled, the
reconciliation stands and the bank's balance in it stays proved; what the
correction is worth shows as outstanding with `changedBy`, and `GET
bank-reconciliations/{id}` lists it under `changed`. Match it when the bank
corrects its side, or put the record right.

A payment voided before the bank ever had it leaves two items, the payment and
its void, that come to nothing. Tick both off together: `POST
bank-accounts/{id}/clear {clearedOn, items: [{item}, {item}]}`. The same goes
for an expense on the card's account that was put on a bill.

A transfer between two accounts here is one entry, matched once on each side.
To take it back, undo the side that did not write the entry first.

`POST bank-reconciliations/{id}/reopen {reason}` takes back the latest one. It
stays on record. A bank line whose month is closed in the books still matches:
an entry written for it is dated the first open day.

If a bank gives transactions no id, two files that cut the same day in two can
make alike lines of that day look known. Download whole days. If a file is read
with other columns than the last time, its lines look new: undo it.

## Closing a month

1. `GET /v1/accounting/close` is the checklist for the next month: records
   that could not be posted (these stop the close), expenses to review, draft
   statements, loads delivered and not billed, trips delivered and on no
   statement, trips
   whose pay can't be worked out, bank accounts not reconciled through that
   day, and the checks below. Only records that could not be posted stop it.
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
a void counts on the day it was made, in the [company's time zone](fleets.md#the-companys-time-zone).
Moving it to another zone moves nothing by itself, but a void near
midnight may move by a day when its record next changes, and `checks` counts
it in the new zone at once.

A terminal's time zone may be an older name (`US/Central`) or an offset
(`-05:00`); both work, though a name such as `America/Chicago` is better,
because an offset does not follow daylight saving. Before the fix of
2026-12-22, with such a default terminal the reports with miles, payables
aging, the checks and the month close failed (500) or, with an offset, counted
work and voids near midnight on the wrong day. No setting needs changing after
the upgrade. A month closed while the default terminal had an offset may have
left out, or taken in, a trip's driver pay (its delivery near midnight on the
month's last day). `checks` does not show this. Compare `unsettled` and
`unbilled` in `GET /v1/accounting/close?through=` that month's end with what the
close booked to 2250 and 1150 that day; statements approved and invoices dated
in the month since then change them too. To correct it, reopen and close again;
reopening takes back only the last close, so later months are reopened first.
The driver pay comes back out the next day either way, so only the split
between the two months is affected.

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
driver pay and reimbursed costs when the statement (or a payment outside one,
recorded with `inBooks`) is paid, costs the company paid when they were
incurred, and a [carrier's statement](carrier-statements.md) when the carrier's
money came.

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
- *Driver expenses to settle* (1200) still shows an expense the driver was paid
  back for outside a statement: that payment was recorded without `inBooks`
  ([expenses](expenses.md#paid-back-outside-a-statement)). Undo it and record it
  again with it.
- `difference` not 0 with nothing failed or waiting: report it, with the check
  and day. The ledger is derived: `PATCH /v1/accounting/books` with another
  `startsOn` and back (no month closed) compares every record again.
- `books-not-open` (409): open them. `accounting-state` (409): the detail says
  what stands in the way.
