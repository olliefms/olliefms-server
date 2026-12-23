# A truck's tablet gone quiet: decisions

What was chosen on 2026-12-23, and why. The owner asked for the office to be
told when the tablet in a truck goes quiet for longer than it should: no lock
stops every driver from closing or removing an app, so the office has to
notice. The admin guide is
[../operations/truck-tablets.md](../operations/truck-tablets.md#a-tablet-that-goes-quiet).

- **ST1. Any call to the server is word from the tablet, not its location.**
  OllieFMS Cab calls about every five minutes whatever the company chose for
  location, `paused` included. So `less often` and `paused` never look like
  silence, and the alert needs no setting of its own for them.
- **ST2. How long is too long depends on what the tablet last said.** On power
  in a truck at work: `ATTENTION_SILENT_MINUTES` (four hours), never under one
  hour. Off power, or not known: twelve hours, because Android lets a tablet
  that lies still on its battery answer hours apart, and a ten-hour rest fits
  inside.
- **ST3. A truck is at work from its trip**: once dispatched, from
  `ATTENTION_SILENT_MINUTES` before the first appointment or from the first
  stop time recorded, whichever is sooner. The time counts from the later of the
  last word and that moment, which stays the same as the trip goes on, and a driver alone who was
  entered as resting gets the ten hours first, as for a silent trip. Days
  parked before a trip don't count against it.
- **ST4. A parked truck is left alone.** With no trip, a tablet off its power
  was put away or ran flat, and that is nobody's problem until the truck has
  work. One that last had power is listed as `soon` after three days, past a
  weekend switched off.
- **ST5. One silence, one item, one notification.** Where the trip itself is
  silent (nothing from the driver's phone either), `trip_silent` stands for
  both and now carries how the tablet was. Someone who may not see that item
  still gets the tablet's. A silence is told once, whatever trips it lasts
  through.
- **ST6. It is worth a push, at normal urgency, and only at work.** A list is
  seen when someone looks; a tablet closed by its driver is a reason to call
  now. `trip_silent` has no push of its own, so this one also says when nothing
  else was heard from the trip. It rides the hourly scan, at any hour.
- **ST7. The server's own absence is not the tablets'.** When the last hourly scan
  is long past, or nobody at all has called since it, the server was away and
  every tablet with it: nobody is told anything for the next half hour, while
  they come back. A fleet where nobody else is online may hear a little later for it. Silences that
  began to count over a day ago are not told either, so an upgrade sends
  nothing about old ones; the list shows them.
- **ST8. The last known state is said, the cause is not guessed.** When it was
  heard, whether it had power, its battery, and how much it still held. A
  closed app, no signal and a dead tablet look the same from here.
- **ST9. No new setting, scope or migration.** The list follows
  `devices:read`; pairing again and revoking need what they always did. A
  dispatcher, who can do neither, gets it for a truck at work, to call the
  driver.

**Not done.** Tablets that talk but hold many unsent things, or run off power
for long in a truck that keeps them mounted: only the last report is kept, so
the server can't tell a bad hour from a bad week. `GET /v1/devices` shows both.

**Better than what is sold today.** Motive tells an admin the moment a gateway
is unplugged; Geotab's users are pointed to a report of devices that stopped
communicating, and Samsara has a health report with the last connection. Those
judge the device alone, so a parked truck and a tablet switched off mid-trip
look alike. Here the server also knows whether the truck has work, whether the
driver is resting, whether the driver's phone is still talking and how the
tablet was when last heard, so it can stay quiet about the first and call the
second.
([Motive](https://helpcenter.gomotive.com/hc/en-us/articles/6189463120925-Real-Time-Vehicle-Gateway-Disconnects-feature),
[Geotab](https://support.geotab.com/community/mygeotab/2711/is-it-possible-to-create-a-notification-when-a-go-device-loses-communication),
[Samsara](https://www.samsara.com/blog/minimize-downtime-with-samsara-device-health-reports/))
