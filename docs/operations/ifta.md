# IFTA fuel tax

The admin and deployer guide to IFTA: miles per state and province, worked
out from positions, the trip sheets that correct them, tax rates, the
quarterly return, its filings, and the check of a carrier's fuel-tax
charges. The decisions are IF1 to IF16 in the IFTA decisions record
(2026-12-21).

Upgrading runs migration 0064 (`0064_ifta_distance`), which adds
`ifta_profile`, `ifta_gps_day`, `ifta_gps_miles`, `ifta_crossing`,
`ifta_trip_sheet` and `ifta_trip_sheet_line` (all with tenant row-level
security) and three truck columns: `ifta_coverage` (default `own`), `axles`
and `registered_weight_lbs`. Nothing needs backfilling, no setting is added,
and nothing changes for a fleet until it sets up IFTA. New scopes
`ifta:read` and `ifta:write` go to owners, fleet managers, billing and
safety; an external identity provider must add them to the roles it maps
(docs/identity-providers.md).

## Turning it on

`PUT /v1/ifta/profile` with the base state (a US state in IFTA; Canadian
base jurisdictions come later) and, if the licence is on file as a compliance
record of type `ifta_license`, its id. From then on:

- every hour the `ifta.distance` job works out the miles of every truck that
  sent positions since the last run;
- the positions of trucks with `iftaCoverage` `own` are kept for 52 months,
  whatever `POSITION_RETENTION_DAYS` says (see "Retention" below).

Set each truck's `iftaCoverage`: `own` (in this fleet's return, the
default), `carrier` (an owner-operator leased onto a carrier that files, or
a truck leased to another fleet), or `none` (not a qualified motor vehicle:
2 axles and 26,000 lb or less). `axles` and `registeredWeightLbs` are kept
for the return and IRP.

## How miles are worked out

- Which state or province a point is in comes from boundaries bundled with
  the server, all public domain: the Census Bureau's state lines (2025
  TIGER/Line, simplified to about 50 m), which run to the international
  border and out over the water, and Natural Earth's 1:10m lines for Canada
  and Mexico. Nothing is sent outside. scripts/build-jurisdictions.ts says
  how to rebuild them.
- Lines between two Canadian provinces, or two Mexican states, are still
  Natural Earth's and can be off by a kilometre or more: the Hull part of
  Gatineau, Quebec reads as Ontario. Check the miles of trucks that run along one, and enter
  a trip sheet where they are wrong.
- A day is the fleet's local day (the [company's time zone](fleets.md#the-companys-time-zone)). A stretch between two fixes belongs to the day of the later fix.
- Jitter under 0.1 mile is ignored.
- A fix that would mean faster than 90 mph from the fix before it is held
  until the next one arrives. If the next fix agrees with the old track, the
  held fix was a glitch and is dropped. If it agrees with the held fix, the
  track really moved there (two devices disagreeing, a tracker moved to
  another truck): it restarts from there and the jump counts no miles. The
  day's `jumps` says how often; check those days, and enter a trip sheet if
  miles are missing. One bad fix never adds miles.
- When both ends of a stretch carry an odometer reading that is plausible,
  the odometer gives the distance and GPS the split between jurisdictions.
- A stretch of more than 10 minutes with no fix that moved at least half a
  mile is a gap: counted in a straight line (or by odometer), marked
  `estimated`, and counted on the day. With odometer readings at both ends
  the total is exact but the split between states is still a guess along
  the straight line, so those miles count as estimated too. IFTA expects a GPS reading at least
  every 10 minutes while the engine runs; estimated miles are the ones to
  check, or to replace with a trip sheet, before filing.
- Each change of jurisdiction is logged as a crossing, with its time, place
  and odometer. The time and place, and each day's first and last fix
  times, are shown only to callers with `positions:read`: when and where a
  truck was are positions. Billing and safety (`ifta:read` without
  `positions:read`) see the miles, the crossing's states and its odometer.
- When one truck reports from two sources at once (an ELD and a driver's
  phone), odometer readings rarely pair up and small offsets between the two
  add a little zig-zag; prefer one source per truck.

`GET /v1/ifta/distance?from=&to=` gives miles per truck and jurisdiction,
with each truck's unit number and `coverage` (only `own` trucks go on the fleet's return);
`GET /v1/ifta/trucks/{id}/days?from=&to=` the days behind them.

## Tax rates (instance operators)

Rates are public and the same for every tenant, so the instance keeps one
table, `ifta_rate`, loaded by whoever runs the server:

```
olliefms ifta rates import rates-2026-Q4.csv
olliefms ifta rates list --quarter 2026-Q4
```

