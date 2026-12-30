# Facilities: hours, appointments, drawn geofences and what drivers see

For whoever sets up and administers an olliefms server. The rules are in
`docs/STATE_MACHINES.md` (sections 19, 27, 30 and 46); the API is in
`src/llms.txt` and `openapi.json`. Geocoding has its own guide:
[jobs-and-geocoding.md](jobs-and-geocoding.md). The decisions are FD1 to FD11
in the facility details decisions record.

## Upgrading

Migration 0072 (`0072_facility_details`) adds three empty columns to
`facility` (`hours`, `appointment_required` and `geofence_polygon`) and a flag to
`trip_stop` that keeps late notices from repeating. It is quick
and changes nothing until they are filled in. There is no new setting, scope or
job, and truck devices need no new enrolment.

## Hours

Set with `POST` or `PATCH /v1/facilities` (`facilities:write`: owner, fleet
manager, dispatcher):

```json
{
  "hours": {
    "weekly": [
      { "days": ["mon", "tue", "wed", "thu", "fri"], "opens": "06:00", "closes": "14:00", "for": "delivery" },
      { "days": ["mon", "tue", "wed", "thu", "fri"], "opens": "07:00", "closes": "17:00", "for": "pickup" }
    ],
    "exceptions": [
      { "date": "2026-12-25", "windows": [], "note": "Christmas" },
      { "date": "2026-12-24", "windows": [{ "opens": "06:00", "closes": "11:00" }] }
    ]
  },
  "appointmentRequired": true
}
```

