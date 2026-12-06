# Roadmap

What gets built next, in order, and where each open issue fits. The scope
catalog in `docs/adr/0001-auth.md` (section 4.2) names these items in its
"First enforced" column; this file is the plan, the ADR is the authority on
scopes. Update this file when an item merges or an issue is slotted.

Last updated 2026-12-05.

## Done

| Item | What | Merged |
|---|---|---|
| Platform | Scopes and principals, external OIDC and the built-in authorization server, admin CLI and API, truck devices, event journal and SSE, notification storage and SSE, per-network rate limiter, job runner | #21, #23 |
| R19 | Terminals and facilities, facility geocoding | #23, #24 |
| R20 | Drivers, trucks, trailers, seats and hitches, pay rates; driver declarations and self-service profile (#22) | #25 |
| R21 | Customers, loads, planned stops and revenue lines; #20's partial-update rule | #30 |

## Next

| Item | What | Issues slotted in |
|---|---|---|
| R22 | Trips and stops; trip pay resolves trip, else driver, else terminal (R20); freight loads become invoiceable once every delivery stop is completed (R21 refuses them until then) | #20: per-stop label override, editing, adding, removing, reordering and skipping stops on an existing trip without breaking trip chaining |
| R23 | Check calls and positions; positions in their own table, not the event journal | #19's fix must be merged before this lands |
| R24 | Documents (blob store) | #5: driver resources library, access following the truck roster (R20) |
| R25 | Expenses, maintenance, `me`; notifications that are actually raised and delivered | #4: webhooks as a required delivery channel next to Web Push. #12 and #26: event stream hardening |

Invoicing follow-ups (the invoice record and customer billing terms are in
place; these build on them): required documents before an invoice is released
(R24, per customer, with POD); summary invoices covering several loads (an
invoice-to-load link table in place of `invoice.load_id`); supplemental
invoices for accessorials found after billing, and partial payments, short
pays and factoring (notice of assignment, remit-to, no-buy) with settlements
(#396); delivery method per customer (email, portal, EDI) with R25 delivery.

After R25: the previous version's backlog items the scope catalog marks
"Backfill" (settlements #396, fuel #397, tolls #398, permits #399, insurance
#400, scale tickets #402) and hours of service (#401, scopes still backlog).
Those numbers are the old repository's issues.

## Notes on the slotted issues

- **#19, event write lock.** Decided 2026-12-04: keep the global
  `EVENTS_WRITE_LOCK` (ids stay the resume cursor and become visible in
  order), but buffer events and notifications and write them automatically at
  the end of the transaction, so the lock covers only those final inserts and
  the commit, and the "write the event last" deadlock cannot happen. The
  xid8 visibility horizon from the issue was rejected (a lower id can carry a
  higher xid, so it would need two-part cursors). Positions (R23) go in their
  own table rather than the journal, which keeps the journal's write rate low.
  The change is being built separately and must merge before R23.
- **#20, stops.** Stops do not exist yet, so per-stop labels and in-place
  editing are designed into R22 from the start rather than added later.
- **#5, driver resources.** Needs the blob store (R24); the "documents for
  whoever drives this truck" rule reads the R20 seat history.
- **#4, webhooks.** Jim (2026-12-04): R25 delivery must include registering
  and calling webhooks. Start from the design questions on the issue.
- **#12 and #26, streams.** Heartbeat overlap, a cap on hidden-row paging per
  request, and a bound on queued live writes for a slow reader. R25 adds
  notification delivery on top of the same streams, so they are fixed there.
  #26 also holds container-image nits that can go in any time.
