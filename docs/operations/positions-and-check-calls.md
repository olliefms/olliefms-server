# Positions, check calls and the geofence

For whoever sets up and administers an olliefms server. The rules are in
`docs/STATE_MACHINES.md` (sections 19, 27, 29 and 30); the API is in
`src/llms.txt` and `openapi.json`.

## What there is

- **Positions** (`/v1/positions`): where a truck or a driver was at a moment,
  with optional accuracy, heading, speed and odometer. A truck device reports
  its truck; a driver's own app reports the driver, and the server adds the
  truck they were seated in then; a telematics integration (a service account
  holding `positions:write`) names the truck or driver of every point. Points
  come in batches of up to 1,000, so a tablet that was offline can send its
  backlog. A point the same sender already sent for the same moment is
  ignored, so a batch can be sent again after a timeout. Positions are kept in
  their own table, never in the event journal, and write no events.
  Each sender keeps at most one point per `POSITION_MIN_INTERVAL_SECONDS` for
  each truck or driver, and stores at most `POSITION_HOURLY_LIMIT` points in
  any hour, so one account or device cannot fill the database (see
  "Limits per sender" below).
- **Check calls** (`/v1/trips/{id}/check-calls`, `/v1/check-calls`): status
  reports on a dispatched or moving trip: en route, at a stop, delayed (with a
  reason: traffic, weather, breakdown, shipper or receiver, driver, hours of
  service, other), issue, or other; with a place (coordinates or words),
  notes, a reefer's set-point and return temperature, and an ETA. An ETA is
  also written to the stop it is for (the trip's next stop unless one is
  named). Check calls are a log: they are never changed or deleted, and a
  mistake is put right by a later one. Each writes a `check_call.created`
  event.
- **The geofence**: a circle around each facility's coordinates. When a truck
  on a dispatched trip stays inside its current stop's circle for the dwell
  time, the stop gets an arrival at the moment the truck entered; when it then
  stays outside for the dwell time, it gets a departure at the moment it left.
  The stop shows `arrivalSource` and `departureSource` (`manual` or
  `geofence`). Only the truck's device, a telematics integration, and the
  trip's own driver and co-driver count: points from a driver's app for a
  truck they once sat in, when they are not on the trip now, are stored but
  never move its stops.
- **Running late**: a stop not yet reached whose ETA is past the end of its
  appointment window (or its set time) shows `runningLateMinutes`. It is
  worked out on every read. Once it passes `RUNNING_LATE_NOTIFY_MINUTES`,
  the office gets a `stop.running_late` notification, once until the stop is
  back under, reached or rebooked; a delayed or issue check call notifies
  the office too ([notifications-and-webhooks.md](notifications-and-webhooks.md)).
- **Provisional time zones**: a new facility without coordinates or a zone
  typed by hand takes its state's zone at once (`timezoneSource: state`), so
  it can go on a load before geocoding answers. Geocoding then replaces it
  with the zone at the coordinates; if geocoding finds nothing, the state's
  zone stays. Only US states, DC and territories that lie in a single zone
  qualify. Split states (Alaska, Arizona, Florida, Idaho, Indiana, Kansas,
  Kentucky, Michigan, Nebraska, Nevada, North Dakota, Oregon, South Dakota,
  Tennessee, Texas) and other countries wait for geocoding or a zone set by
  hand, because a load stop keeps the zone it was written with.

## Who may do what

| | Owner | Fleet manager | Dispatcher | Driver | Truck device | Telematics service account |
|---|---|---|---|---|---|---|
| Send own positions (`positions:write:self`) | with a driver profile | with a driver profile | no | yes | yes | no |
| Send positions for any truck or driver (`positions:write`) | no | no | no | no | no | when given the scope |
| Read positions and the fleet map (`positions:read`) | yes | yes | yes | no | no | when given the scope |
| Record a check call (`check-calls:write`, `:self`) | any trip | any trip | any trip | own trips | own truck's trips | when given the scope |
| Read check calls (`check-calls:read`, `:self`) | all | all | all | own trips | own truck's trips | when given the scope |
| Turn the geofence back on for a stop (`stops:write`) | yes | yes | yes | no | no | when given the scope |

`positions:write` can only be given to a service account (it is in no role).
Create one with the admin CLI or `/v1/idp/clients` (see the README's
"Service accounts"), with `positions:write` and, if it should read too,
`positions:read`.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `GEOFENCE` | `on` | `on` records arrivals and departures from positions; `arrival` records arrivals only (drivers depart by hand, for example after paperwork); `off` records neither. |
| `GEOFENCE_RADIUS_METERS` | `400` | The radius, 50 to 5000 metres, for a facility that sets none. Set one per facility with `geofenceRadiusMeters` (50 to 5000; `null` goes back to this default). |
| `GEOFENCE_DWELL_SECONDS` | `120` | How long a truck must stay inside before it has arrived, and outside before it has left, 0 to 3600. |
| `POSITION_RETENTION_DAYS` | `180` | Positions older than this are deleted, in batches, daily. `0` keeps them for ever. |
| `POSITION_MIN_INTERVAL_SECONDS` | `5` | 1 to 3600. Each sender keeps at most one point per this many seconds for each truck or driver; a closer point (in the batch, or next to one already held) is ignored and counted in `duplicates`. |
| `POSITION_HOURLY_LIMIT` | `20000` | 1000 to 1000000. The most points one sender (a device, a driver, a service account) stores in any hour, counted by when they arrived. A batch that would pass it is refused whole, 429 `too-many-requests` with `Retry-After`, and nothing in it is stored. |

