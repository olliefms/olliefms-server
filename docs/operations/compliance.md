# Permits, filings and insurance

The admin and deployer guide to compliance records: the permits, filings and
insurance policies a carrier holds and renews. The decisions behind it are
PI1 to PI19 in the permits and insurance decisions record (2026-12-21).

Upgrading runs migration 0061 (`0061_compliance_records`), which adds two
tables (`compliance_record`, `compliance_coverage`, both with tenant
row-level security), a `compliance_record_id` column on `document_link` (link
kind `complianceRecord`) and an `insurance` expense category. Nothing needs
backfilling, and no setting is added. The `compliance:write` scope, reserved
until now, is in use: owners, fleet managers and the safety role hold it.

Migration 0063 (`0063_permit_book`) only lets the document access log name
`permit_book`. Nothing else changes.

Migration 0062 (`0062_insurance_depth`) adds policy schedules
(`compliance_schedule`), customer insurance requirements
(`customer_insurance_requirement`), both with tenant row-level security; the
columns `compliance_record.schedules_units` and `schedules_drivers`;
`load.cargo_value` and `load.hazmat`; the document type
`certificate_of_insurance`; and the email purpose `certificate`. Nothing needs
backfilling and no setting is added. Sending certificates needs email set up
(docs/operations/email-and-branding.md).

## What there is

- **One record per paper** (`/v1/compliance/records`). `kind` is `permit`,
  `filing` or `insurance`; `type` comes from the catalog at
  `GET /v1/compliance/types`:
  - permits: `oversize_overweight`, `trip_permit`, `fuel_permit` (these may
    name the trip they are for), `ny_hut`, `kyu`, `nm_wdt`, `or_weight_mile`,
    `ct_huf`, `carb_clean_truck_check`, `intrastate_authority`, `port_access`,
    `twic`, `other`;
  - filings: `ucr`, `ifta_license`, `irp_cab_card`, `hvut_2290` (the stamped
    Schedule 1), `hazmat_registration`, `scac`, `other`;
  - insurance: `auto_liability`, `motor_truck_cargo`, `physical_damage`,
    `general_liability`, `workers_comp`, `occupational_accident`,
    `non_trucking_liability`, `bobtail`, `trailer_interchange`,
    `reefer_breakdown`, `umbrella`, `other`.
  `other` needs a `name`.
