# Leases to a carrier

For a company whose trucks run under another carrier's authority. Record the lease once, and
the carrier's permits, filings and insurance count for every truck on it: in the
crew's permit book, at dispatch, and in insurance checks. Why it works this way:
[design/leases.md](../design/leases.md) (LE1 to LE14).

## Setting up

1. **The carrier is a customer**, the one its loads and [statements](carrier-statements.md) are
   under. Fill in what it has as a carrier with `PATCH /v1/customers/{id}`: `mcNumber`, `dotNumber` and
   `carrier` (`legalName`, `scac`, `address`, `phone`, `email`). `GET /v1/customers?carrier=true` lists
   the customers that are carriers.
2. **The lease:** `POST /v1/leases` with `carrierId`, `startsOn`, and if there are any `endsOn`
   (the last day), `number` (the carrier's), `truckIds` and `documentIds`.
3. **Its papers.** Upload the signed agreement as a `lease_agreement` and the statement of lease as a
   `lease_statement`, and name them in `documentIds`.
4. **What the carrier holds.** Record each permit, filing and policy issued to it once, with `carrierId`
   in place of a truck (`POST /v1/compliance/records`). Types issued for one truck, such as the cab
   card or the 2290, stay on the truck.
5. **Tidy up.** A holder can't be changed. Where a carrier's paper was entered as the company's or
   on each truck, record it for the carrier and archive the old ones.
6. **Fuel tax.** Check `iftaCoverage` on each truck, shown on the lease: `carrier` when the carrier
   files ([ifta.md](ifta.md)).

## Changing it

- **Trucks:** `POST /v1/leases/{id}/trucks` puts them on, from today or `addedOn`.
  `POST …/trucks/{entryId}/remove` takes one off, from today or `removedOn`; taken off on the day it went
  on, the entry goes. Send it again with another `removedOn` to change the day. A truck is on one lease at a time (409 `lease-state`).
- **Another first day:** set `startsOn`. The trucks that were on it from the first day move along.
- **Ending it:** set `endsOn`. The day after, the carrier's papers stop counting.
- **Renewed:** set a later `endsOn`, or record a new lease from the day after with the same trucks. Either
  way the reminders stop.
- **The carrier** can't be archived while a lease to it runs or is to come (409 `lease-state`).
- **Entered by mistake:** `PATCH` `archived: true`. There is no delete, and a truck that was ever on a
  lease can be archived but not deleted.

## What it does

- **Permit book.** The crew of a leased truck sees the carrier with its MC and DOT numbers, the statement
  of lease, and the carrier's papers marked `carryInCab`. Where the company holds the same permit or
  filing, the carrier's is shown instead, if it is good for the same states; a permit for one trip and insurance
  are always shown. What is missing counts the carrier's
  papers (a company's own stands in only where the carrier never had one), and asks for the lease or a statement of it, which has to be on the truck
  (49 CFR 376.11). The agreement says what the carrier pays: the crew sees it only with
  `agreementInCab: true`.
- **Dispatch.** A blocking paper of the carrier's that ran out refuses trips of the trucks leased to it, and no
  others. The company's own doesn't stand in for it; the carrier's does stand in for the
  company's. A warning says when the lease ends before the trip's last appointment.
  Another says when a truck's lease is over and no auto liability policy of your own is in force for it:
  record the policy, or put the truck on its next lease. The trip still goes out.
- **Insurance.** Certificates of a carrier's policy are not emailed from here, since the email speaks in your
  name; ask the carrier. Its policies count for its trucks: for customers' requirements, cargo value,
  owner-operator cover and the units a policy of yours lists.
- **Reminders.** `compliance.expiring` goes to `compliance:read` holders before a lease with trucks on it
  ends (`COMPLIANCE_NOTICE_DAYS`), and before a carrier's paper runs out while a truck is leased to it.

`GET /v1/compliance/records?forTruckId=<id>` lists what counts for a truck today, and a truck's
`leasedTo` says who it is leased to.

## Who may do what

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver |
|---|---|---|---|---|---|---|
| Read leases (`compliance:read`) | yes | yes | yes | no | yes | own permit book |
| Record and change them (`compliance:write`) | yes | yes | no | no | yes | no |
| Let the crew see the agreement (also `rates:read`) | yes | yes | no | no | no | no |
| Open the agreement (`blobs:read` and `rates:read`) | yes | yes | yes | yes | no | with `agreementInCab` |
| Link papers from the document's side (`blobs:write`; the agreement also `rates:read`) | yes | yes | yes | yes | not the agreement | no |
| Carrier details on the customer (`customers:write`) | yes | yes | yes | yes | no | no |

Whoever sees a lease sees the carrier's name, numbers and address, and whoever sees a truck sees whom it is
leased to. Leases come and go with the `compliance` [feature](feature-switches.md).

## Upgrading

Migration 0119 (`0119_carrier_leases`) adds the tables `carrier_lease` and `carrier_lease_truck`, both with
tenant row-level security, columns on `customer`, `compliance_record` and `document_link`, and two document
types. No row changes, there is no setting, and nothing works differently until a lease is recorded. While
old and new servers run side by side, an old one takes a carrier's paper for the company's own, so
record the first ones once all are upgraded. That goes for the lease's documents most of all: an old server can't
list a document linked to a lease, and doesn't know that a `lease_agreement` is for `rates:read` only. Before going
back to an older version, archive those documents and unlink them.

## Looking into it

- Who a truck was leased to, ever: `GET /v1/leases?truckId=<id>&archived=any`.
- Why a carrier's permit isn't in a truck's book: the lease's `status` and the truck's `addedOn` and
  `removedOn`, then the paper's `carryInCab` and dates.
- History: `GET /v1/events?entityKind=lease&entityId=<id>` (`lease.created`, `.updated`, `.truck_added`,
  `.truck_removed`).
