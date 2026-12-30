# Customers, loads and invoices: setting up and running

For whoever sets up and administers an olliefms server. The rules are in
`docs/STATE_MACHINES.md` (sections 25 to 28); the API is in `src/llms.txt` and
`openapi.json`.

## What there is

- **Customers** (`/v1/customers`): the bill-to parties, the shipper, broker or
  agent a load is invoiced to, with an optional billing address, invoice email
  addresses, phone, payment terms (net days), credit limit, and MC and DOT
  numbers.
- **Loads** (`/v1/loads`): customer orders. A load names its customer and
  carries the load number, the customer's reference, commodity, weight, piece
  count, equipment type, miles, instructions for the driver, office notes and
  tags; its planned stops; and its revenue lines.
- **Planned stops**: the pickups and deliveries on a load, each at a facility,
  with an appointment time or window, a service type (live load, drop and hook
  and so on), a pickup or delivery number and an optional label shown to the
  driver in place of the facility's name. What actually happens at a stop
  (arrival, departure, ETA) is recorded on the trip that carries it
  (`docs/operations/trips.md`); the load's stop shows that trip and its
  actual times as `trip`.
- **Revenue lines**: what the customer pays, line by line (linehaul, fuel
  surcharge, detention, layover, lumper, stop-off, TONU, accessorial, other).
- **Invoices** (`/v1/invoices`): bills, each with a number unique for ever, an
  invoice date and a due date, and the customer's billing details and the
  revenue lines as they were when it was issued. A standard invoice bills one
  load, a summary invoice several loads of one customer, and a supplemental
  invoice the revenue lines added to an invoice's loads after it was issued
  (a detention or lumper charge found after billing), numbered after the
  original (`1001-S1`). Each revenue line shows the live invoice billing it
  (`billedOn`); a billed line cannot change while that invoice stands.

A load's status is `open`, `cancelled` or `invoiced`. Nothing on the load
records whether it is dispatched or delivered: its trips say that, so it can
never disagree with them. The load shows `deliveredAt` once every delivery
stop has been departed on a trip.

With a routing service set up, `miles` is filled in with what a truck route takes
over the planned stops, unless a person enters a number. The built-in map of US main
roads only suggests it (`suggestedMiles`):
[computed-miles.md](computed-miles.md). `GET /v1/loads/{id}/route` is the line
to draw on a map: [routing.md](routing.md).

## Settings and upgrade

This feature adds no environment variable and needs nothing installed. Its
tables (`customer`, `load`, `load_stop`, `load_rate_item`,
`load_number_counter`) come with migration 0036, which only adds. Invoices
(`invoice`, `invoice_line`, `invoice_number_counter`) and the customer billing
fields come with migration 0040. Stop servers running the older version before
migrating, as usual: an older server writes the invoice columns 0040 removes.

### Upgrading past migration 0058

Migration 0058 changes existing rows, in one transaction, and adds no setting:

- `invoice.load_id` becomes a row in the new `invoice_load` table for each
  invoice (voided ones included), and every invoice is `kind` `standard`.
- Each invoice line gets the load it bills (`invoice_line.load_id`) and, for
  an invoice that is not void, the load's revenue line it bills
  (`rate_item_id`), matched by position, type and amount (an invoiced load's
  lines could not change, so they match). A voided invoice's lines name no
  revenue line. If a live invoice's line matches none, the migration stops
  with "a live invoice line matches no revenue line" and changes nothing:
  void that invoice on the older server (or put the load's lines back as
  billed) and upgrade again.
- The unique index on `load.invoice_id` becomes a plain index: several loads
  now point at the same summary invoice.

Stop servers running the older version before migrating: an older server
reads `invoice.load_id`, which 0058 removes. Clients that read an invoice's
`load` keep working (it is the first load); `loads` lists them all. To check
afterwards that every invoice kept its load:
`select count(*) from invoice i where not exists (select 1 from invoice_load l where l.invoice_id = i.id)`
answers 0.

### Upgrading past migration 0040

Migration 0040 changes existing rows, in one transaction:

- Each customer's billing email becomes the only entry of its invoice email
  list, lowercased. The `billingEmail` field is gone from the API; use
  `invoiceEmails`.
