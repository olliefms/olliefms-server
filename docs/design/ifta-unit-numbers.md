# Unit numbers and corrected filings in IFTA: decisions

A record of what was chosen for the IFTA API (2026-12-22) and why. The rules
themselves are in `docs/STATE_MACHINES.md` section 45. Billing files fuel tax
but can't read trucks, so wherever IFTA named a truck by id alone, the person
filing saw an id.

- **UN1. IFTA names the unit itself.** Miles, trip sheets and a return's
  trucks carry `unitNumber` beside `truckId`, to anyone with `ifta:read`.
  Giving billing `trucks:read` instead would show far more than a unit number.
- **UN2. A return's `trucks` is `[{truckId, unitNumber}]`, a breaking
  change.** It was a list of ids. `/v1` is before general availability, and a
  second list beside the first would have to be matched up for ever. Clients
  move with the SDK release that follows. A response kept for an
  Idempotency-Key is replayed as it was first sent, so for a day after the
  upgrade a retried filing can still answer with the old list.
- **UN3. A filing keeps the unit numbers of the day it was filed.** An
  auditor compares it with that quarter's papers, years after a truck may have
  been renumbered.
- **UN4. Older filings are filled in when read, never rewritten.** They froze
  ids alone, so they show today's unit number, or the id when the truck has
  since been deleted. A filing's figures stay exactly as stored.
- **UN5. A renumbered truck is not a new return.** A repeated filing is
  recognised by its day and figures, whatever the unit numbers and warnings.
- **UN6. What was noted about a filing can be corrected; what was filed
  can't.** The confirmation number, amount paid and notes change in place and
  the event keeps the old and new values. Anything else is the next version.

Better than overwriting a saved return: the figures as filed, the details as
corrected, and who corrected them are all still there for an audit.
