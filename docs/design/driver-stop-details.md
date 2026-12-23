# What a driver is told of a stop, and where a trip starts: decisions

A record of what was chosen on 2026-12-23 and why. The rules are in
`docs/STATE_MACHINES.md` (F9, TR18, TR19, CM-8), the guides are
[operations/facilities.md](../operations/facilities.md#for-drivers) and
[operations/trips.md](../operations/trips.md).

A driver, or the tablet in the truck, was given each stop of their own trip as
a facility's name, city and state. That is not enough to drive there or be let
in: no street, no coordinates, no pickup number, nobody to call. And a trip
that follows another did not say where the truck comes from.

- **DS1. It comes with the stop, under the scopes held today.** `stops:read`
  and `stops:read:self` already mean a stop "with facility details", and the
  reach is right: a caller's own trips and nothing else. Giving drivers
  `facilities:read` would have opened every facility, and a new scope would
  have made every tablet enroll again. Neither is needed.
- **DS2. The street address and coordinates.** Coordinates are the facility's,
  else the centre of its drawn geofence, as routing takes it, so a pin and a
  route agree. Null while not known.
- **DS3. The reference, beside the stop.** `reference` is the pickup or
  delivery number. The load stop's own record (`loadStop`) stays with
  `loads:read`, because it holds notes nobody promised were fit for a driver.
- **DS4. The reference goes when the freight does.** A pickup number is what a
  gate asks for to release a load, and stolen numbers are how freight is
  stolen. On a stop skipped or a trip cancelled, the load may be on another
  truck, so without `loads:read` the number is no longer shown. It stays after
  delivery, for the paperwork. A write sent again with its Idempotency-Key still
  gets the answer it got the first time.
- **DS5. A new field for drivers, and the notes stay the office's.** Gate, dock
  and check-in go in the facility's `driverInstructions`. Showing the existing
  `notes` would have published whatever offices wrote there believing only the
  office read it.
- **DS6. A phone number only where someone chose it.** A contact marked
  `forDrivers` shows its name, role and phone, never its email or notes. No
  contact is marked by the upgrade, so nobody's number is shared by surprise.
  A mark on a contact with no phone is refused: it would show nothing.
- **DS7. Appointment or first come, live or drop.** `appointmentKind` and
  `serviceType` change what a driver does on arrival, so they are on the stop
  too. The hours and the appointment rule already were (FD1 to FD11).
- **DS8. Still not shown:** the load's weight (a deliberate earlier choice),
  money, the customer, office notes, other contacts, and the geofence itself.
- **DS9. Events are as they were.** A trip's events do not repeat a facility's
  address, instructions or numbers: they are not the trip's to change. An app
  reads the trip again when it shows it.

And where a trip starts:

- **DS10. `origin` is the last stop, not skipped, of the trip it follows**, the
  place routing and suggested miles start from, worked out when read. Null
  after a trip that was cancelled or has no stop, when nobody knows.
- **DS11. Shown to whoever drives on from there**, even when another driver
  brought the truck. They have to go and get it. Its number, and an id to
  open it by, are given only to a caller who may read that trip.
  `previousTripId` still holds the bare id, as before; it opens nothing.
  The facility's id is given to a caller who may read that trip's stops, or
  who may read facilities, or when one of the trip's own stops is that facility.
  So an app can tell whether the truck is already at the first stop by id,
  not by a name and city two facilities may share: a null id is none of them.
- **DS12. The route says the same.** The first leg of `GET
  /v1/trips/{id}/route` used to be hidden from a driver when the trip before
  was someone else's. With the place named, hiding the road to it only broke
  the map, so it is drawn (this replaces that part of CM-8). Miles still need
  `trips:read`.

## Compared with other products

From their public documentation on 2026-12-23:

- [Samsara](https://developers.samsara.com/docs/creating-routes-via-api): a
  route stop has an address, planned times and one free-text `notes` field for
  the driver. The documented example puts a phone number inside the notes.
- [Alvys](https://docs.alvys.com/reference/trips/get-trip-stop.md): a stop has
  its address, coordinates, appointment or first come, loading type, and
  references marked internal or public. No instructions, contacts or phone
  numbers are documented for it.
- [Motive](https://helpcenter.gomotive.com/hc/en-us/articles/30914499707549-Driver-Workflow):
  stops in order with instructions and forms for each; which facility details
  the driver sees is not documented.

Where this is better: instructions, numbers and people are separate fields, so
an app can offer a button to call or navigate; they are kept once on the
facility, so every later trip has them; and what is for the driver is chosen,
field by field, instead of a note that both the office and the driver read. The
pickup number is taken back when the freight goes to another truck, which none
of them documents.

## Later

A check that the caller at the gate is the driver sent (a one-time code) would
go further against stolen pickup numbers. It needs the shipper's side too.
