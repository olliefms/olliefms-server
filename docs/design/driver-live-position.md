# A driver's own live position: decisions

A record of what was chosen on 2026-12-23 and why. Jim asked that a driver be
able to see their own live map. The admin guide is
[operations/positions-and-check-calls.md](../operations/positions-and-check-calls.md#a-drivers-own-live-position),
the rules are CM-7 and CM-8 in `docs/STATE_MACHINES.md`.

- **LP1. A new scope, `positions:read:self`,** in the driver role. Reading a
  position was the office's alone, so a company with its own identity provider
  should decide this one, and can leave it out.
- **LP2. Only a trip under way.** The caller drives it, or co-drives it, and it
  is dispatched or in transit. Between trips there is nothing to look at, and
  after one the truck may be someone else's.
- **LP3. Only since the trip had this truck and these drivers.** A truck's last
  point may be from the driver before, parked at their home. `trip.crew_since`
  starts again when the trip is dispatched or reinstated, a delivery is undone,
  or its truck or a driver changes, and nothing older is shown. After such a
  change the truck reappears with its next point. A trigger keeps the column, so
  no way of changing a trip can forget it.
- **LP8. Never another driver's phone.** A driver still listed as seated in the
  truck sends points that name it. Only the truck's device, a telematics
  integration and the trip's own drivers count here, as for the geofence.
- **LP4. Now, never history.** The latest point and the place along the route.
  Where the truck has been stays with `positions:read`. One exception since TR23
  (truck-routes.md): on a trip with none named before it, the road to the first stop
  starts where the truck set off, never from before this truck and these drivers.
- **LP5. The miles to the next stop, not the legs' miles.** What is left to
  drive is what a driver asks. The routed miles of each leg stay hidden, because
  drivers are paid by the miles entered (CM12) and two figures invite a dispute. Just
  after leaving a stop the two are nearly the same; that is accepted.
- **LP6. A truck device needs no new scope.** It keeps the scopes it was
  enrolled with, and a new one would have meant enrolling every tablet again.
  It is what sends the truck's positions (`positions:write:self`), so showing
  them back on its own truck's trip tells it next to nothing new. This is on the trip's
  route only: a tablet knows its own coordinates.
- **LP7. No event or push.** An app reads the route again while its map is
  open. Positions stay out of the event journal (#19).

## Compared with other products

From their public documentation on 2026-12-23:
[Samsara's driver app](https://kb.samsara.com/hc/en-us/articles/360041258291-Routing-in-the-Driver-App)
lists the stops of a route and opens the phone's maps app to navigate. Its page
does not describe the truck's place along the planned route, or who may see it.

Where this is better: the driver sees the same map and the same distance to the
next stop as the dispatcher, so a call about "how far out are you" starts from
one number, and what a driver can see of the truck's whereabouts has a stated
limit in time.
