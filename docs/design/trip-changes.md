# Drivers confirming trip changes: decisions

A record of what was chosen on 2026-12-23 and why. The owner approved a driver
app that shows a changed trip old beside new, with a "Got it" that dispatch can
see. The rules are section 55 of `docs/STATE_MACHINES.md`; the office's guide is
[operations/trips.md](../operations/trips.md#changes-a-driver-has-to-confirm).

- **TC1. A driver confirms a numbered version of what the crew was told.** Not
  the notification, which may never arrive, and not the trip record, which
  changes for reasons no driver cares about. Dispatch makes version 1, and each
  write that changes what the crew is told makes the next.
- **TC2. The crew is told what bears on the drive, and nothing else.** The stops
  and their order, places, addresses, appointments, service types, pickup and
  delivery numbers, hazmat and instructions; the truck, trailers and drivers; the
  trip's notes for the driver. Never money, `internalNotes`, or the notes of a
  load, load stop or facility. A version stores only this, so no answer built
  from it can leak the rest.
- **TC3. What waits is worked out when read**, from the version the driver last
  knew and the newest one. Three edits are one thing to confirm, with the old
  values the driver actually had. A change taken back asks nothing. A stop
  already left is no news.
- **TC4. Confirming covers what was on the screen.** The tap sends the version
  shown. If dispatch changed the trip meanwhile, only the newer difference still
  waits, and the answer returns it. A confirmation sent late, after hours without
  signal, or twice does no harm.
- **TC5. Each driver of a team confirms separately.** One may be asleep. On the
  truck's tablet with two drivers, the tap must say whose it is.
- **TC6. Ends are confirmed too**: a trip taken back, cancelled, a TONU, or given
  to somebody else. The driver taken off can still say so, though they can no
  longer open the trip. These stop asking after 7 days.
- **TC7. Nobody confirms their own change.** A driver hooking a trailer, or an
  owner-operator editing their trip, knows. If something else was still
  outstanding, that keeps waiting.
- **TC8. A dispatch is not something waited for.** It would mean asking a driver
  to accept work, which is a different agreement between a company and its
  drivers. The app may confirm version 1, and the office then sees it.
- **TC9. The office sees it in two places.** Every trip answers `confirmations`:
  each driver, what waits and since when, and what they last confirmed. After ten
  minutes the needs-attention list has `trip_unconfirmed`, urgent when the trip
  is no longer theirs or the next stop is due within four hours. It leaves out drivers
  who have not used their own sign-in in 30 days, or a company whose drivers have
  no app would drown in it.
- **TC10. The office can record a phone call.** `trips.confirmFor` marks a driver
  as told, and says the office did it (`via: office`), not the driver.
- **TC11. Changes made elsewhere count.** Appointments and pickup numbers live on
  the load, addresses and instructions on the facility. Before this, moving an
  appointment on the load of a dispatched trip told the driver nothing. A
  background job compares the trips concerned, usually within seconds.
- **TC12. The push says what changed**: "Tolliver Foods: now Wed, Jan 7, 8:00 AM".
  Notes, instructions and reference numbers are named without their text, because
  a push shows on a locked phone and a pickup number releases freight. The app
  shows them after sign-in.
- **TC13. No new scope and no setting.** Reading asks what reading the trip asks,
  confirming what recording an arrival asks, so nobody signs in again and no
  tablet is paired again.

## Limits

- A trip under way at the upgrade, or brought in from v2, has no version yet. The first change to the
  trip itself is compared with the trip before it. If the first change is to its load
  or facility, the server can't know what it was before: that one change is not
  told, and the trip starts at version 1.
- "Confirmed" means a tap, not that the driver read or understood it.

## What others do

Read on 2026-12-22 and 23, from public help pages; what a page does not mention
may still exist.

| Product | What its pages describe |
| --- | --- |
| [Motive](https://helpcenter.gomotive.com/hc/en-us/articles/6175860826397-Accepting-and-Completing-Dispatches) | The driver reviews and accepts a dispatch, and its status shows it. Nothing on later changes. |
| [Samsara](https://kb.samsara.com/hc/en-us/articles/360041258291-Routing-in-the-Driver-App) | Routes appear in the driver app. Nothing on confirming a change. |
| [TruckingOffice](https://help.truckingoffice.com/hc/en-us/articles/35741657251604-TMS-ELD-New-Feature-Driver-Notification) | The dispatcher presses a button to notify the driver of an update. No list of what changed and no receipt. |
| [LoadStop](https://intercom.help/loadstop/en/articles/9265168-release-notes-71-0) | The driver accepts a load. Nothing on changes. |
| [McLeod](https://ttnews.com/articles/mcleod-launches-new-mobile-app-connecting-drivers-fleets-tms) | Drivers see and answer dispatch messages. Nothing on confirming a change. |

**Where we do better:** the server notices the change by itself, wherever it was
made, shows each driver the old value beside the new one they have not seen, and
shows the office who still does not know, by driver and by version.
