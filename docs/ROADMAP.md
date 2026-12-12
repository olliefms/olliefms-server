# Roadmap

What gets built next, in order, and where each open issue fits. The scope
catalog in `docs/adr/0001-auth.md` (section 4.2) names these items in its
"First enforced" column; this file is the plan, the ADR is the authority on
scopes. Update this file when an item merges or an issue is slotted.

Last updated 2026-12-09.

## Done

| Item | What | Merged |
|---|---|---|
| Platform | Scopes and principals, external OIDC and the built-in authorization server, admin CLI and API, truck devices, event journal and SSE, notification storage and SSE, per-network rate limiter, job runner | #21, #23 |
| R19 | Terminals and facilities, facility geocoding | #23, #24 |
| R20 | Drivers, trucks, trailers, seats and hitches, pay rates; driver declarations and self-service profile (#22) | #25 |
| R21 | Customers, loads, planned stops and revenue lines; #20's partial-update rule | #30 |
| R22 | Trips and trip stops (actuals, ETA, skips, labels), dispatch, TONU, completion, chained auto-dispatch and trip pay; freight loads invoiceable once every delivery stop is completed; `loads:read:self`; #20's stop editing; review D1 (pay frozen at dispatch) and D4 (stops before the appointment is booked); the trips review's detention, cancelled-trip and TONU pay rules | #32 |
| R23 | Positions in their own table (batches, repeats ignored, retention), check calls (a log, ETA written to the stop), automatic arrival and departure at a facility geofence where a person's time always wins, running-late on stops; review D7's geofence radius and provisional time zone from the state; #19's positions outside the journal | #37 |
| R24 | Documents and the blob store (local disk or S3-compatible), `document purge`; #5's driver resources library, access following the truck roster; review D3's documents a customer requires before an invoice is issued; the load list's pickup-date filter (a PR #32 follow-up); #26's passkey question (answered: no narrowed token or device can list passkeys) | #38 |

## Next

| Item | What | Issues slotted in |
|---|---|---|
| R25 | Notifications that are actually raised and delivered (in-app, Web Push, webhooks), in two PRs: groundwork (job lanes, stream fixes, payloads on stream frames), then delivery. Expenses, maintenance and `me` follow as their own step | #4: webhooks as a required delivery channel next to Web Push. #12 and #26: event stream hardening. Job queue lanes per kind, so a slow geocode never holds up a delivery (before webhooks go live). Compliance expiry notifications and dispatch warnings (licence, medical card, termination date, truck and trailer inspection and registration; review D6 and the trips review). Delivery method per customer (email, portal, EDI) for invoices. Event payloads on the stream frames, masked like `GET /v1/events` (review D11) |

After R25: the previous version's backlog items the scope catalog marks
"Backfill" (settlements #396, fuel #397, tolls #398, permits #399, insurance
#400, scale tickets #402) and hours of service (#401, scopes still backlog).
Those numbers are the old repository's issues. Slotted with them:

- **With settlements (#396).** Percentage-of-linehaul, hourly and flat driver
  pay, common for owner-operators and local work (review D5), keyed off the
  driver classification and truck ownership already recorded (#35).
  Supplemental invoices for accessorials found after billing, pointing at the
  stable revenue line ids; partial payments and short pays. Summary invoices
  (one invoice for several released or TONU loads, payments applied to the
  invoice), through an invoice-to-load link table in place of
  `invoice.load_id` (review D2).
- **Factoring.** Notice of assignment and the factoring company's remit-to on
  an invoice, chosen per invoice, and a customer's send-to-factor or no-buy
  setting (review D2 and D3), with settlements. Needs R24's documents.
- **Facility details.** Hours of operation and an appointment-required flag
  (review D7). Polygon geofences for sites a circle fits badly (R23 has a radius).
- **Broker tracking updates.** R25 notifies the office of running-late stops
  and delayed or issue check calls (in-app, push, the office's own webhooks).
  Sending tracking updates to a broker or customer (their webhook, email or
  EDI 214) is still open.
- **Computed miles.** Suggested practical miles from a routing service, with
  the hand-entered value kept as an override (trips review).

## Review follow-ups on built features

The 2026-12-06 reviews of what had merged (auth to R21) and of PR #32 (R22),
approved by Jim the same day. These change features that already exist, so
they landed with R22 rather than waiting for a release.

| Item | What | Where |
|---|---|---|
| Fixes | Reinstating a load needs `rates:write` when it changes the lines; revenue lines keep stable ids; load numbers count by the fleet's year; trigram indexes for load search; driver date of birth and licence number shown only with `compliance:read`; archiving a driver says their account still signs in | #33 |
| D2, D3 | Invoice as its own record (unique number, due date, bill-to frozen at invoicing, voids kept); customer payment terms, credit limit shown and never enforced, MC and DOT numbers, invoice emails | #36 |
| D5, D6, D8, D9, D10 | Driver classification and truck ownership; inspection and registration dates on trucks and trailers, driver termination date; the facility a trailer was dropped at; roster changes backdated up to 7 days; billing and safety roles, with an option to disable a driver's account on archive | #35 |
| D7 | A provisional time zone for a new facility from its state when the state has one zone, so it can go on a load before geocoding answers (a third `timezone_source` value); the geofence radius | #37 |
| D11 | Old and new values in update event payloads, masked per field like the record | #34 |


## Notes on the slotted issues

- **#19, event write lock.** Decided 2026-12-04: keep the global
  `EVENTS_WRITE_LOCK` (ids stay the resume cursor and become visible in
  order), but buffer events and notifications and write them automatically at
  the end of the transaction, so the lock covers only those final inserts and
  the commit, and the "write the event last" deadlock cannot happen. The
  xid8 visibility horizon from the issue was rejected (a lower id can carry a
  higher xid, so it would need two-part cursors). Positions (R23) go in their
  own table rather than the journal, which keeps the journal's write rate low.
  Built in #29 and #31; R23 keeps positions out of the journal as planned.
- **#20, stops.** Built in R22: per-stop label override on load and trip
  stops, and in-place editing (add, remove, reorder, skip) of a trip's stops
  that keeps stops already reached as a fixed prefix and never breaks the
  trip's chain link.
- **#5, driver resources.** Built in R24 (#38) on the blob store; the
  "documents for whoever drives this truck" rule reads the R20 seat history.
- **#4, webhooks.** Jim (2026-12-04): R25 delivery must include registering
  and calling webhooks. Built in R25's delivery PR as decided in N1 to N12:
  each person's own webhooks, Standard Webhooks signatures, retries as jobs,
  a delivery log, auto-disable and an SSRF guard
  (docs/operations/notifications-and-webhooks.md).
- **#12 and #26, streams.** Heartbeat overlap, a cap on hidden-row paging per
  request, and a bound on queued live writes for a slow reader. R25 adds
  notification delivery on top of the same streams, so they are fixed there.
  #26 also holds container-image nits that can go in any time.
