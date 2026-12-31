# Expenses

The admin and deployer guide to expenses: fuel, tolls, repairs, parts,
supplies, parking, lumpers, scales and anything else the fleet or its drivers
pay for. What an expense is, who records and reviews it, what it does to a
driver's pay, and how to look into one. The decisions behind it are E1 to E13
in the expenses decisions doc (approved by Jim on 2026-12-12).

This feature adds no setting and no environment variable. Upgrading runs
migration 0044 (`0044_expenses`), which adds the `expense` table and an
`expense_id` link kind to `document_link`; nothing else changes and nothing
needs backfilling.

## What there is

- **One ledger.** Every cost is an `expense` with a `category`: `fuel`,
  `toll`, `scale`, `lumper`, `parking`, `repair`, `parts`, `supplies`,
  `permit`, `insurance`, `wash`, `fuel_tax` (fuel tax a carrier charged a
  leased owner-operator, checked by IFTA's carrier check) or `other`. There
  are no separate fuel or toll records of money; the
  `fuel:*` and `tolls:*` scopes the catalog once planned are gone.
- **Amount** in US dollars, two decimals, above zero; **`incurredOn`** (the day,
  where the fleet is) and optionally **`incurredAt`** (the moment); `vendor`,
  `notes`, and `paymentRef` (card last four, comcheck or check number).
- **Who paid** (`paidBy`): `company` (fleet card, comcheck, check, ACH, a bill
  sent to the fleet) or `driver` (their own money).
- **Who carries it** (`chargeTo`): `fleet` or `driver`. Left out, it comes from
  the driver's classification: an `owner_operator` or `lease_purchase` driver
  carries their own costs, except `lumper` and `scale` (load costs the fleet
  usually bills back); a `company` driver's costs and costs with no driver
  are the fleet's. The office can change it, at entry or at review.
- **What it belongs to:** optional `driverId`, `truckId`, `trailerId`,
  `tripId`, `loadId`, and `jurisdiction` (state or province code). A truck or
  trailer cost with no driver (a shop invoice) is fine.
- **`billable`**: to be billed back to the load's customer (a lumper, say). A
  single load read lists its approved billable expenses with `billed`: whether
  the load has a revenue line that bills it back (`lumper` for a lumper,
  `accessorial` or `other` for the rest). Nothing adds the line for you.
- **Fuel detail** (fuel only): `fuelType` (`diesel`, `def`, `reefer`,
  `gasoline`), `quantity` with `unit` (`gal` or `l`), `unitPrice`, `odometer`.
  Kept for IFTA reports, which are not built yet.
- **`source`** is `manual` for everything today; `externalRef` is unique per
  source, ready for a later fuel card import.
- **Tolls plaza by plaza.** A `toll` expense can be made from a toll company's
  file, or broken down by one ([tolls](tolls.md)). Its amount then comes from its
  tolls and can't be changed by hand; they also count as its paper in a review.
- **`maintenanceId`** (office only) names the [maintenance](maintenance.md)
  record the expense pays for. The expense must be on that record's truck or
  trailer (filled in when left out); the record shows what it cost from these
  expenses. Linking does not send an approved expense back for review.
- **Receipts** are [documents](documents.md) linked to the expense
  (`documentIds` on the expense, or a link of kind `expense` on the document).
  One expense can have several documents, and one truck stop ticket can back
  several expenses.

## Life of an expense

```
submitted ── review: approve (all or part) ──▶ approved
    ▲    └── review: reject (note) ─────────▶ rejected
    │                                            │
    └── resubmitted, or edited (not notes/receipts) ◀┘
any state ── void (reason) ──▶ voided
submitted ── delete ──▶ gone
```

- **Submitted** is the review queue: `GET /v1/expenses?status=submitted`,
  oldest first.
- **Approve** takes `approvedAmount` (all of it when left out). Less than the
  amount is a partial approval (`disposition: "partial"`) and needs a note.
- **Reject** needs a note. Editing a rejected expense (anything but notes or
  receipts) submits it again by itself.
- **Resubmit** (`POST /v1/expenses/{id}/resubmit`, with an optional `note`)
  sends a rejected expense back as it stands. Use it when the receipt was what
  was missing: link the receipt, then resubmit. Adding the receipt alone does
  not send it back, since a driver may have several pages to add. Whoever may
  change the expense may resubmit it; anything not rejected answers 409
  `expense-state`.
- After either, `resubmission` on the expense shows the reviewer who sent it
  back and when, their note, and why it had been rejected. Moving the expense
  to another driver clears it.
- A rejected company-paid cost is deducted from the driver. Resubmitting it
  takes the deduction off an open draft statement until it is reviewed again,
  so clear the review queue before approving statements.
- An approved or rejected expense can be reviewed again. Editing an approved
  one (anything but notes or receipts) sends it back to submitted and needs
  `expenses:review`; a driver can still add notes and receipts to it.
- **Void** keeps the expense, with a reason, and takes away its pay effect. Use
  it for duplicates and mistakes once reviewed. A voided expense is not
  changed again.
- **Delete** only while submitted and never reviewed. Once it was reviewed, a
  resubmitted or reopened expense is voided instead, so a refused cost can't be
  sent back and withdrawn.
- **Settled.** Once an approved settlement statement counts an expense, only
  its notes and receipts change; editing anything else, resubmitting it,
  reviewing it again or voiding it answers 409 `settled` until the statement is reopened
  ([settlements](settlements.md#life-of-a-statement)).

- **Paid back outside a statement.** The same lock, 409 `expense-state`, until
  that payment is undone ([below](#paid-back-outside-a-statement)).

## What it does to pay

`payEffect` on each expense, and `reimbursements` and `deductions` on the
totals, come from the review and are never stored:

| Paid by | Carried by | Approved part | Denied part |
| --- | --- | --- | --- |
| driver | fleet | reimbursed | nothing |
| company | driver | deducted | deducted |
| company | fleet | nothing | deducted |
| driver | driver | nothing | nothing |

A submitted or voided expense has no effect. Reviewed expenses with a pay
effect go on the driver's next settlement statement as reimbursement or
deduction lines ([settlements](settlements.md)).
`GET /v1/expenses/totals?from=…&to=…&groupBy=driver` still totals them by
period.

**Paper behind every pay change.** A review that reimburses or deducts needs
at least one live (not archived) document linked, or `waiveDocuments` with a
reason, which is kept on the expense and in its event (409
`documents-missing` otherwise). Truth in Leasing (49 CFR 376.12) expects
chargebacks to leased owner-operators to be itemized with the documents behind
them; this is that paper trail. A review with no pay effect needs no receipt.

## Paid back outside a statement

A driver may have been paid back some other way: a bank transfer, a check,
cash. Record it, or every new statement goes on counting the expense.

1. `GET /v1/expenses?owedToDriver=true&driverId=…` lists what the driver is still
   owed: approved, on no approved statement, not paid back otherwise.
2. `POST /v1/driver-reimbursements {expenseIds, paidOn, method, reference?,
   amount?, inBooks?}` records one payment for up to 200 of them. `method` is
   `ach`, `check`, `cash`, `card` or `other`; `reference` holds a trace number or
   a link to the bank's transaction (the driver sees it). Give `amount`, what
   was paid, to have it checked: 409 `expense-state` when the expenses come to
   something else.

It sends no money and changes no pay or tax figure. Each expense stays approved
and reimbursable, with who paid it, and shows the payment in `reimbursement`.
Open drafts drop it at once. While the payment stands the expense is locked, but
for its notes and receipts.

**The books.** Left out, `inBooks` is false: nothing is posted. Use that when
the books are kept elsewhere. If you use the
[built-in books](accounting.md), they then go on showing the expenses in *Driver
expenses to settle* (1200), and on the cash basis the cost is not counted. Send
`inBooks: true` to post the payment out of the bank account and clear them. If you
entered the payment there by hand already, reverse that entry and send
`inBooks: true`: approving the expense posted its cost, so a hand entry counts it
twice. To
change your mind, undo the payment and record it again.

**Undo.** `POST /v1/driver-reimbursements/{id}/undo {reason}`. The expenses are
owed again and the next draft counts them. The payment stays, marked undone; what
it posted is reversed. There is no edit: undo and record it again. The reason is
shown on the payment, not in the expense's history.

**The driver is told** (`expense.reimbursed`) when a payment made in the last 30
days is recorded, and when it is undone, without the reason. An older one put on
record tells nobody, and neither does one for a driver who settles through
another. A date put right by undoing and recording again tells them each step.
While an upgrade to the version with this alert runs, one may be lost.

**One transfer for several drivers** (an owner who settles for them): record one
payment for each driver, with the same `reference`.

`GET /v1/driver-reimbursements` lists the payments (`driverId`, `undone`).
Reading takes `driver-settlements:read`, recording and undoing
`driver-settlements:write` (owner, fleet manager, billing). An expense the
company paid, one the driver carries, or one not approved can't be on one (409
`expense-state`), nor one an approved statement counts (409 `settled`).

Migration 0120 (`0120_paid_outside`) adds the tables `driver_reimbursement` and
`reimbursed_expense`. No setting. While an upgrade runs, a server of the version
before still counts these expenses on drafts, and so does an older version you go back
to. Neither can pay one again: the database refuses the statement line, and
approving that draft fails with an error until the expense is held over or the
payment undone. An older version does let such an expense be changed or voided,
so record the first payment once the upgrade is over. The decisions: [paid-outside.md](../design/paid-outside.md).

## Who may do what

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver |
|---|---|---|---|---|---|---|
| Read every expense and the totals (`expenses:read`) | yes | yes | yes | yes | no | no |
| Record and change any expense (`expenses:write`) | yes | yes | yes | no | no | no |
| Approve, reject, void; edit an approved one (`expenses:review`) | yes | yes | yes | no | no | no |
| Delete any submitted expense (`expenses:delete`) | yes | yes | no | no | no | no |
| See pay effects (`pay:read`) | yes | yes | no | no | no | own only |
| Record own, edit until approved, resubmit, withdraw (`expenses:write:self`) | yes | yes | no | no | no | yes |
| Read own expenses and their pay effect (`expenses:read:self`) | yes | yes | no | no | no | yes |

- A driver records their own: they are its driver, and when the moment is
  known (`incurredAt`, or now for an expense dated today) the server fills in
  the trip they were on and the truck they sat in. A trip, truck or trailer a
  driver names must be theirs around that day (the day before to the day
  after): their own trip, a truck they were seated in, a trailer such a truck
  pulled (422 `link-unavailable` otherwise). Moving an expense to another day
  judges the truck and trailer it keeps on that day too: a driver who moves it
  to a day they were not in the truck clears the truck, or asks the office.
- A driver cannot set `driverId`, `chargeTo`, `billable`, `loadId` or
  `externalRef` (403 naming `expenses:write`), and cannot review.
- A program with only a write scope, such as one that imports card purchases,
  is answered with the expense it recorded, without `chargeTo`, `truckId`,
  `trailerId`, `tripId`, `payEffect` and `reimbursement`. It can't read or
  change the expense later: give it `expenses:read` too if it must.
- Whoever submitted an expense may withdraw it until it is first reviewed.
- Self-approval is allowed: in a small fleet one person does everything. The
  event journal records who reviewed.
- Truck devices hold no expense scope. A device can still upload a receipt
  document to its trip; the driver files the expense.
- A driver reads the documents linked to their own expenses with
  `blobs:read:self`, and links their own uploads to their own expenses with
  `blobs:write:self`.

With an external identity provider, add the expense scopes to the roles there
as `docs/identity-providers.md` lists them; remove any `fuel:*` or `tolls:*`
scope you had mapped (they are no longer in the catalog and are ignored).

## Reading expenses elsewhere

- `GET /v1/trips/{id}` and `GET /v1/loads/{id}` carry `expenses` (approved
  total and by category) for a caller with `expenses:read`. Lists do not.
- `GET /v1/loads/{id}` also carries `billableExpenses`.
- `GET /v1/expenses/totals` groups by `category`, `truck`, `trailer`, `trip`,
  `driver` or `load`. Cost per mile is not computed yet (it waits for
  reliable miles).

## Events and notifications

Each write queues one event: `expense.created`, `expense.updated` (with old and
new values, masked like the expense), `expense.reviewed`, `expense.voided`,
`expense.deleted`. They are shown to `expenses:read` holders; `payEffect`
values only with `pay:read`.

A review by someone other than the submitter raises `expense.reviewed` to the
submitter (in-app, push and webhook; see
[notifications](notifications-and-webhooks.md)): approved, partly approved or
rejected, with the note.

## Inspecting and fixing

```sql
-- The review queue, oldest first.
select id, category, amount, incurred_on, driver_id, submitted_by
  from expense where status = 'submitted' order by id;

-- Rejected expenses that got a document since: the driver may still have to resubmit.
select e.id, e.category, e.amount, e.driver_id, e.review_note, max(l.created_at) as last_document
  from expense e join document_link l on l.expense_id = e.id
 where e.status = 'rejected' and l.created_at > e.reviewed_at
 group by e.id order by e.id;

-- Pay-affecting reviews done without a receipt, and why.
select id, category, amount, approved_amount, documents_waived_reason, reviewed_by
  from expense where documents_waived_reason is not null order by reviewed_at desc;

-- The receipts behind one expense.
select d.id, d.type, d.archived_at
  from document_link l join document d on d.id = l.document_id
 where l.expense_id = '<expense id>';
```

- Payments outside statements, and what they covered:

  ```sql
  select r.id, r.paid_on, r.method, r.reference, r.amount, r.undone_at, x.expense_id, x.amount
    from driver_reimbursement r join reimbursed_expense x on x.reimbursement_id = r.id
   where r.driver_id = '<driver id>' order by r.id, x.expense_id;
  ```
- A wrong amount after approval: edit it as a reviewer (it goes back to
  submitted) and review again, or void it and enter a new one.
- A receipt archived after review stays counted as reviewed; the review is not
  undone. Link a new receipt if the paper is needed.
- Deleting a driver, truck, trailer, trip or load (rare: each is archived in
  normal use) clears that link on its expenses; the expenses stay.

Not built yet: fuel card imports, IFTA reports,
maintenance records (a repair will link to its expense, which stays the money
record), other currencies, OCR. Recurring deductions, advances and escrow are
part of [settlements](settlements.md).
