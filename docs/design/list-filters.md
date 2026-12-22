# Trip and load list filters: decisions

A record of what was chosen for `GET /v1/trips` and `GET /v1/loads`
(2026-12-22) and why. The rules themselves are in `docs/STATE_MACHINES.md`
(L14, TR16).

The main app has to open on today, page through a week, show recent trips
first and find one by whatever the caller on the phone reads out. The lists
answered oldest first with a few exact filters, so that meant paging through
all of history.

- **LF1. A window matches whole spans.** `from` and `to` keep a trip whose
  time from its first stop to its last meets the window, so a trip picked up
  Monday and delivered Thursday is on Tuesday's list.
- **LF2. A late stop counts on both days.** A stop not reached yet spans from
  the earlier to the later of its ETA and its appointment. Using the ETA alone
  would drop a late truck off the list of the day it was due.
- **LF3. Under way means now.** A trip dispatched and not yet delivered always
  takes in the present moment, so neither an overdue one nor a truck already
  driving to tomorrow's pickup falls off today's list. A trip with no times never matches a window.
- **LF4. Instants, `from` included and `to` not.** The caller decides whose
  midnight a day starts at (its user's, the terminal's), and days laid end to
  end share no edge.
- **LF5. Order is by creation**, `oldest` (the default, as before) or
  `newest`, on the record's time-ordered id: stable while times change, so a
  page never repeats or skips a record. A cursor from newest first says so and
  is refused in the other order (400 `invalid-cursor`); an oldest-first cursor
  is the same as before.
- **LF6. A filter never tells what the caller is not shown.** A trip window
  needs the stops shown (403 naming `stops:read`); without them `q` leaves the
  stops out. A load shows no ETA and no trip status, so a load's window uses
  the ETA only for a caller who reads every trip's stops, and "under way" is
  read from the arrivals and departures a load does show. With
  `loads:read:self` a load list still takes no filter.
- **LF7. `q` searches what a person has in hand.** Trips: trip number, truck
  and trailer unit, driver, load number, stop name, place. Loads: load number,
  customer reference and name, trip number, stop reference and label, place.
  Loads already had `q` over the number and reference; it now finds more, never
  less.
- **LF8. Nothing derived is stored.** A trip's span depends on its load's
  appointments, so a stored copy would need triggers and new lock order. The
  window is worked out from the stops, helped by indexes on their times
  (migration 0075). For a window that starts within 45 days, the trips that
  could reach it are found from the indexes first; an older one reads every
  stop once. The answer is the same either way (a test compares both with a
  plain calculation over random stops).

Measured on 200,000 trips and 200,000 loads (400,000 stops of each, row-level security
on, first page of 50): today or this week 30 to 40 ms, a week months or years
back under 1 s, text search 0.2 to 0.5 s. With every load left open, as for a
fleet that bills elsewhere, today's loads take 0.3 s. Row-level security keeps Postgres from using
the trigram indexes for `ilike`, so search reads the tables.

## Compared with other products

From their public API references on 2026-12-22:

- [Alvys](https://docs.alvys.com/reference/trips/search-trips) searches trips by
  several statuses, exact load or trip numbers, and separate pickup and
  delivery date ranges. No text search or sort order is documented.
- [Samsara](https://developers.samsara.com/reference/fetchroutes) lists routes
  for a start and end time; how a route meets that window is not documented.
- [Motive](https://developer.gomotive.com/reference/fetch-all-the-company-dispatch-records-v3)
  filters dispatches by several statuses, drivers, vehicles and when they were
  last changed, with no window over the trip's own times and no text search.

Where this is better: one window finds every trip that is on the road in it,
the ones between stops and the ones running late included, and one search box
finds a trip by its truck, driver, load or town without showing a caller
anything their access hides.