The CSV has a header and one line per quarter, jurisdiction and fuel type:

```
quarter,jurisdiction,fuel_type,rate,surcharge
2026-Q4,KY,diesel,0.2460,0.1050
2026-Q4,TN,diesel,0.2700,
```

`rate` and `surcharge` are US dollars per US gallon: the US column of the
quarterly IFTA tax rate matrix (published by IFTA, Inc. each quarter).
`fuel_type` is `diesel` or `gasoline`; `surcharge` may be empty. Every line
is checked before any is written; a rate already held is replaced. The
import is audited (`admin_audit`, command `ifta rates import`) and applies
to the whole instance whatever `--tenant` says. Load each quarter's rates
before fleets file it: a jurisdiction with no rate shows a `missing_rate`
warning and no tax. Tenants read them at `GET /v1/ifta/rates?quarter=`.

Upgrading runs migration 0065 (`0065_ifta_return`), which adds `ifta_rate`
(an instance table, no tenant) and `ifta_return` (tenant row-level
security), and the expense category `fuel_tax`.

## The quarterly return

`GET /v1/ifta/returns/{quarter}` (for example `2026-Q4`) answers the live
draft, worked out now:

- **Trucks**: those with `iftaCoverage` `own` today (not as it was during
  the quarter: changing a truck's coverage changes the drafts of earlier
  quarters too, and a filed quarter then shows `changed_since_filed`), with
  miles or fuel in the quarter.
- **Miles**: their miles per jurisdiction (GPS days and trip sheets, as
  above), whole numbers.
- **Fuel**: expenses in category `fuel`, `fuelType` `diesel` or `gasoline`,
  submitted or approved (not rejected or voided), on one of those trucks,
  with `incurredOn` in the quarter. Litres become US gallons. DEF and reefer
  fuel are left out. Fuel with no `fuelType` counts as diesel, with a
  warning. A truck burns gasoline when all its typed fuel that quarter was
  gasoline, else diesel; fuel of its other type (gasoline in a diesel
  truck) has no miles to set against and is left out, with a warning.
- **MPG** per fuel type: all its miles (non-member jurisdictions and exempt
  miles included) over all its gallons, to 2 places.
- **Per member jurisdiction**: taxable gallons = taxable miles / MPG;
  tax-paid gallons = gallons bought there; net = taxable - tax-paid; tax =
  net x rate (negative: a credit); surcharge = taxable gallons x surcharge
  (never credited); due = tax + surcharge. The total due is what goes on
  the base state's return (before any interest or penalty for filing late,
  which the base state works out).

The draft lists warnings to clear before filing: fuel with no state, no
quantity, no truck or no fuel type; fuel of a truck's other fuel type; fuel bought somewhere the truck had no miles that day
or the days either side (a mistyped state, or a card used on the wrong
truck); fuel on a truck with no miles; miles with no fuel; estimated miles
and track jumps per truck; a missing rate; and an `own` truck of 2 axles and
26,000 lb or less (not an IFTA qualified vehicle on its own). A warning
names its fuel expense's id only to callers with `expenses:read`. A trip sheet
clears the estimated miles and jumps of the days it covers.

The draft is read in one snapshot (repeatable read), so miles and fuel are
consistent with each other.

## Filing and amendments

The server does not file: file in the base state's portal, then record it
with `POST /v1/ifta/returns/{quarter}/filings {filedOn, confirmation?,
amountPaid?, notes?}`. That freezes the draft as it stood. From then on the
return shows `status` `filed`, or `changed_since_filed` with the difference
line by line once late positions, a trip sheet, a fuel expense or a rate
changes it: what an amended return needs. Recording another filing of the
same quarter freezes the next version (an amendment); earlier versions stay
at `GET /v1/ifta/returns/{quarter}/filings/{version}`. A filing keeps its
trucks' unit numbers as they were that day; one recorded before the server
kept them shows today's, or the id of a truck since deleted. A server from
before this change can't build the audit package of a filing recorded after
it, so don't run old and new instances side by side or roll back once a
return is filed.

A mistyped confirmation number, amount paid or note, or a payment made later,
is corrected on the filing itself: `PATCH
/v1/ifta/returns/{quarter}/filings/{version} {confirmation?, amountPaid?,
notes?}` (`ifta:write`). Only the fields given change, and `null` clears one.
The figures, the day filed and `keepUntil` never change. The event
`ifta_return.updated` keeps the old and new values and who changed them. The
PDF of that version prints the corrected confirmation number.

