# Customers and loads: setting up and running

For whoever sets up and administers an olliefms server. The rules are in
`docs/STATE_MACHINES.md` (sections 25 and 26); the API is in `src/llms.txt` and
`openapi.json`.

## What there is

- **Customers** (`/v1/customers`): the bill-to parties, the shipper, broker or
  agent a load is invoiced to, with an optional billing address, billing email
  and phone.
- **Loads** (`/v1/loads`): customer orders. A load names its customer and
  carries the load number, the customer's reference, commodity, weight, piece
  count, equipment type, miles, instructions for the driver, office notes and
  tags; its planned stops; and its revenue lines.
- **Planned stops**: the pickups and deliveries on a load, each at a facility,
  with an appointment time or window, a service type (live load, drop and hook
  and so on) and a pickup or delivery number. What actually happens at a stop
  (arrival, departure, ETA) belongs to trips, a later release.
- **Revenue lines**: what the customer pays, line by line (linehaul, fuel
  surcharge, detention, layover, lumper, stop-off, TONU, accessorial, other).

A load's status is `open`, `cancelled` or `invoiced`. Nothing records whether a
load is assigned, dispatched or delivered: trips will say that, so it can never
disagree with them.

## Settings and upgrade

This feature adds no environment variable and needs nothing installed. Its
tables (`customer`, `load`, `load_stop`, `load_rate_item`,
`load_number_counter`) come with migration 0036, which only adds: no existing
row changes. Stop servers running the older version before migrating, as
usual.

Migration 0037 adds trigram (GIN) indexes on `load.load_number` and
`load.customer_ref` for the list's `q` search, like the facility and customer
ones; it needs `pg_trgm`, which migration 0031 already installed. It builds
the indexes in the migration (not concurrently), so loads cannot be written
while it runs: a second or two for tens of thousands of loads. It changes no
row and adds no setting.

The scopes it uses were already in every role bundle, so no account needs
changing: owners, fleet managers and dispatchers can work with customers and
loads, see and set revenue lines, cancel and invoice; only owners and fleet
managers can delete a load. Drivers and truck devices see no loads. A service
account or external identity provider that should work with loads needs
`loads:read` and `loads:write`, plus `rates:read` and `rates:write` for revenue,
`customers:read` and `customers:write` for customers, and `loads:cancel` and
`loads:invoice` as needed (`docs/scopes.md`).

## Setting up

1. Create facilities for the places you pick up and deliver, and give each a
   time zone or let it come from its geocoded coordinates (see
   `docs/operations/jobs-and-geocoding.md`). A stop's appointment is kept in
   its facility's time zone. A stop at a facility with no time zone yet needs
   the stop's `timezone` given.
2. Create a customer for each party you bill. Names are unique among active
   customers, ignoring case.
3. Create loads. Without a `loadNumber` a load is numbered `LD-<year>-<n>`,
   counting up each year. With your own numbers (often the broker's), a number
   is unique per customer among loads that are not cancelled.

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
  `load-cancelled`).
- **Invoicing**: `PUT /v1/loads/{id}/invoice`, with the invoice number and date
  if you have them (the date defaults to today in the default terminal's time
  zone). The same call corrects them later. A load with no revenue lines, or
  a total of zero or less, is refused (409 `load-no-revenue`). Administrative
  loads can be
  invoiced any time. A freight load is invoiced once delivered; deliveries are
  recorded on trips, which arrive in R22, so until then an open freight load is
  refused (409 `load-not-delivered`) and only TONU-cancelled freight loads can
  be invoiced. An invoiced load is closed: only
  its notes and tags change, and it cannot be cancelled or deleted (409
  `load-invoiced`). `DELETE /v1/loads/{id}/invoice` voids the invoice.
- **A load entered by mistake**: `DELETE /v1/loads/{id}` (`loads:delete`,
  owners and fleet managers) while it is open. A cancelled or invoiced load is
  a record and is kept (409 `load-cancelled` or `load-invoiced`). Its stops and revenue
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
`rateTotal` (or `bookedRateItems`). Setting revenue lines needs `rates:write` as well as `loads:write`
(403 `insufficient_scope` otherwise), and so does reinstating a load when that
would change its lines. Events name `rateItems` as changed but
never carry an amount.

## Inspecting

- Loads by status: `GET /v1/loads?status=cancelled`.
- A customer's loads: `GET /v1/loads?customerId=<id>`.
- Loads stopping at a facility: `GET /v1/loads?facilityId=<id>`.
- A load's history: `GET /v1/events?entityId=<load id>` shows every
  create, change (with the fields that changed), cancellation and invoice, and
  who made it.
