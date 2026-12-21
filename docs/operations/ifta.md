# IFTA fuel tax

The admin and deployer guide to IFTA: miles per state and province, worked
out from positions, and the trip sheets that correct them. The decisions are
IF1 to IF16 in the IFTA decisions record (2026-12-21). The quarterly return
(tax rates, fuel, filing) and its exports come in later releases.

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
  the server (Natural Earth's 1:10m states and provinces, public domain,
  simplified to about 50 m). Nothing is sent outside. To rebuild them:
  `npx tsx scripts/build-jurisdictions.ts <ne_10m_admin_1_states_provinces.geojson>`.
- A day is the fleet's local day (the default terminal's time zone, else
  UTC). A stretch between two fixes belongs to the day of the later fix.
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
with each truck's `coverage` (only `own` trucks go on the fleet's return);
`GET /v1/ifta/trucks/{id}/days?from=&to=` the days behind them.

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

## Retention

IFTA requires distance and fuel records for 4 years after the later of a
return's due date and its filing date, and for GPS-based records the
readings themselves. While a tenant has an IFTA profile, `positions.prune`
keeps the positions of its `own` trucks for 52 months (a position is at most
3 months before its quarter ends, the return is due a month later, plus 4
years). A return filed late needs the positions kept longer: set
`POSITION_RETENTION_DAYS` above 52 months, or 0, if that happens. GPS days
and crossings are never pruned. Size the database for roughly 150,000 to
180,000 positions a long-haul truck a year (one a minute over 2,500 to 3,000
driving hours), about 200 bytes each with indexes, kept for 52 months: some
130 to 150 MB a truck.

Migration 0064 adds two indexes on `position` (`received_at`, and
`recorded_at` where there is no truck). On a large table they take a while
to build and block position writes meanwhile: run it in a quiet hour.

## Inspecting and fixing

- `job` rows of kind `ifta.distance` show the hourly runs (empty payload),
  recomputes (`from`, `to`) and slices of work still to do (`work`);
  `tenant_setting` key `ifta.distance.cursor` is the last hourly run.
- A day with more miles than expected: look at its crossings and gaps
  (`/v1/ifta/trucks/{id}/days`), and enter a trip sheet for it if GPS was
  wrong.
- Multi-instance: the job takes a per-tenant advisory lock while it rewrites
  days, so two instances never rewrite the same tenant at once.
