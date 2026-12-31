# Driver settlements

The admin and deployer guide to driver settlements: the pay statement each
driver gets for a pay period, built from their trips, expenses, one-off pay
adjustments and recurring deductions, with escrow kept alongside. What a
statement counts, how it moves from draft to paid, who may do what, the
notices it raises, and how to look into one. The decisions behind it are ST1
to ST16 in the settlements decisions doc (approved by Jim on 2026-12-19). How
each trip's pay is worked out (per mile, percent, hourly or flat) is in
[trips](trips.md#pay-methods).

This feature adds one tenant setting (the fleet's pay schedule, below) and no
environment variable. Upgrading runs migration 0056 (`0056_settlements`),
which adds the `settlement`, `settlement_line`, `settlement_hold`,
`settlement_number_counter`, `pay_adjustment`, `pay_deduction`,
`escrow_account` and `escrow_entry` tables (each with `tenant_id` and forced
row-level security), the pay schedule columns on `terminal` and
`settles_through_driver_id` on `driver`. Nothing needs backfilling. The
`driver-settlements:*` scopes, reserved until now, are enforced from this
release, and the `billing` role gains `driver-settlements:read` and
`driver-settlements:write` (see [Who may do what](#who-may-do-what)).

## Pay schedules

A statement covers a **pay period**: whole days in the driver's terminal's
time zone. The schedule says how long a period is and when it is paid:

- `frequency`: `weekly`, `biweekly`, `semimonthly` (1st to 15th, 16th to the
  month's end) or `monthly`.
- `anchor`: weekly and biweekly only, the first day of any one period
  (a Sunday, say). Later periods follow on from it.
- `payDayOffsetDays`: days after a period ends that it is paid (0 to 31).

Each pay plan may have its own ([pay-plans.md](pay-plans.md)). In a company
with no pay plans yet, each terminal may (`paySchedule` on `PATCH /v1/terminals/{id}`,
`terminals:write` plus `driver-settlements:write`); one with none uses the company's, kept as the tenant
setting `settlements.pay_schedule` and set with
`PUT /v1/settings/pay-schedule` (`driver-settlements:write`; `null` clears
it). With neither, a statement needs its dates given (`periodStart` and
`periodEnd`), or `POST /v1/settlements` answers 409 `pay-schedule-missing`.
A change applies to statements started after it; existing ones keep their
dates.

## What a statement counts

A statement belongs to one driver. It counts everything of that driver, and of
the hired drivers who settle through them (below), dated on or before the
period's end and on no approved statement:

- **Trip pay**: each completed trip, and each trip cancelled after dispatch (a
  TONU), by the day it was delivered or cancelled. One line per driver on the
  trip; a team trip pays each. The line's `detail` is the trip's whole pay
  view (rates and where each came from, miles, loads and revenue for percent
  pay, hours), so the statement shows how it was worked out.
- **Expenses** with a pay effect ([expenses](expenses.md#what-it-does-to-pay)):
  a reimbursement for money the driver spent for the fleet, or a deduction for
  a cost charged to them. Only reviewed expenses count, and not those the
  driver was [paid back for outside a statement](expenses.md#paid-back-outside-a-statement).
- **Pay adjustments**: one-off amounts (below).
- **Recurring deductions** that are due (below).
- **Per diem**, for company drivers where it is turned on: see
  [per diem](per-diem.md).
- **Minimum pay**, where one is guaranteed: what the driver's pay or miles fell
  short of it, see [minimum pay](minimum-pay.md).
- **A carried balance**: what the driver's previous statement could not pay.

Lines are short. A trip's line says in a few words what its pay goes by: `Mileage (23 Empty, 437 Loaded)`,
`25% of Revenue`, `10 Hours` or `Flat Rate`, and `80% rates` beside a lower rate.
Both kinds of miles are shown whether or not both are paid, and the percent only
when fuel surcharge and accessorials pay the same one. Extra stops, detention and TONU pay are in the same amount; the line's `detail`
has each part. An approved statement keeps the words it was approved with.

The **period end is a cutoff**. Anything dated after it waits for the next
statement; anything dated before it that no approved statement counted yet
(paperwork that came in late) goes on this one. Nothing is lost between
periods.

The office can **hold** an item over to the next statement
(`POST /v1/settlements/{id}/holds` with the line's `itemKey` and
`held: true`; `false` lets it back). Held items show under `held` on the
draft and are not counted.

A draft is worked out live each time it is read, so a trip completed or an
expense approved after the draft was started appears on it. Its lines carry an
`itemKey`. An approved statement shows the lines stored when it was approved.

### Totals and negative pay

`earnings` is the sum of positive lines, `deductions` of the rest, and
`netPay` what is left. Required deductions (insurance, lease payments,
chargebacks and so on) are always taken. If they come to more than the
earnings, `netPay` is 0 and the shortfall is `carriedOut`: the driver's next
statement starts with a `carried_balance` line for it. A balance held over
stays owed: every one not yet taken is on the next draft.

Two kinds of recurring deduction are **optional**: `loan` and
`escrow_deposit`. They are taken only as far as the pay left after required
deductions allows, in part if need be (the line's `due` says what was due).
One that couldn't be taken at all is listed under `skipped` and isn't carried
forward.

## Life of a statement

- **Draft** (`POST /v1/settlements`, or `POST /v1/settlements/run` for every
  driver at once). One open draft per driver (409
  `settlement-draft-exists`). A new statement ends after the driver's last
  approved one (409 `settlement-period`), on creation and when a draft's
`periodEnd` is changed. `POST /v1/settlements/run` lists such drivers under
`skipped`. Dates and notes change with
  `PATCH` (once approved, `internalNotes` only); a draft can be deleted, and what it counted goes back to waiting.
  `driverNotes` print on the statement; `internalNotes` are never shown to the
  driver.
- **Approved** (`POST /v1/settlements/{id}/approve`): the statement gets its
  number (`ST-YYYY-NNNN`, unique for good), its lines and totals are stored,
  escrow deposits and withdrawals are posted, and the driver is notified
  (`settlement.approved`). Send the `earnings`, `deductions`, `netPay` and
  `carriedOut` (and `perDiemTaxFree`) that were reviewed: if any is different by then, nothing is approved
  (409 `settlement-changed`, with the figures it comes to now). Without them
  it approves whatever the draft comes to. Approval waits until every trip's pay can be
  worked out (409 `pay-incomplete` names the trips: set the missing rate
  ([on a closed trip too](trips.md#correcting-pay-on-a-closed-trip)), or
  hold the trip over) and, when pay is made up to a [minimum](minimum-pay.md),
  until someone says how many days the driver missed (409 `minimum-pay-review`), refuses a withdrawal larger than the escrow
  balance (409 `escrow-balance`) or below its minimum (409 `escrow-minimum`),
  or a move into or out of a closed account
  (409 `escrow-closed`), and answers 409 `settlement-changed` if an item
  turned up while it was approving (approve again).
- **Reopened** (`POST /v1/settlements/{id}/reopen`): back to draft, keeping its
  number; its stored lines and escrow moves go. Not once paid, not while a
  later statement of the same driver is approved, and not while the driver
  has another draft open (409 `settlement-draft-exists`).
- **Paid** (`POST /v1/settlements/{id}/payment` with `paidOn`, `method`
  (`ach`, `check`, `cash`, `card`, `other`) and an optional `reference`).
  A paid statement never changes.

**The lock (ST9).** While a statement is approved, what it counts can't
change: reopening or reinstating its trips, correcting what they pay, changing the TONU of a cancelled
one, changing, resubmitting, reviewing or voiding its expenses (notes and receipts still
change), and changing or voiding its adjustments all answer 409 `settled`
naming the statement. Reopen the statement to change them, or, once it is
paid, correct it with an adjustment on the next one.

## Pay adjustments

`POST /v1/pay-adjustments`: a one-off line for a driver, with a positive
`amount`, the day it belongs to (`occurredOn`, today when left out) and a
`note` that prints on the statement. Kinds:

- Earnings: `bonus` (approved [bonus programs](bonuses.md) make these; one-offs
  are added here), `other_earning`, `escrow_withdrawal` (paid out of an
  escrow account, which it names).
- Deductions: `advance` (money paid ahead, taken back), `chargeback`,
  `other_deduction`.

An adjustment waits for the driver's next statement, or goes straight onto a
draft (`settlementId`). One that corrects an approved or paid statement names
it (`correctsSettlementId`), so both show the link. A **chargeback to an
owner-operator or lease-purchase driver** needs the document behind it
(`documentId`) or `waiveDocuments` with a reason (409 `documents-missing`),
as the federal leasing rules ask. An adjustment is voided
(`POST /v1/pay-adjustments/{id}/void`), never deleted.

## Recurring deductions

`POST /v1/pay-deductions`: an amount taken from a driver's statements on a
schedule, with a `kind` (`insurance`, `eld`, `truck_lease`, `trailer_rent`,
`plates_permits`, `loan`, `escrow_deposit`, `other`), `frequency`
(`every_statement`, or `monthly`: the first statement ending in each month),
and `startsOn`. It ends on `endsOn`, or once `totalAmount` (a lease or loan
balance) is paid, counting `startingPaid` for what was paid before OllieFMS
kept it. `leaseReference` names the lease clause that allows it.
`GET /v1/drivers/{id}/pay-deductions` lists them with what approved
statements have `taken` and what `remaining`. `archived: true` stops one.

## Escrow

An escrow account holds money from an owner-operator or lease-purchase driver
under their lease (49 CFR 376.12(k)). Open one with
`POST /v1/escrow-accounts`. It is filled by an `escrow_deposit` recurring
deduction, and paid out by an `escrow_withdrawal` adjustment; both post to its
ledger when their statement is approved. Interest the fleet pays on the fund
and a balance held before OllieFMS kept it are posted by hand
(`POST /v1/escrow-accounts/{id}/entries`, kinds `interest` and `opening`).
`GET /v1/escrow-accounts/{id}` shows the balance and every entry. An account
closes (`closedOn`) only at a zero balance and once no escrow deposit
deduction pays into it (409 `escrow-in-use`: end or archive the deduction).

- **`targetAmount`**: deposits fill the account up to it and stop, the last one
  taken in part. After a withdrawal, deposits start again on the
  next statement. Interest and opening balances may go past it. Null: no
  limit.
- **`minimumAmount`**: approval refuses a withdrawal that leaves less (409
  `escrow-minimum`), unless the driver's `terminatedOn` is by the period's end:
  the fund is then due back. To let one through before that, lower or clear the minimum
  (`PATCH /v1/escrow-accounts/{id}`). It can't be more than the target.

No deposit is taken from a driver whose `terminatedOn` is by the period's end,
with or without a target.

**Upgrade note.** Before 2026-12-22 both amounts were stored and did nothing.
On an account already at its target, drafts stop showing the deposit, and a
waiting withdrawal below the minimum is refused. Check the amounts on open
accounts, and clear any that were only a note:

```sql
select d.name, a.name, a.target_amount, a.minimum_amount,
  (select coalesce(sum(amount), 0) from escrow_entry where account_id = a.id) as balance
from escrow_account a join driver d on d.id = a.driver_id
where a.closed_on is null and (a.target_amount is not null or a.minimum_amount is not null);
```

A closed account takes no deposit or withdrawal (409 `escrow-closed`). A hired
driver's own escrow account is paid out by an `escrow_withdrawal` on their
name, through the owner-operator's statement, which lists both drivers'
accounts.

## Hired drivers (settling through an owner-operator)

An owner-operator who hires a driver is paid for that driver's work. Set the
hired driver's `settlesThroughDriverId` to the owner-operator
(`PATCH /v1/drivers/{id}`, needs `pay:write`). Their trips, expenses and
adjustments then go on the owner-operator's statement, each line naming whose
work it was; a statement for the hired driver themselves is refused (409
`settles-through`). One level only. It can't change while a draft statement of
either driver is open (409 `settlement-state`). A balance the hired driver
still carries from their own statements is taken on the owner-operator's
next statement.

## Who may do what

| Scope | Holders | Grants |
| --- | --- | --- |
| `driver-settlements:read` | owner, fleet manager, billing | every statement, adjustment, deduction and escrow account, and their events |
| `driver-settlements:write` | owner, fleet manager, billing | everything else here, and the fleet's pay schedule |
| `driver-settlements:read:self` | driver | their own approved and paid statements (with the rates and revenue they show, without `internalNotes` or held items), deductions and escrow accounts |

A statement is the driver's pay, so reading one needs no `pay:read`.
Settling a driver through another and pay rates still need
`pay:write`. Dispatchers and safety hold none of these. Payroll exports and
tax withholding are not part of the open core.

## Notices

Raised from the hourly `compliance.scan` job once a day from 06:00 in the
[company's time zone](fleets.md#the-companys-time-zone) (tenant setting `settlements_scan` records the
day), each once:

| Type | To | When |
| --- | --- | --- |
| `settlement.approved` | the driver (their principal) | a statement of theirs is approved |
| `settlement.pay_due` | `driver-settlements:read` holders | an owner-operator's or lease-purchase driver's approved statement is unpaid 3 days before its pay date. The leasing rules give 15 days from the driver's paperwork, so set `payDayOffsetDays` within that |
| `escrow.interest_due` | `driver-settlements:read` holders | an open escrow account held money through the quarter just ended and no interest was posted in it |
| `escrow.return_due` | `driver-settlements:read` holders | a terminated driver's escrow account still holds money; due back 45 days after the termination date |

Events (`settlement.*`, `pay_adjustment.*`, `pay_deduction.*`,
`escrow_account.*`, `pay_schedule.updated`) are shown to
`driver-settlements:read` holders.

## Inspecting and fixing

- **A statement's lines.** `GET /v1/settlements/{id}`. In SQL, approved lines
  are in `settlement_line` by `settlement_id`, in `position` order.
- **Why something isn't on a draft.** It is dated after the period's end,
  held (`settlement_hold`), already on an approved statement (a
  `settlement_line` names it), a trip not completed, or an expense not
  reviewed, with no pay effect or paid back outside a statement. An escrow deposit is left off while its
  account is at its `targetAmount`.
- **Why something can't change (409 `settled`).** The problem names the
  statement. Reopen it, change the item, approve it again; its number stays.
- **A wrong paid statement.** Never edit the rows. Add an adjustment naming it
  (`correctsSettlementId`) to the driver's next statement.
- **Numbers** come from `settlement_number_counter` per tenant and year, and
  are never reused.

## The statement as a PDF

`GET /v1/settlements/{id}/pdf` renders the statement as the driver sees it:
the company's name and logo, the period and pay date, every line (with the
rated freight bill and the driver's share under each percent-pay trip),
deductions not taken, the totals, escrow balances and the driver notes; never
the internal notes or held items. A draft prints marked as a draft. Whoever
may read the statement may download it, a driver their own approved and paid
ones.

