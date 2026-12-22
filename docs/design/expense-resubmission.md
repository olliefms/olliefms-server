# Resubmitting a rejected expense: decisions

A record of what was chosen (2026-12-22) for sending a rejected expense back
for review. The rules are in `docs/STATE_MACHINES.md` section 33; how to use
it is in the [expenses guide](../operations/expenses.md#life-of-an-expense).

A rejected expense went back for review only when something besides its notes
or receipts changed. A driver rejected for a missing receipt could add the
receipt, but the expense stayed rejected, out of the review queue, and the
driver was not paid back unless somebody noticed.

- **RS1. A call of its own.** `POST /v1/expenses/{id}/resubmit` puts a rejected
  expense back to submitted and clears its review. Sending it back by itself
  when a receipt is linked was the alternative. That would submit it on the
  first of several pages, and on a document the office links for its own
  reasons. An edit of anything else still resubmits, as before.
- **RS2. Whoever may change the expense may resubmit it.** A driver their own,
  the office any. No new scope: `expenses:write:self` already said "resubmit a
  rejected one".
- **RS3. Only a rejected one.** A submitted one is already waiting and an
  approved one is reopened by a reviewer, so both answer 409 `expense-state`. A
  client that may send twice uses an Idempotency-Key.
- **RS4. The reviewer sees the answer and the question.** Clearing the review
  used to lose why the expense was rejected. `resubmission` keeps the
  rejection's note beside the driver's own, with who sent it back and when. It
  is recorded for a resubmission by edit too, and stays after the next review.
  Only the last one is kept on the expense; the event journal has them all.
- **RS5. The locks are the ones an edit has.** An approved settlement
  statement that deducted a rejected company-paid cost refuses (409 `settled`),
  and so does a vendor bill that counts the expense (409 `accounting-state`).
- **RS6. A reviewed expense is never deleted, even once submitted again.** A
  submitter may withdraw a submitted expense, so a driver could have sent back
  a refused company-paid cost and then deleted it, and its deduction with it.
  That was already possible by an edit and is closed for both. Expenses
  reopened before migration 0080 are not marked.
- **RS7. Moving an expense to another driver clears `resubmission`.** The
  rejection and the answer were about the first driver.
- **RS8. No receipt is demanded.** The driver may answer in the note instead,
  and a review that changes pay already needs a receipt or a waiver.

## Compared with other products

From their public help pages on 2026-12-22:

- [BigTime](https://help.bigtime.net/hc/en-us/articles/10911103542295-RESUBMITTING-REJECTED-EXPENSES)
  shows the manager's notes on a rejected expense, and a separate step
  resubmits it after the changes.
- [Oracle, as Stanford uses it](https://fingate.stanford.edu/business-travel-expenses/how-to/handle-rejected-or-returned-transactions-and-request-more-info),
  returns the report with the reviewer's comments, to be edited and sent
  through approval again.
- [Motive](https://helpcenter.gomotive.com/hc/en-us/articles/30991219583773-Transaction-Requirements)
  lets a driver add a receipt or edit a card transaction for seven days after
  the purchase. The page describes no review to send it back to.

Where this is better: the reviewer reads the rejection and the driver's answer
together on the expense itself, and there is no time limit on putting it right.
