# A trip's trailers when the truck's change: decisions

A record of what was chosen on 2026-12-23 and why. Two things went wrong with
`PUT /v1/me/equipment/trailers`, found while building the driver app. A driver
who dropped a wrong trailer before hooking the planned one erased the planned
one from the trip. And a later trip kept calling for the trailer the truck
pulled on the day the trip was made. The admin guide is
[operations/trips.md](../operations/trips.md#a-trips-trailers), the rule is
TR21 in `docs/STATE_MACHINES.md`.

- **TT1. A trip knows whether its trailers were picked** or are only what its
  truck pulls: `trailersFollowTruck`, on every trip and settable. The two need
  opposite treatment. A picked trailer is a plan to keep; the truck's trailer
  is a guess to keep up to date.
- **TT2. Following ones change with the truck until dispatch,** whoever changes
  the truck's trailers. A trip made for a truck pulling nothing follows too, and
  gets the trailer once one is hooked.
- **TT3. A list that is just what the new truck pulls counts as following.**
  The app fills the truck's trailers in when the office picks a truck, so it
  can't be told apart from a choice. Someone who does mean that very trailer
  for a later trip sends `trailersFollowTruck: false`.
- **TT4. Under way, the trip takes what the truck really pulls, plus the picked
  trailers not hooked yet.** Dropping a wrong trailer, or hooking the first of
  two, leaves the rest of the plan standing.
- **TT5. A trailer hooked that was not planned takes the place of one still
  waited for.** Keeping both was considered (planned, minus dropped, plus
  hooked). The trip would then claim a trailer nobody pulls: another truck
  could not take it on a trip (`on-another-trip`), and the driver has no way to
  take it off. The cost is that after hooking a wrong trailer by mistake the
  plan is only in the trip's history, not on the trip. The same when two wrong
  trailers leave no room for a second planned one: a trip has three at most.
- **TT6. The office's own change of a truck's trailers does not touch the trip
  under way,** as before: it may be putting the records right.
- **TT7. A truck changed before dispatch takes its trailers along** if they only
  followed it. Under way they stay: the new truck takes over the old one's.
- **TT8. Trips already made** and not dispatched follow their truck after the
  upgrade when they have just what it pulls now, by the same reasoning as TT3.
  So do trips imported from v2.
- **TT9. A scale ticket reads the truck, not the plan.** With a planned trailer
  on the trip before it is hooked, a ticket that names no trailers takes what
  was hooked when it was weighed, once the truck's trailers have changed since
  dispatch. Before that the trip's list stands, for offices that name trailers
  on trips and don't keep the hitches.
- **TT10. A cancelled trip that is reinstated** takes the truck's trailers first,
  so that one it only assumed can't hold it up.

No client has to change. The phone app and the Cab tablet send the truck's
whole list as before.

## Compared with other products

[Samsara](https://www.samsara.com/blog/how-real-time-visibility-stops-trailer-mispulls-in-their-tracks)
alerts the office when a truck leaves with a trailer other than the assigned
one (read 2026-12-23). The page does not say that the trip or later trips are
put right.

Where this is better: a swap in the yard corrects this trip and every later one
that only assumed the old trailer, and leaves alone those the office planned.
There is no alert to act on and nothing to retype.

## Later

- An alert to the office when a driver hooks a trailer in place of a picked one.
- The same for drivers: a trip that copied the seated driver keeps them when
  the seat changes.
