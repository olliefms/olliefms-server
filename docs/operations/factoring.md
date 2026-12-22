# Factoring: factors, schedules, notices of assignment and the factor ledger

What an admin or billing lead needs to run factoring: setting up a factor,
which customers are factored, how schedules go out and are funded, how the
factor's movements are kept, how to connect a factor's own system through a
module, and how to check and fix it. The API detail is in `src/llms.txt`
("Factoring"); the rules are in `docs/STATE_MACHINES.md` section 43.
Decisions FC1 to FC9 in the receivables decisions record explain why it works
this way.

## Settings

No environment variable. Factoring is set up per tenant through the API:

- **Factors** (`/v1/factors`): the company, its remit-to (printed on every
  invoice assigned to it), the email address schedules go to, its portal
  address, and the terms you expect: advance rate, fee and reserve (percent of
  the invoice) and recourse days (empty for non-recourse). One factor may be
  the default. The terms only prefill funding; what the factor actually paid
  is what gets recorded.
- **A customer's factoring** (`/v1/customers/{id}/factoring`): `factored`
  (its invoices are assigned to its factor, or the default, when issued),
  `no_buy` (the factor won't buy them; they are collected directly) or
  `direct` (the default).
- **Notices of assignment** (`/v1/customers/{id}/factoring/notices/{factorId}`):
  the day the notice went out, the day the customer acknowledged it, the
  signed copy (a `notice_of_assignment` document), and a release (a
  `letter_of_release` document) when the factor lets the customer go.

The daily recourse warning and the factor report pull ride the hourly
`compliance.scan` job from 06:00 in the default terminal's time zone, like
the collections reminder; the day it last ran is kept in the tenant setting
`factoring_scan` (written by the server; do not edit it).

## Who can do what

| | Owner | Fleet manager | Dispatcher | Billing |
|---|---|---|---|---|
| Read factors, schedules, the ledger and summaries (`revenue-settlements:read`) | yes | yes | no | yes |
| Set up factors and customers, assign invoices, build, submit and fund schedules, ledger entries (`revenue-settlements:write`) | yes | yes | no | yes |

## The flow

1. **Issue.** An invoice for a factored customer is assigned to the factor
   when issued (`factorId`). Its PDF prints the factor's remit-to and a
   notice of assignment paragraph. An invoice issued before the customer was
   factored, or a single one you want to sell, is assigned by
   `PUT /v1/invoices/{id}/factoring`; `{factorId: null}` takes it back. Either
   way the PDF is rendered again (every version is kept).
2. **Hold.** An assigned invoice is not emailed to the customer by
   auto-send, and `POST /v1/invoices/{id}/send` without a method answers 409
   `delivery-by-schedule`: it goes to the factor. Name a method to send the
   customer a copy anyway (with `sends: carrier_sends` the factor expects you
   to).
3. **Schedule.** `POST /v1/factoring/schedules {factorId, invoiceIds}` starts
   a draft numbered 1, 2, 3 per factor. An invoice must be assigned to that
   factor, owe money and be on no other live schedule. Add or take off
   invoices while it is a draft.
4. **Submit.** `POST …/submit` with `method`:
   - `email`: the schedule PDF goes to the factor's address (or `to`), and
     each invoice follows in its own message with the documents the customer
     requires, exactly as an invoice email would be built.
   - `portal`: you uploaded it to the factor's portal; record the batch
     number as `reference`.
   - `module`: the factor's module submits it to the factor's system (below).
   Each invoice gets a sending with method `factoring`, so its delivery log
   shows when it went to the factor.
5. **Rejections.** If the factor declines an invoice, record it
   (`POST …/invoices/{invoiceId}/reject {reason}`). It comes off the
   schedule, is no longer assigned, and prints your own remit-to again.
6. **Funding.** When the money arrives, `POST …/fund {fundedOn, deposit,
   otherFees?, lines?}`. The server works out each invoice's advance, fee and
   reserve from the factor's terms unless you give them from the purchase
   report, and refuses (409 `funding-mismatch`, with its working) unless
   advances less fees less other fees equal the deposit to the cent. That one
   check catches most keying errors. Factors quote the advance both ways, and
   both work: with 90 advance, 3 fee and 10 reserve the fee comes out of the
   90, and 87 is deposited; with 90, 3 and 7 the 90 is what is deposited. A
   factor that pays the 90 and takes its fee from a 10 reserve when it releases
   it is the second kind: enter 7, what it will release. The
   ledger keeps the advance before the fee (93 in the second case), so advance
   and reserve make up the whole invoice; a cent of rounding goes to the
   reserve or, with none held, to the fee. An advance given in `lines` may be
   either kind too: the deposit tells which.

   Before 2026-12-22 the second kind of terms expected 87 for a 90 deposit, and
   now refuses 87. If the factor really takes the fee out of the 90, correct
   its reserve (10, not 7), or give the invoice's advance in `lines`. A
   schedule funded that way with the deposit keyed as 87 leaves the fee in the
   factor's account after the reserve is released; correct it with a journal
   entry.
7. **The debtor pays.** When the factor reports the customer paid, record a
   payment with method `paid_to_factor` against the invoice (receivables), so
   its balance and aging are right. Then record the reserve release.
8. **Ledger.** Reserve releases, chargebacks and their fees, repurchases and
   other fees are entries (`POST /v1/factors/{id}/entries`). A chargeback or
   repurchase of an invoice it bought ends its assignment: it is collected
   directly again and prints your remit-to. A chargeback entered by mistake
   is reversed, and the invoice assigned back to that factor with
   `PUT /v1/invoices/{id}/factoring`. A wrong entry is reversed
   (`…/entries/{entryId}/reverse`), once; nothing is edited or deleted.

`GET /v1/factors/{id}/summary` shows what you factored, advances, fees,
chargebacks, the reserve the factor still holds, and the true cost of
factoring as a percent of what it bought, overall and per customer.

## Recourse

With recourse days set, a funded invoice still owed can be charged back from
its funding day plus those days (`recourseOn` on
`GET /v1/invoices/{id}/factoring`). `factoring.recourse_due` tells
`revenue-settlements:read` holders 15 days before and again once the day has
come, once each, while the invoice is still owed and assigned.

## Connecting a factor's system (modules)

A module built against module interface 0.3.0 may offer a factoring backend
(see `docs/operations/modules.md`). Load and enable it, then name it on the
factor (`module`, 409 `module-unavailable` when no loaded module offers one).
Then:

- `submit` with method `module` makes the schedule `submitting` and queues a
  `factoring.submit` job (delivery lane). The job hands the module the
  schedule PDF and each invoice's files and records the factor's reference
  when it accepts. While the factor's system is down the job retries (8
  tries, up to 4 hours apart); while the module is disabled it waits. If it
  gives up, the schedule is a draft again with `submitError`, the invoices'
  sendings are marked failed, and `factoring.submit_failed` tells billing.