A filing is refused (409 `ifta-state`) while a jurisdiction on the return
has no rate loaded, while the return says `recomputing` (some of its miles
are waiting to be worked out again; try later), and when it would repeat the latest version exactly
(same day, same figures, whatever the warnings). `filedOn` must be after the quarter and not in the
future, and a quarter older than the 52-month record period can't be filed
(400). While a filing reads its figures, the `ifta.distance` job waits, so
with `recomputing` a filing never freezes half a recompute.

A filing also sets how long its records are kept: until 4 years after the
later of the due date and the filing date (`keepUntil`). A return filed late
keeps its quarter's positions past the usual 52 months.

## Exports and the audit package

- `GET /v1/ifta/returns/{quarter}/csv` and `/pdf`: the return laid out like
  the IFTA return, to type into the base state's portal or keep. Add
  `?version=N` for a filed version as filed; without it, the live draft
  (the PDF is marked as a draft).
- `GET /v1/ifta/returns/{quarter}/audit`: a ZIP of CSV files, the records an
  auditor asks for: `return.csv`, `gps-days.csv` (miles per truck, day and
  jurisdiction, with odometer readings, gaps and jumps; a day with readings
  but no miles has a line with no jurisdiction), `crossings.csv`,
  `trip-sheets.csv` and `fuel.csv` (date, seller, state, fuel type,
  quantity, unit price, amount, and `in_return` with the warnings that left
  a purchase out, so the file adds up to the return's gallons; DEF and other
  fuel are listed but never counted; receipts are the documents linked to
  each expense). `fuel.csv` needs `expenses:read`; crossing times and places
  need `positions:read`. For a filed version, `return.csv` is as filed and
  the other files are the records as they stand now (the README says so);
  the return's changed-since-filed view shows what moved.