- Times are local to the facility (its `timezone`; without one, the stop's).
- `for` keeps shipping and receiving hours apart. A window without it counts
  for both. If every window is for pickups, nothing is known of deliveries,
  and they are treated as at a facility with no hours.
- `closes` at or before `opens` is the next day's: `22:00` to `06:00` is a
  night shift, listed on the day it starts. All day is `00:00` to `24:00`.
- An exception replaces the windows that open on its date. A night window that
  opened the evening before still runs to its end; give that date an exception
  too if it does not.
- `closes` is when the last truck is taken, not when the last one leaves. A set
  appointment at that very time is inside the hours.
- A `PATCH` replaces `hours` whole. `null` means not known, which is how every
  facility starts, and is never read as open or closed.

`appointmentRequired` is `true` (by appointment only), `false` (trucks are
taken in the order they come too) or `null` (not known).

Drivers see the hours, exception notes included, and the rule on each stop of
their trips, so keep notes fit for them to read.

## For drivers

Whoever drives a trip, and the tablet in its truck, sees on each stop the
facility's street address and coordinates and the stop's pickup or delivery
number, with nothing to set up. Two more things are shown once you fill them
in, with `POST` or `PATCH /v1/facilities` (`facilities:write`):

```json
{
  "driverInstructions": "Check in at Gate C, then docks 10 to 20. No overnight parking.",
  "contacts": [
    { "name": "Shipping desk", "role": "Dock", "phone": "901-555-0100", "forDrivers": true },
    { "name": "Pat Lee", "role": "Accounts", "email": "pat@example.com" }
  ]
}
```

- `driverInstructions` (up to 2,000 characters) is for drivers. `notes` stays
  for the office: drivers never see it. Gate and dock directions kept in
  `notes` until now have to be copied over.
- A contact with `forDrivers: true` shows its name, role and phone on the stop,
  never its email or notes. It needs a phone (400 without). Contacts not marked
  are for the office. After upgrading none are marked.
- A `PATCH` replaces `contacts` whole, so send the mark again with the rest.
- They show on every trip's stop here, past trips included, and to anyone who
  may read the stop. Keep alarm codes and the like out of them.
- Moving a facility to a new address keeps its instructions: check them.
- A driver or tablet sees this on their own trips only, and still can't open
  the facility or look up others. Nothing needs enrolling again.

A pickup or delivery number is no longer shown to a driver once the stop is
skipped or the trip cancelled, because another truck may be carrying the load.

Migration 0085 adds the empty column `driver_instructions` to `facility`. It is
immediate and changes no row.

What drivers tell each other about a place, such as the right gate or whether
they may park overnight, has its own guide: [stop-tips.md](stop-tips.md).

## What they do

Nothing here refuses a load, a trip or a dispatch: people arrange exceptions by
phone.

- **While booking.** Each stop of a load or trip shows `facilityIssues` until
  it is reached: `closed` when its whole booking lies outside the hours (a
  Sunday, or 02:00 typed for 14:00), `appointment_required` when the facility
  needs an appointment and none is booked. A cancelled load shows none. A stop
  its trip skipped still shows them on the load, where it needs covering again,
  and not on the trip.
- **At dispatch.** The same, as `warnings` in the answer.
- **On the road.** A stop whose ETA finds the facility closed shows
  `etaOpensAt`, when it next opens. The `stop.running_late` notification is
  then sent however few minutes past its [grace](loads-and-customers.md#customers-with-loose-appointments) the truck will be served, not only past
  `RUNNING_LATE_NOTIFY_MINUTES`: ten minutes after the gate shuts is a night.
  It carries `opensAt` and `appointmentRequired`. A stop already reported late
  is reported once more when its ETA first slips past closing.
- **In hours of service plans.** A truck that finds a facility closed waits for
  it to open, off duty, and what follows moves with it. Warnings say so
  ([hours-of-service.md](hours-of-service.md#facility-hours)). A stop's usual
  time no longer counts hours spent waiting for a facility to open.

What a booking counts for against the hours is the same everywhere:

| The truck arrives | It is served |
| --- | --- |
| by a set time | at that time, whatever the hours say |
| within a window | when next open; as booked if it is open at no time left in the window |
| late, or with nothing booked | when next open |

## Drawn geofences

`geofencePolygon` is a list of 3 to 100 `{lat, lng}` points around the site, in
order. While it is set it takes the circle's place for automatic arrival and
departure. Use it where a circle takes in a road, a truck stop or the plant
next door, or misses the far end of a long yard.

- A truck is there once inside it, and gone once more than 50 m outside it, for
  `GEOFENCE_DWELL_SECONDS` each.
- It works without coordinates, so a site no geocoder finds can still record
  its stops. Plans then measure miles from its centre.
- Sides must not cross, no point may be more than 10 km from the first, and it
  must cover at least 1,000 square metres. A repeated last point is dropped.
- It must lie within 5 km of the coordinates when either is set by hand. If a
  geocoder put the facility in the wrong place, give `lat` and `lng` in the
  same `PATCH`.
- A new address clears it, as it clears the coordinates, unless a polygon comes
  in the same `PATCH`. A change to address line 2 alone does not. The
  `facility.updated` event keeps the old polygon under `before`.

## Inspecting

```sql
-- Facilities drivers go to that tell them nothing yet, busiest first.
select f.id, f.name, f.city, f.state, count(*) from facility f
join load_stop s on s.facility_id = f.id
where f.driver_instructions is null and s.created_at > now() - interval '90 days'
group by f.id order by count(*) desc limit 50;

-- Facilities loads go to that have no hours yet, busiest first.
select f.id, f.name, f.city, f.state, count(*) from facility f
join load_stop s on s.facility_id = f.id
where f.hours is null and s.created_at > now() - interval '90 days'
group by f.id order by count(*) desc limit 50;

-- Drawn geofences.
select id, name, jsonb_array_length(geofence_polygon) from facility
where geofence_polygon is not null;
```

- **A stop says `closed` and the booking is right.** The facility agreed to an
  exception: leave it, or add the date to `exceptions`.
- **A plan waits at a facility that would have taken the truck.** Its hours are
  too narrow, or missing a window; check `for` and the time zone.
- **A stop didn't arrive by itself** at a drawn site: check that the polygon
  takes in where trucks really park, gate queue included.