- Once a day the scan queues a `factoring.report` job per connected factor.
  The module returns the movements the factor reported (reserve releases,
  chargebacks, fees, repurchases); each is recorded once by its reference
  (`reference` on the entry, `createdBy` null). Each pull asks from 30 days
  before the last one that went through, so a late-dated movement is still
  picked up. Funding stays a manual step because it has to match your
  deposit.
- Module authors: `submit` may be called again for the same `submissionId`
  (a retry after a lost answer) and must not submit twice.

Customer statements list factored invoices with a line saying which factor
to pay.

## Upgrading past migration 0060

The migration adds the factoring tables (with row-level security), an
invoice's `factor_id`, the document types `notice_of_assignment` and
`letter_of_release`, the payment method `paid_to_factor` and the email
purpose `factoring`. No existing row changes: every invoice starts
unassigned and every customer `direct`. Modules written for module interface
0.2.0 must accept 0.3.0 in `coreApi` to load.

## Checking and fixing

- **A schedule stuck in `submitting`:** look at its `factoring.submit` job
  (`select * from job where kind = 'factoring.submit'`). A held job means the
  module is disabled; enable it. A job given up on has already put the
  schedule back to draft.
- **A funding that won't balance:** the 409 lists the lines the server
  worked out; pass the factor's own per-invoice numbers as `lines`.
- **An invoice that printed the wrong remit-to:** fix the assignment with
  `PUT /v1/invoices/{id}/factoring` (refused while it is on any schedule: take
  it off a draft, or record the factor's rejection first), or fix the
  factor's remit-to; the next rendering prints it.
- **Voiding a factored invoice:** refused while it is on a schedule. Take it
  off a draft or record the rejection; once bought, the factor must charge it
  back or you repurchase it before it can be voided and reissued.
- **A schedule the factor rejected whole:** it stays submitted with no
  invoices and does not block archiving the factor.
- **Archiving a factor:** refused while a schedule still offers it invoices
  or a customer is factored with it (by name, or as the default); move those
  customers first.
- **The ledger disagrees with the factor's statement:** compare
  `GET /v1/factors/{id}/ledger` by kind; reverse a wrong entry and enter the
  right one.
