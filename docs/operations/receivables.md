# Receivables: payments, short pays, aging, statements and collections

What an admin or billing lead needs to run receivables: who can do what, how
money is recorded and corrected, what the upgrade does, and how to check and
fix balances. The API detail is in `src/llms.txt` ("Receivables"); the rules
are in `docs/STATE_MACHINES.md` section 42. Decisions RC4 to RC13 in the
receivables decisions record explain why it works this way.

A carrier you are leased to sends a statement rather than a remittance: record it
as [one](carrier-statements.md), and its payment is made for you.

## Settings

None. Receivables add no environment variable or tenant setting. Statements
are emailed through the email sender already set up for invoices (see
[email and branding](email-and-branding.md)); without one, statements can
still be made and downloaded. The daily collections reminder rides the
hourly `compliance.scan` job, from 06:00 in the company's time zone
(any name or offset the terminal was given; before the fix of 2026-12-22, older
names such as `US/Central` stopped this notice, the recourse notice and aging),
like the settlements notices; it keeps the day it last ran in the tenant
setting `receivables_scan` (written by the server; do not edit it).

## Who can do what

| | Owner | Fleet manager | Dispatcher | Billing |
|---|---|---|---|---|
| Read payments, invoice money, aging, accounts, statements (`revenue-settlements:read`) | yes | yes | no | yes |
| Record, apply, void and refund payments; adjustments; collection notes; statements (`revenue-settlements:write`) | yes | yes | no | yes |
| Mark one invoice paid in full, or take its payments off (`loads:invoice`) | yes | yes | yes | yes |

An invoice's `balance`, `amountPaid` and `amountAdjusted` are shown with
`rates:read`, like its total. The receivables reads (aging, matching,
statements, an invoice's payments) show invoice amounts to anyone with
`revenue-settlements:read`, so give that scope only to people who may see
what customers owe. A dispatcher who uses the one-invoice shortcut sees the
invoice paid, not the payments behind it, and the shortcut can't take off a
payment billing recorded.

## Recording money

- **A check that pays several invoices.** `POST /v1/payments` with the whole
  amount and one application per invoice. Anything not applied stays on
  account as the customer's credit (`unapplied`), to apply later
  (`POST /v1/payments/{id}/applications`) or refund.
- **A short pay.** Apply what was paid and add an adjustment of kind
  `short_pay` with the reason on the remittance (`detention_denied`,
  `lumper_not_reimbursed`, `rate_dispute` and so on) in the same request. The
  invoice is paid; the short pay shows in the customer's account and in
  `GET /v1/receivables/short-pays`. If you mean to chase the rest instead,
  leave it owed: the invoice stays `partial`.
- **A quick-pay discount, a write-off, bad debt.** An adjustment of that kind
  (`POST /v1/invoices/{id}/adjustments`). Reason `other` needs a note.
- **A remittance with many lines.** `POST /v1/payments/match` with the lines
  (or the remittance pasted as CSV: reference, amount). It finds the invoice
  by invoice number, load number, the customer's reference or a pickup or
  delivery number, ignoring case, spaces and punctuation, and suggests
  `pay`, `short_pay`, `overpay`, `ambiguous` or `none` per line. It writes
  nothing: post the payment you accept.
- **One invoice paid in full, nothing else to say.** `PUT
  /v1/invoices/{id}/payment {paidOn}` still works, and records a payment
  (method `other`) for the balance.
- **A factored invoice the customer paid to the factor.** A payment with
  method `paid_to_factor` for what the factor reports, so the invoice's
  balance and aging are right; the factor's own movements go in its ledger
  ([factoring](factoring.md)).

## Correcting mistakes

Nothing is edited or deleted, so the history always adds up.

| Mistake | Fix |
|---|---|
| Applied to the wrong invoice | reverse that application (`POST /v1/payments/{id}/applications/{applicationId}/reverse`), then apply again |
| Bounced check, duplicate entry | void the payment (`POST /v1/payments/{id}/void`): every application and the adjustments recorded with it are reversed |
| Wrong adjustment | reverse it (`POST /v1/invoices/{id}/adjustments/{adjustmentId}/reverse`) |
| Refund entered by mistake | reverse the refund; a payment with a live refund can't be voided until then |
| Wrong date on a shortcut payment | `PUT /v1/invoices/{id}/payment` again with the right date |
| Need to void an invoice with money on it | reverse its applications and adjustments first (`DELETE /v1/invoices/{id}/payment` for a shortcut payment); the money goes back on account |

## Aging, accounts and statements

`GET /v1/receivables/aging?asOf=YYYY-MM-DD` gives each customer's balance in
buckets (current, 1 to 30, 31 to 60, 61 to 90, over 90 days past due, or
since the invoice date with `basis=invoice`) and their credit, as of the end
of that day in the fleet's time zone. It is worked out from the dated
records, so a month-end aging run later gives the same numbers after
payments that arrived since. Money is never dated before its invoice, and
credit applied later is dated the day it is applied; only money entered
later with an earlier date (or an invoice date corrected) changes a past
day. Use it to reconcile with your books at month
end.

`GET /v1/customers/{id}/account` shows what a customer owes now, its credit,
its exposure against the credit limit, and how it pays (average days to pay
and days late over the last 90 days, and its short pays).

`POST /v1/customers/{id}/statements` makes a statement PDF as of a day and,
with `send: true`, emails it to the customer's invoice addresses (or `to`).
Every statement is kept with who it went to (`GET
/v1/customers/{id}/statements`).

## Collections

Log each call or email with `POST /v1/invoices/{id}/collection-notes`
(`promisedOn`, `followUpOn`). Once a day, `receivables.follow_up` reminds
`revenue-settlements:read` holders of each invoice still owed whose latest
note's follow-up day has come, or whose promised day has passed. A new note
sets a new reminder; a paid invoice gets none.

## Upgrading past migration 0059

The migration:

- adds `invoice.balance`: zero for an invoice recorded as paid, its total for
  any other;
- turns each invoice recorded as paid into one payment (method `other`, notes
  "Recorded as paid before payments were kept (migration 0059)", received on
  the recorded paid date, by whoever recorded it) applied in full. These are
  shortcut payments, so `DELETE /v1/invoices/{id}/payment` still takes them
  off;
- recomputes `invoice.status` (now issued, partial, paid or void) and adds
  the payment, adjustment, refund, collection note and statement tables, each
  with row-level security.

It runs in one transaction and needs no downtime beyond the migration
itself. Nothing is deleted. A client that filtered invoices by
`status=issued` to find what is owed should also ask for `status=partial`
(or use `overdue=true`, which covers both).

## Checking balances

A balance should always equal the total less live applications and
adjustments. To check, as the database owner:

```sql
select i.invoice_number, i.total, i.balance,
  i.total - coalesce((select sum(amount) from payment_application a
                      where a.invoice_id = i.id and a.reversed_at is null), 0)
          - coalesce((select sum(amount) from invoice_adjustment d
                      where d.invoice_id = i.id and d.reversed_at is null), 0) as expected
from invoice i
where i.balance <> i.total
  - coalesce((select sum(amount) from payment_application a where a.invoice_id = i.id and a.reversed_at is null), 0)
  - coalesce((select sum(amount) from invoice_adjustment d where d.invoice_id = i.id and d.reversed_at is null), 0);
```

It should return no rows. If it does, report it as a bug; any later payment
write on that invoice recomputes its balance from the records.