A truck leaving counts only once it is beyond 1.2 times the radius, so GPS
jitter at the edge does not flap a stop. Big yards and distribution centres
often need 800 metres or more; a downtown dock less than the default.

The geofence and the pruning run as background jobs (`trip.geofence`,
`positions.prune`), so they need `JOBS=on` on at least one instance. Nothing
leaves the server: distances are worked out locally, and time zones come from
bundled data.

## How the geofence decides

- Only the trip's **current stop** is judged: the first stop neither departed
  nor skipped, on a dispatched or moving trip, at a facility with coordinates.
  Points from before the previous stop's departure (or the dispatch) do not
  count.
- **A person always wins.** The geofence fills only empty times. A time
  entered by a driver, device or the office is never overwritten.
- **Clearing a time pauses it.** If someone clears an arrival or departure on
  a stop, the geofence leaves that stop alone (`geofencePaused: true`).
  `PATCH /v1/trips/{id}/stops/{stopId}` with `geofencePaused: false` (needs
  `stops:write`) lets it fill empty times again.
- A trip with no truck is judged on its driver's own positions.
- A backlog sent late can complete several stops in one go, in order.
- Departing the last stop by geofence delivers the trip, which may dispatch
  the next trip in its chain, credited to whoever dispatched the one delivered.
- The trip's update event for a geofence time has the system as its actor and
  `source: "geofence"` in its payload.

## Limits per sender

Without a cap, any driver, truck device or telematics account could send
batch after batch of new timestamps, and since pruning removes only points
older than the retention, the table would grow until the disk filled.

- **Spacing.** `POSITION_MIN_INTERVAL_SECONDS` bounds what one sender holds
  inside the retention: one point per interval for each truck or driver (a
  telematics account per subject it names). Set it at or below the fleet's
  fastest reporting interval; points closer than that are thinned, not
  refused, so a batch with them still succeeds.
- **Rate.** `POSITION_HOURLY_LIMIT` bounds how fast a sender adds points. At
  the defaults a device reporting every 5 seconds sends 720 an hour, and an
  offline backlog of a day goes up within the hour. A telematics account
  that reports a whole fleet sends for every truck at once: raise the limit
  to cover the fleet (trucks times points per truck per hour), with headroom
  for backlogs.
- A refused batch logs `positions: sender <principal id> refused, ...` as a
  warning; alert on it. The sender gets 429 with `Retry-After` and can retry
  or split the batch. To see who sends most:
  `select reported_by, count(*) from position where received_at > now() - interval '1 hour' group by 1 order by 2 desc;`
  To take a device or account out, revoke the device or disable the principal.
- Both are judged in the batch's transaction under a per-sender advisory
  lock, so concurrent batches from one sender, on any instance, are counted
  together. Migration `0045` adds the index `position_received_idx` the hourly
  count uses; on a large `position` table it takes a while to build at
  upgrade.

## Several instances

Any instance can take positions and check calls. A position write only checks
whether its points could change a trip's current stop, and queues a
`trip.geofence` job for that trip (one waits per trip at most); whichever
runner claims it judges the stop under the trip's usual locks, so instances
never record a stop twice. Boot queues `positions.prune` once per install by
its key, so several instances share one daily prune.

Geofence jobs run in the runner's `default` lane, one at a time, apart from
facility geocoding (its own lane), so a bulk facility import no longer holds
up stop times.

## Upgrading to migration 0041

Migration 0041 adds the `position` and `check_call` tables, a
`geofence_radius_meters` column on `facility`, a third `timezone_source`
value (`state`), and `arrival_source`, `departure_source` and
`geofence_paused` on `trip_stop`. Every actual time already recorded is
marked `manual`. Existing facilities keep their zone; one with none gets a
provisional zone the next time it is changed. The check call and position
scopes were already in every role bundle; nothing needs re-enrolling.

With `GEOFENCE=on` (the default), stop times start filling as soon as
devices or an integration send positions. Set `GEOFENCE=arrival` or `off`
first if drivers should keep recording departures themselves.

## Day to day

- **A stop didn't arrive by itself.** Check that the facility has coordinates
  (`geocode.status` geocoded or manual), that the truck's positions reach the
  server (`GET /v1/positions?truckId=…`), that the stop is the trip's current
  one, that `geofencePaused` is false, and that the radius fits the site.
- **A stop arrived when the truck only drove past.** Raise
  `GEOFENCE_DWELL_SECONDS`, or shrink the facility's radius. Clear the time;
  that pauses the geofence on the stop.
- **Check where trucks are:** `GET /v1/positions/latest` gives each active
  truck's newest point.

## Inspecting

In `psql`:

```sql
-- How many positions, and the oldest kept.
select count(*), min(recorded_at) from position;

-- A truck's last points.
select recorded_at, lat, lng, speed_mph, source from position
where truck_id = '<truck id>' order by recorded_at desc limit 20;

-- Stops the geofence recorded today.
select trip_id, position, actual_arrival, actual_departure from trip_stop
where arrival_source = 'geofence' and actual_arrival > now() - interval '1 day';

-- Geofence and prune jobs waiting or given up on.
select kind, status, count(*) from job
where kind in ('trip.geofence', 'positions.prune') group by kind, status;
```

Disk: one truck reporting every minute while it moves adds about 200,000
rows a year (roughly 30 MB with indexes). A device that sends every few
seconds adds many more; ask the integration to send no more than one point
every 30 to 60 seconds while moving.