- **Holder.** The company (name no holder), or one truck, trailer, driver or
  carrier the company is [leased to](leases.md) (`carrierId`, a customer),
  as the type allows (a 2290 is a truck's, UCR the company's, a TWIC card a
  driver's). A carrier's counts for every truck leased to it. The holder never changes; record the paper again for another.
- **Details.** Number, issuer, jurisdictions (state or province codes, or `US`),
  `validFrom`, `expiresOn` (empty when it does not run out), notes and
  documents (`documentIds`: the scan, the cab card, the certificate).
- **Insurance** adds the named insured, the agent's name, email and phone,
  the premium, whether the insurer's FMCSA filing (BMC-91X) is on file, and
  coverage lines (`coverages`: type, limit, aggregate, deductible in US
  dollars). What the premium cost the fleet is an expense in the new
  `insurance` category; a permit's fee is a `permit` expense.
- **Status** is worked out when read: `pending`, `active`, `expiring`
  (inside the longest `COMPLIANCE_NOTICE_DAYS`), `expired`, `renewed`,
  `archived`. A record is `renewed` once it has run out and a live record of
  the same paper for the same holder runs out later.
- **Renewal** (`POST /v1/compliance/records/{id}/renew`) makes the next term a
  new record, copying the holder, type, coverages and details and naming the
  old one (`renewedFromId`). The old one stays as history. A record that runs
  out needs the new term's `expiresOn`. A record is renewed once; archive a
  renewal entered by mistake and renew again.
- **Archive, never delete** (`PATCH … {archived: true}`). An archived record is
  left out of lists (unless `archived=true|any`), the scan and dispatch.

## Insurance depth (PI16 to PI19)

- **Schedules.** A company policy with `schedulesUnits` or `schedulesDrivers`
  lists what it covers: `POST /v1/compliance/records/{id}/schedule` with one
  `truckId`, `trailerId` (both may carry `statedValue`, the insured value) or
  `driverId`, and `addedOn` (default today); `POST …/schedule/{entryId}/remove`
  with `removedOn` takes it off from that day (on its `addedOn`, the entry
  goes, never in force). `GET …/schedule?on=<date>` lists it. One entry per
  holder at a time. Renewing the policy lists on the new term, from its
  start, what the old term still listed then (archived units and drivers
  left off).
- **Loads** carry `cargoValue` (US dollars) and `hazmat` (placarded). A
  driver sees `hazmat` on their trip.
- **Customer requirements.** `PUT /v1/customers/{id}/insurance-requirements`
  (`customers:write`) sets the cover a customer or broker asks for: coverage
  type, `minLimit` (or null for any) and `additionalInsured`.
  `GET /v1/customers/{id}/insurance-check?on=&truckId=&trailerId=&driverId=`
  (`compliance:read`) says which are met and by which policy. Reefer
  breakdown is asked of reefer loads only.
- **Certificates.** Upload the certificate of insurance (an ACORD 25) as a
  `certificate_of_insurance` document and add it to the policy's
  `documentIds`. `POST /v1/compliance/records/{id}/certificates/send` with
  `to` (up to 10 addresses) emails it, its pages as one PDF (a single PDF goes
  unchanged, keeping filled form fields), while the policy is in force and
  only if the caller can read the document.
  `POST …/certificates/request` emails the policy's `agentEmail` asking for a
  new certificate naming a holder: a customer (its billing name and address,
  and what its requirements ask) or `holderName` and `holderAddress`. The
  agent's reply comes to the tenant's reply-to address.

## The permit book (PI13)

`GET /v1/me/permit-book` (`me:read`) gives a driver what to carry in the cab
for the truck they are seated in now: the company's, the truck's, its
trailers' and their own permits, filings and insurance marked `carryInCab`
that have not run out, and permits for the truck's open trips, each with its
documents (a permit's or filing's scan; of an insurance policy only its
certificate of insurance, never the policy pages). A truck's device gets its
truck's book, without the crew's licence or medical card scans. Anyone who
is neither a driver nor a device gets an empty book. `missing` names an IRP cab
card, IFTA licence or auto liability proof not on file (only once the fleet
keeps compliance records here). No premium or limit is shown.
`GET /v1/me/permit-book/pdf` prints it: a cover page listing every paper,
then each paper's pages (PDF pages, PNG and JPEG images), up to 20 MB; a
page it cannot print (HEIC, WebP or TIFF, unreadable, or past 20 MB) is
named on the cover instead. Every page printed is logged in the
document access log (`via` `permit_book`). Who sees it follows the roster:
seat a driver in another truck and their book follows.

A driver-held record marked `carryInCab` (a TWIC card, a driver's own
permit) now also reminds the driver through `compliance.expiring`. Its `path`
is the office's record page; a driver app opens `selfPath`
(`/me/permit-book`) instead. A reminder about their licence or medical card
has `selfPath` `/me/driver`. Push messages carry `selfPath` too.

## Reminders and dispatch

For a truck leased to a carrier, that carrier's papers count too, in all of the
below and in the permit book: see [leases.md](leases.md).

- **Reminders.** The hourly `compliance.scan` job raises `compliance.expiring`
  for each record `COMPLIANCE_NOTICE_DAYS` (30, 7 and 0 by default, a tenant
  may set its own) before it runs out, unless a later record already
  replaces it. It goes to `compliance:read` holders. Papers of an archived
  truck, trailer or driver, a terminated driver, or a trip that is over are
  left out. The time zone is the holder's terminal's, else the default
  terminal's.
- **Dispatch refuses** (409 `compliance-expired`) a trip while a record whose
  `enforcement` is `block` has run out with nothing of the same paper in force
  today: the company's own, the trip's truck's, trailers' or drivers', or a
  permit for that trip. The same paper held by the company counts for a
  truck, trailer or driver, and an insurance policy counts for every coverage
  line it carries (a package policy with an auto liability line covers an
  expired auto liability policy). UCR, the IFTA licence, the 2290 and auto liability
  block by default; everything else warns. Set `enforcement` on a record to
  change it. A fleet that has never recorded a paper is never blocked by one.
- **Dispatch warns** (`warnings` on the answer) of a `warn` record that ran
  out, anything that runs out before the last appointment, a trip permit that
  starts after the first stop, and a stop in Kentucky, New York, New Mexico,
  Oregon, Connecticut or California with no KYU, NY HUT, New Mexico
  weight-distance permit, Oregon weight-mile account, Connecticut highway use
  fee registration or CARB Clean Truck Check on file for the company or the
  truck. That last check reads the stops' states only, not the route between
  them, and only once the fleet keeps any compliance record here.
- **Dispatch also warns about insurance**, from the first stop's day (or
  today) through the last appointment's day:
  - a truck, a fleet-owned trailer or a driver not on the schedule of a
    company policy in force that keeps one;
  - an owner-operator or lease-purchase driver with no occupational accident
    or workers' comp cover, and an owner-operator truck with no
    non-trucking liability or bobtail cover;
  - a load worth more than the best cargo limit in force (or loads together
    worth more), no cargo cover at all, or cargo cover with no limit recorded;
  - a hazmat load with a driver lacking the H or X endorsement, or (once the
    fleet keeps compliance records) no PHMSA hazmat registration in force;
  - a customer requirement on one of the trip's loads that no policy in force
    meets.
  The ones about missing cover come only once the fleet keeps an insurance
  policy here. Warnings name policies, never their limits or premiums.

## Who may do what

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver |
|---|---|---|---|---|---|---|
| Read records and the catalog (`compliance:read`) | yes | yes | yes | no | yes | no |
| Create, change, renew, archive, schedules, certificates (`compliance:write`) | yes | yes | no | no | yes | no |
| Customer insurance requirements: read (`customers:read`) / set (`customers:write`) | yes / yes | yes / yes | yes / no | yes / yes | by role | no |

With an external identity provider, map `compliance:read` and
`compliance:write` in its roles. Drivers and truck devices read their permit
book with `me:read`, which they already hold.

## Settings

None of its own. `COMPLIANCE_NOTICE_DAYS` (already there, a tenant
tunable) sets when reminders go out and the `expiring` window.

## Looking into it

- What bears on a truck today, the company's and its carrier's included:
  `GET /v1/compliance/records?forTruckId=<id>`. Only its own: `?truckId=<id>&archived=any`.
- What is about to run out: `GET /v1/compliance/records?status=expiring`, or
  `?expiresBy=<date>`.
- Why dispatch refused: the 409's `expired` list names each record
  (`kind: compliance_record`, `id`, `subject`, `item`, `expiresOn`). Renew it,
  or set its `enforcement` to `warn`, or archive it if it no longer applies.
- In SQL (as the tenant): `select kind, type, truck_id, trailer_id, driver_id,
  valid_from, expires_on, enforcement, archived_at from compliance_record
  order by expires_on`.
- History of a record: `GET /v1/events?entityKind=compliance_record&entityId=<id>`
  (also `compliance_record.scheduled`, `.unscheduled`, `.certificate_sent`
  with the number of recipients, `.certificate_requested`).
- A certificate that did not arrive: `GET /v1/email/messages?purpose=certificate`
  (system admin) shows each message's status and last error.
