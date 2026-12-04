# Roadmap

What gets built next, in order, and where each open issue fits. The scope
catalog in `docs/adr/0001-auth.md` (section 4.2) names these items in its
"First enforced" column; this file is the plan, the ADR is the authority on
scopes. Update this file when an item merges or an issue is slotted.

Last updated 2026-12-04.

## Done

| Item | What | Merged |
|---|---|---|
| Platform | Scopes and principals, external OIDC and the built-in authorization server, admin CLI and API, truck devices, event journal and SSE, notification storage and SSE, per-network rate limiter, job runner | #21, #23 |
| R19 | Terminals and facilities, facility geocoding | #23, #24 |
| R20 | Drivers, trucks, trailers, seats and hitches, pay rates; driver declarations and self-service profile (#22) | #25 |

## Next

| Item | What | Issues slotted in |
|---|---|---|
| R21 | Loads (customer orders, revenue-side rates) | #20's rule that a partial update leaves every other field unchanged (v2 lost a load's miles when its stop notes changed) |
| R22 | Trips and stops; trip pay resolves trip, else driver, else terminal (R20) | #20: per-stop label override, editing, adding, removing, reordering and skipping stops on an existing trip without breaking trip chaining. #19: decide here (see below) |
| R23 | Check calls and positions | #19 must be decided and built before this lands |
| R24 | Documents (blob store) | #5: driver resources library, access following the truck roster (R20) |
| R25 | Expenses, maintenance, `me`; notifications that are actually raised and delivered | #4: webhooks as a required delivery channel next to Web Push. #12 and #26: event stream hardening |

After R25: the previous version's backlog items the scope catalog marks
"Backfill" (settlements #396, fuel #397, tolls #398, permits #399, insurance
#400, scale tickets #402) and hours of service (#401, scopes still backlog).
Those numbers are the old repository's issues.

## Notes on the slotted issues

- **#19, event write lock.** Every event write (`writeEvent`, and
  `createNotification` in `src/notifications/create.ts`) takes the global
  `EVENTS_WRITE_LOCK` until commit, so event-writing transactions run one at a
  time. Positions (R23) will be the busiest writer by far, so the choice
  between keeping the lock and a reader-side visibility horizon is made during
  R22 and built before R23. The no-cursor stream gap in the same issue goes
  with it.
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