- `GET /v1/ifta/trucks/{id}/positions.csv?quarter=`: a truck's raw GPS
  readings for the quarter (the fleet's local days, as in `gps-days.csv`) in
  the fields the record rules name (UTC date and time, latitude and
  longitude to 4 places, odometer). Needs `positions:read`. Streamed in
  pages of 5,000 readings, so a quarter of readings every few seconds
  (well over 100 MB) never sits in memory; a proxy in front must not buffer
  or time out a long download.

All exports download as attachments.

## The due-date notice

While a tenant has a profile and at least one truck with `iftaCoverage`
`own` (a fleet whose carrier files for every truck owes no return), the
hourly compliance scan raises `ifta.due` to every `ifta:read` holder, from
06:00 fleet time, while the last quarter's return has no filing recorded:
once from 15 days before its due date, and once after the date passes. A
due date on a Saturday or Sunday moves to the Monday, as IFTA does;
jurisdiction holidays are not modelled. Each stage is raised once (tenant
setting `ifta.due.sent`). Recording the filing stops it.

## Leased owner-operators: checking the carrier's charges

A truck with `iftaCoverage` `carrier` is left out of the fleet's return:
its carrier files. Record what the carrier charges for fuel tax (usually a
deduction on the settlement) as expenses in category `fuel_tax` on the
truck. `GET /v1/ifta/carrier-check/{quarter}` then shows, per such truck,
what its own miles and fuel come to (the same computation, with the truck's
own MPG and the instance's rates), what the carrier charged, and the
difference. A charge counts its approved amount when it was approved in
part. The charges themselves need `expenses:read`.

Expense amounts are positive, so a month where the carrier passed back a
credit can't be recorded as a negative charge yet: record the month's net
charge, and leave a credit month out with a note on the next charge.

## Trip sheets

A trip sheet (`/v1/ifta/trip-sheets`) is the distance record a driver or the
office keeps by hand: dates, origin, destination, route, odometer at both
ends and miles per jurisdiction, with exempt miles (off-highway, a private
road, an exempt toll road) and why. For the days it covers it replaces the
truck's GPS days, so it is also how to correct a bad GPS day. A sheet lies in
one quarter and two live sheets of a truck never share a day. Archive one to
let the GPS days count again.

## Recomputing

Positions that arrive late are picked up by the next hourly run: the job
rewrites the days they were taken on, through the day of the truck's next
fix after them. Positions taken more than 400 days ago (a device whose clock
jumped back) are left alone by the hourly run. After changing the fleet's
time zone, or to redo a range at once, `POST /v1/ifta/distance/recompute
{from, to, truckId?}` (at most 400 days; at most 10 recomputes waiting per
tenant, 409 `ifta-state` past that).

A recompute never replaces a stored day with one worked out from fewer
positions: once positions are pruned (past 52 months, or while a truck's
`iftaCoverage` was not `own`), the stored day is the record and stays.

The job works in slices of at most six transactions of 31 truck-days each,
queueing the rest as a new job, so a long recompute or a first run over a
fleet's history never holds the shared `default` job lane for long.

## When the state lines change

A release can ship better state lines. The first hourly run after such an
upgrade starts working out again the GPS days of the current quarter and the
four before it, except quarters with a filing recorded. It needs nothing
from you, and it happens once. Last quarter goes first. Until a quarter is
done its return says `recomputing` and can't be filed here.

It runs in turns of about 20 seconds in the shared `default` job lane.
Expect a few seconds a truck and quarter with a position a minute, more with
denser ones, so hours for a fleet of a thousand trucks: upgrade in a quiet
hour. A failed or lost run is taken up again where it stopped. A truck that
fails five times is left as it was, with a line in the server log
(`gave up redoing truck`): recompute that quarter for it by hand.

Stop every old instance before starting the new release: an old one still
running works out miles with the old lines. After going back to an older
release and upgrading again, delete the `tenant_setting` rows
`ifta.distance.boundaries` and `ifta.distance.redo`, so that the days worked
out in between are done again.

**The release of 2026-12-22 is one.** Before it, points within a few
kilometres of the Mexican or Canadian border, on some river borders between
states, and on some coasts could count for the wrong side or for no state:
the west side of Laredo counted as Mexico. Some border crossings were also missing
from the crossing log (their miles were right). Miles away from borders and coasts are not
affected.

A quarter already filed is left alone: its filing never changes, and the GPS
days behind it stay as they were filed. To see whether it was affected:

1. Pick the filed quarters of trucks that ran near those borders.
2. Download the quarter's audit package first, if you want the old records.
3. `POST /v1/ifta/distance/recompute` with the quarter's first and last day.
4. Read `GET /v1/ifta/returns/{quarter}` until `recomputing` is false. Then
   `filed` means no figure moved.
   `changed_since_filed` shows the difference line by line: what an amended
   return would say. Whether to amend is between the fleet and its base
   state; if it does, record the amended filing as usual.

A recompute can't be undone, but the filing keeps the figures as filed.
Record a filing made in the state's portal before upgrading if it is not
recorded yet: without one, the quarter counts as unfiled and is worked out
again.

The carrier check of a quarter follows the same rule: its trucks' days are
worked out again unless the fleet's own return for that quarter is filed.

A day whose positions are gone keeps the miles it had. Trucks with
`iftaCoverage` `carrier` keep positions only for `POSITION_RETENTION_DAYS`
(180 by default), so their older quarters stay on the old lines.

## Retention

IFTA requires distance and fuel records for 4 years after the later of a
return's due date and its filing date, and for GPS-based records the
readings themselves. While a tenant has an IFTA profile, `positions.prune`
keeps the positions of its `own` trucks for 52 months (a position is at most
3 months before its quarter ends, the return is due a month later, plus 4
years). A return recorded as filed late keeps its quarter's positions until
4 years after the filing date. GPS days
and crossings are never pruned. Size the database for roughly 150,000 to
180,000 positions a long-haul truck a year (one a minute over 2,500 to 3,000
driving hours), about 200 bytes each with indexes, kept for 52 months: some
130 to 150 MB a truck.

Migration 0064 adds two indexes on `position` (`received_at`, and
`recorded_at` where there is no truck). On a large table they take a while
to build and block position writes meanwhile: run it in a quiet hour.

## Inspecting and fixing

- `job` rows of kind `ifta.distance` show the hourly runs (empty payload),
  recomputes (`from`, `to`), slices of work still to do (`work`) and the
  work after the state lines changed (`redo`). Each is tried five times; a
  recompute or slice that still failed is tried again every hour for a day
  (its quarters say `recomputing` meanwhile), then left `failed`: read its
  `last_error`, then recompute those days;
  `tenant_setting` key `ifta.distance.cursor` is the last hourly run, and
  `ifta.distance.boundaries` the version of the state lines all is done with, and
  `ifta.distance.redo` how far that work has got while it goes on (the
  quarters left and the last truck done). Delete both to have the unfiled
  quarters worked out again.
- A day with more miles than expected: look at its crossings and gaps
  (`/v1/ifta/trucks/{id}/days`), and enter a trip sheet for it if GPS was
  wrong.
- Multi-instance: the job takes a per-tenant advisory lock while it rewrites
  days, so two instances never rewrite the same tenant at once.
- `ifta_return` rows are the filings, one per quarter and version, with the
  figures as filed in `figures`; never edit or delete one by hand (record an
  amendment, or correct its confirmation, amount paid or notes with the
  `PATCH` above). `ifta_rate` holds the instance's rates.
- A return that looks wrong: read its `warnings` first. Fuel totals come
  from expenses, so fix the expense (its state, quantity, truck or fuel
  type) rather than the return.
