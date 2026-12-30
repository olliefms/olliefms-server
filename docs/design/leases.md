# Leases to a carrier

Decisions LE1 to LE14 (2026-12-30), asked for by the owner. Their trucks run under a big
carrier's authority, and most papers in the permit book are issued to that carrier, not to
the company. A paper could be held only by the company or by one truck, so each of the
carrier's had to be entered once per truck, or as if it were the company's own. The
[guide](../operations/leases.md) is for admins; the rules are in `docs/STATE_MACHINES.md`
sections 44 and 66.

- **LE1. Papers follow the lease, not a fleet or a terminal.** Whose permits count for a truck
  depends on whose authority it runs under, and that is what a lease says. A terminal is where
  a truck is based. A fleet would work until somebody wants to group trucks another way, since a
  truck is in one fleet.
- **LE2. The carrier is a customer.** [Its loads, invoices and statements](carrier-statements.md)
  are entered under it already (CX1), so a second record of the same company would drift from the
  first. The customer gets what a carrier has besides: legal name, SCAC, where it is based, a phone
  number and an email (`carrier`). MC and DOT numbers were there. What is missing is
  filled in from the customer's own details when a lease shows it.
- **LE3. A lease is a record of its own**, with days, the carrier's number for it, notes and papers,
  and not a field on the truck: it ends, is renewed, and an audit asks which truck was leased to whom
  on a day long past. Its carrier never changes. It is archived when entered by mistake, never deleted.
- **LE4. Trucks go on and off with dates.** Each entry says from when and until when. A truck that is
  sold leaves the lease without ending it for the others.
- **LE5. A truck is on one lease at a time**, checked over all its days and not only today. Two
  would leave no answer to whose permits count.
- **LE6. Status is worked out when read**: upcoming, active, ending, ended, archived. A lease that
  passes its last day stops counting that night, and nobody has to do anything.
- **LE7. A carrier can hold any paper the company can.** What is issued for one truck (cab card, 2290,
  trip permits) stays with the truck, as the company still has to file or renew it.
- **LE8. For a leased truck the carrier's paper stands in for the company's, and never the other way
  round.** A company with a licence of its own must not hide that the carrier's ran out. Dispatch is
  refused by a carrier's lapsed paper for its trucks alone, and other trucks don't notice.
- **LE9. The permit book shows one of each.** Where both hold the same permit or filing, the
  crew gets the carrier's: an officer handed two would ask which one counts. Insurance shows both, since
  a company's own policy, such as bobtail, covers what the carrier's doesn't, and so do a permit for one trip and one for states the carrier's
  is not good for.
- **LE10. The lease rides in the book.** [49 CFR 376.11(c)(2)](https://www.law.cornell.edu/cfr/text/49/376.11)
  wants a copy of the lease or a statement of it on the truck. The book asks for one when
  neither is there. The agreement says what the carrier pays, so a crew sees it only when the
  office says so (`agreementInCab`, which takes `rates:read` to turn on), and otherwise the `lease_statement`.
- **LE11. The signed agreement is a money document** (`lease_agreement`): only who may see rates may
  open, link or upload it. The lease itself has no money in it.
- **LE12. Dispatch looks at the days of the trip.** It refuses by the lease as it is today, warns by the
  one on the trip's first day, and says when the lease ends before the last appointment.
  A truck whose lease is over is warned of while no auto liability policy of the company's own is in
  force for it, since it may have no authority to run under. A warning and not a refusal: the policy may
  only be missing here. A truck that was never leased is not asked about.
- **LE13. No new right.** Who keeps permits (`compliance:write`) keeps leases, and who reads them reads
  leases. A role from an outside identity provider needs no change.
- **LE14. Fuel tax is shown, not changed.** Who files for a truck (`iftaCoverage`) is on each truck of
  the lease, to be checked. Setting it by itself could change a quarter already being worked on.

Left for later: a lease about to end on the needs-attention list (there is a reminder), trailers on a
lease, and reading the dates off the agreement.

## Compared with other products

From their public pages on 2026-12-30:

- [TruckLogics](https://www.trucklogics.com/products/leased-operators) has an edition for leased
  operators that asks which carrier they are leased with and tracks its settlements. The page says
  nothing of the agreement, of permits the carrier issues or of a permit book.
- [Motive](https://helpcenter.gomotive.com/hc/en-us/articles/31075948317853-Documents-Overview) applies a
  document to a vehicle, a group of vehicles or the whole fleet, shares it with the driver and warns
  before it runs out. A group is somebody's to keep up: a truck that leaves the carrier keeps the
  carrier's papers until it is taken out of the group. The page doesn't mention leases.

Better here: a carrier's permit is entered once, and which trucks it counts for follows from the lease and
its dates, in the permit book, at dispatch, in insurance checks and in reminders alike. Nobody moves
papers when a lease begins or ends.