- Every load invoiced before the upgrade gets an invoice record: its invoice
  number, its invoice date, due the same day (there were no payment terms
  before), the customer's billing details as they are at the upgrade, and the
  load's revenue lines. A load invoiced without a number gets `INV-<load
  number>`; when two loads had the same invoice number, the later one gets
  `-2`, `-3` and so on after it. Check those afterwards:
  `GET /v1/invoices?q=INV-` and look for numbers ending in `-2`.
- `PUT` and `DELETE /v1/loads/{id}/invoice` are gone: issue with
  `POST /v1/invoices`, correct with `PATCH /v1/invoices/{id}`, void with
  `POST /v1/invoices/{id}/void`. A load's `invoice` is now
  `{id, invoiceNumber, invoicedOn, dueOn, status}`.

Payment terms start empty (due on receipt) and credit limits unset: set them
per customer after upgrading.

Migration 0076 adds indexes on stop times for the lists' time window; see
`docs/operations/trips.md`.

Migration 0038 adds trigram (GIN) indexes on `load.load_number` and
`load.customer_ref` for the list's `q` search, like the facility and customer
ones; it needs `pg_trgm`, which migration 0031 already installed. It builds
the indexes in the migration (not concurrently), so loads cannot be written
while it runs: a second or two for tens of thousands of loads. It changes no
row and adds no setting.

The scopes it uses were already in every role bundle, so no account needs
changing: owners, fleet managers and dispatchers can work with customers and
loads, see and set revenue lines, cancel and invoice; only owners and fleet
managers can delete a load. Since R22 (migration 0037), drivers and truck
devices hold `loads:read:self` and see the loads on their own trips, with only
the load number and the instructions for the driver, and on their trip's stops
the pickup or delivery number; nothing else of the load
(customer, commodity, weight, revenue, notes) reaches them. A service
account or external identity provider that should work with loads needs
`loads:read` and `loads:write`, plus `rates:read` and `rates:write` for revenue,
`customers:read` and `customers:write` for customers, and `loads:cancel` and
`loads:invoice` as needed (`docs/scopes.md`). Invoices are read with
`loads:read` (their lines and total, and a customer's credit exposure, need
`rates:read` as well) and written with `loads:invoice`, which owners, fleet
managers and dispatchers hold.

## Setting up

1. Create facilities for the places you pick up and deliver, and give each a
   time zone or let it come from its geocoded coordinates (see
   `docs/operations/jobs-and-geocoding.md`). A stop's appointment is kept in
   its facility's time zone. A stop at a facility with no time zone yet needs
   the stop's `timezone` given.
2. Create a customer for each party you bill. Names are unique among active
   customers, ignoring case. Give it its payment terms (`paymentTermsDays`:
   30 for net 30; left empty, invoices are due on their date), the addresses
   invoices go to (`invoiceEmails`), and for a broker its MC number (shown on
   its invoices) and DOT number. A credit limit is optional; it is shown
   against what the customer owes and never stops a load being booked.
   One your trucks are leased to also has `carrier` details; see [leases.md](leases.md).
   Set `requiredDocuments` (such as `["pod"]`) for a customer that needs
   paperwork with each invoice, and `podFromBol` if a signed BOL will do. The
   fleet default for new customers is at `/v1/settings/required-documents`;
   see `docs/operations/documents.md`.
3. Create loads. Without a `loadNumber` a load is numbered `LD-<year>-<n>`,
   counting up each year. With your own numbers (often the broker's), a number
   is unique per customer among loads that are not cancelled.

## Customers with loose appointments

Some customers put a set time on every rate confirmation, whether or not the dock
keeps to it. Enter the time as given, and give the customer an
`arrivalGraceMinutes` (`PATCH /v1/customers/{id}`): how long after the appointment
its trucks may come and not be late, up to 10080 minutes (a week).

- A load can have its own, and so can one of its stops; the stop's counts before the
  load's, and the load's before the customer's. 0 is a strict appointment, and
  `null` goes back to the next one up. Each stop's `arrivalGrace` says what counts
  and whose it is.
- It decides on-time figures, running-late notices, the needs-attention list,
  hours plans and bonuses. Minutes late are counted from the appointment, not
  from the end of the grace.
- It counts for past loads too, as soon as it is set. Bonuses already
  approved don't change. A bonus not decided yet may.
- It doesn't change detention pay, which has its own `lateGraceMinutes`
  ([trips.md](trips.md)).
- Drivers and the customer's tracking page aren't shown it.

An invoiced load's own can still be changed, its stops' no longer.

Why it works this way: [design/arrival-grace.md](../design/arrival-grace.md).
Upgrade: migration 0118 adds the three empty columns and changes no row. There is
no setting for the server, and nothing changes until a grace is set, except that
stops with the same arrival and departure, mostly moved from v2 with only one of
the two known, are no longer counted as late or on time.

## Day to day

- **Changing a load**: a `PATCH` changes only the fields it names. Nothing is
  recomputed or cleared as a side effect: changing a stop's notes leaves the
  load's miles, its revenue and its other stops as they were. To change one
  stop, use `PATCH /v1/loads/{id}/stops/{stopId}`; to add, remove or reorder
  stops, send the whole `stops` list, naming existing stops by `id`.
- **Changing revenue lines**: send the whole `rateItems` list. Name an
  existing line by `id` to keep it (giving only the fields that change); a
  line without an `id` is new, and a line left out is removed. Lines keep
  their ids, so later records (settlements, supplemental invoices) can point
  at them. Sending the lines back exactly as they are, with or without ids,
  changes nothing.
- **Appointment status**: each stop's `appointmentKind` is `to_schedule`
  (not booked yet; no times), `fcfs` (first come, first served within a
  window: give the start and end) or `appointment` (a booked time or
  window). Leave the times out to add a stop still to be scheduled; giving a
  start later books it. A trip waits to be dispatched until its first stop
  is booked. A load's first stop must be a pickup, and no delivery may be
  booked to start before the first pickup (400).
- **Appointment times**: enter them as local times at the stop
  (`2026-12-04T15:00`), or with an offset. A local time that does not exist or
  happens twice (the night the clocks change) is refused: give it with an
  offset. Moving a stop to a facility in another time zone keeps its local
  appointment time (08:00 stays 08:00 at the new place) unless the times are
  given again.
- **Cancelled loads**: `PUT /v1/loads/{id}/cancellation` with a reason (tonu,
  customer_cancelled, no_driver_available, equipment_failure, weather, or other
  with a note). The revenue lines stay as booked, and a copy is kept as the
  load's `bookedRateItems`. `DELETE` on the same path reinstates the load and
  puts the booked lines back, under the ids they had; if the customer has
  tendered its number again on another load meanwhile, that is 409
  `load-number-taken`. When the lines were changed while the load was
  cancelled (a TONU fee, say), putting the booked ones back is a revenue
  change, so the caller needs `rates:write` as well as `loads:cancel` (403
  `insufficient_scope`, and the load stays cancelled). The built-in roles that
  hold `loads:cancel` all hold `rates:write`; a service account given
  `loads:cancel` alone can still reinstate a load whose lines did not change.
- **TONU**: cancel with reason `tonu`, set the revenue lines to the TONU fee
  (detention or other charges may go with it, linehaul and fuel surcharge may
  not: 409 `load-tonu-lines`), then invoice. The booked rate stays readable as
  `bookedRateItems`. Any other cancelled load cannot be invoiced (409
  `load-cancelled`). A load a trip still carries (a trip not cancelled with
  one of its stops on it, not skipped) cannot be cancelled (409 `load-on-trip`):
  cancel the trip, or take the load's stops off it, first. A trip TONU never
  cancels the load.
- **Invoicing**: `POST /v1/invoices` with the `loadId`, and an invoice number
  if you number your own (else the next `INV-<year>-<n>`) and the date if not
  today (today is the date in the company's time zone). The due date is the invoice
  date plus the customer's payment terms unless given. The invoice copies the
  load's revenue lines and the customer's name, billing address, invoice
  emails and MC number, so changing the customer afterwards does not change an
  invoice already sent. Invoice numbers are unique among all invoices, voided
  ones included, and never given out twice (409 `invoice-number-taken`). A
  load with no revenue lines, or a total of zero or less, is refused (409
  `load-no-revenue`). Administrative loads can be invoiced any time. An open
  freight load is invoiced once every delivery stop has been departed on a
  trip; until then it is refused (409 `load-not-delivered`). Proof of delivery
  is not checked yet.
  An invoiced load is closed: only its notes and tags change, and it cannot be
  cancelled or deleted (409 `load-invoiced`).
- **Correcting an invoice**: `PATCH /v1/invoices/{id}` changes the number,
  dates or notes, and only those named (moving the invoice date does not move
  the due date). The lines and bill-to never change: to bill something
  different, void the invoice, correct the load or customer, and issue a new
  one.
- **Voiding**: `POST /v1/invoices/{id}/void` with a reason. The invoice stays,
  marked void, under its number; the load is open again (or cancelled again,
  for a TONU). A paid invoice is refused (409 `invoice-paid`): take the
  payment off first. A load that was ever invoiced cannot be deleted, since its
  voided invoice still names it; cancel it instead.
- **Payment**: `PUT /v1/invoices/{id}/payment` with `paidOn` when the customer
  has paid in full; `DELETE` takes it off. Partial payments, short pays and
  factoring are not tracked yet (they come with settlements).
- **Overdue**: an issued invoice whose due date is before today (the default
  terminal's date) answers `overdue: true`; `GET /v1/invoices?overdue=true`
  lists them.
- **Credit**: a customer read with `rates:read` answers `creditExposure`:
  issued invoices past due, issued invoices not yet due, and the revenue of
  open loads not yet invoiced, with their total and whether it is over the
  credit limit. Nothing is refused for being over the limit.
- **A load entered by mistake**: `DELETE /v1/loads/{id}` (`loads:delete`,
  owners and fleet managers) while it is open and no trip names any of its
  stops (409 `load-on-trip`; delete or change the trip first). A cancelled or
  invoiced load, or one ever invoiced, is a record and is kept (409
  `load-cancelled` or `load-invoiced`). A stop a trip names cannot be removed from the load
  either (409 `load-on-trip`), and once a trip has arrived at a stop, its
  type, facility, time zone and appointment no longer change (409
  `load-on-trip`); its reference, label and notes still do. Its stops and revenue
  lines go with it; the event journal keeps `load.deleted`.
- **Wrong kind**: a load's kind (freight or administrative) cannot change
  (409 `load-kind-fixed`). Cancel it and create a load of the right kind.
- **A customer you no longer bill**: archive it (`archived: true`). It keeps
  its loads and gets no new ones (409 `customer-unavailable`).
- **Facilities**: a facility a load's stop names cannot be deleted (409
  `facility-in-use`); archive it instead. An archived facility stays on the
  stops that name it but cannot be put on a stop again.

## Who sees revenue

Revenue lines and their total are answered only to callers holding
`rates:read`. Anyone else reading a load gets it without `rateItems` and
`rateTotal` (or `bookedRateItems`), an invoice without `lines` and `total`,
and a customer without `creditExposure`. Setting revenue lines needs `rates:write` as well as `loads:write`
(403 `insufficient_scope` otherwise), and so does reinstating a load when that
would change its lines. A `load.updated` event names `rateItems` as changed to
every reader, and its old and new lines (`payload.before`, `payload.after`)
are answered by `GET /v1/events` only to callers holding `rates:read`. The
journal itself stores them, so anyone with database access sees them.

## Inspecting

- Loads by status: `GET /v1/loads?status=cancelled`, or several:
  `?status=open,invoiced`.
- One day's loads: `GET /v1/loads?from=2026-12-22T00:00:00-06:00&to=2026-12-23T00:00:00-06:00`:
  every load whose time from first to last stop meets the day (see
  `docs/operations/trips.md`; trips' ETAs count only for a caller with
  `trips:read` and `stops:read`).
- The latest loads first: `GET /v1/loads?order=newest` (by when they were made).
- Sorted by a column: `sort=loadNumber`, `customerName`, `firstAppointment`,
  `lastAppointment` or `rateTotal` (needs `rates:read`), with `-` in front the
  other way round. It replaces `order`.
- A load by what you know of it: `GET /v1/loads?q=<text>`, over the load number,
  the customer's reference and name, the trip number, and stop references,
  labels and places.
- The trips carrying a load: `GET /v1/trips?loadId=<id>`.
- A customer's loads: `GET /v1/loads?customerId=<id>`.
- Loads stopping at a facility: `GET /v1/loads?facilityId=<id>`.
- Loads picking up in a date range: `GET /v1/loads?pickupFrom=2026-12-09&pickupTo=2026-12-12`.
  The dates are the first pickup's appointment date in that stop's own time
  zone, both ends included; a load whose first pickup is still to be
  scheduled is left out. Before the fix of 2026-12-22 this filter failed (500)
  when it met a stop whose zone was an older name (`US/Central`), and took an
  offset (`-05:00`) for the wrong day.
- A load's history: `GET /v1/events?entityId=<load id>` shows every
  create, change (with the fields that changed and their old and new values),
  cancellation and invoice, and who made it.
- A customer's invoices: `GET /v1/invoices?customerId=<id>`; a load's,
  voided ones included: `GET /v1/invoices?loadId=<id>`; unpaid ones:
  `GET /v1/invoices?status=issued`.
- An invoice's history: `GET /v1/events?entityId=<invoice id>`
  (`invoice.created`, then `invoice.updated` naming what changed: `status`
  for a void, `payment`, or the corrected fields, with their old and new values).
