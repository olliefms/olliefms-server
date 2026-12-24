# Breaks and rests from parked time: decisions

A record of what was chosen on 2026-12-24 and why. The owner asked for hours of
service estimates that notice a truck standing for 30 minutes or 10 hours and
update by themselves. The rules are H12 to H14 in section 46 of
`docs/STATE_MACHINES.md`; the admin guide is
[operations/hours-of-service.md](../operations/hours-of-service.md#hours-that-carry-on-by-themselves).

What the regulation says (49 CFR 395.3 and 395.2, read 2026-12-24): the
30-minute break is 30 consecutive minutes not driving, on duty or off. The
10 hours must be off duty or in the sleeper berth. Waiting at a shipper is on
duty unless the carrier relieved the driver.

- **PB1. Hours somebody entered always win.** An estimate only carries on from
  the last entry, from its `asOf`. Entering hours again, by the driver, the
  tablet, the office or an integration, starts afresh from that. Without an
  entry in the last 7 days there is nothing to carry on from, and no estimate.
- **PB2. Nothing is stored.** It is worked out from the positions each time, like
  everything else about hours. A position that arrives late corrects the answer,
  no job has to run, and no made-up row stands in the driver's log of entries.
- **PB3. 30 minutes parked is a break, anywhere**, a dock included. The truck
  shows the only thing the rule asks: nobody was driving it.
- **PB4. 10 hours parked is counted as a rest, and said to be an estimate.** A
  parked truck does not prove its driver was off duty. A plan that rests on one
  warns `rest_estimated` and is `unknown` at best, never `on_time`, until
  somebody confirms. An item in the needs-attention list says when its hours were
  carried on (`hoursEstimated`). 34 hours restarts the cycle the same way.
- **PB5. Never at a pickup or delivery of the driver's own trip.** That may be a
  night asleep at the receiver or ten hours of detention. The hours are then not
  used (`may_have_rested`) and the driver is asked. Standing within half a mile
  of the stop is enough, whatever arrival was recorded; its recorded times count
  only within 3 miles of it, or where the facility has no coordinates. A stop
  skipped in the end counts too: it may have been waited at.
- **PB6. Shorter time parked counts as on duty**, so it uses the 14 hours and the
  cycle. A split sleeper berth is never guessed, only entered.
- **PB7. Driving is what the truck was seen to drive.** Before, a driver last
  entered on duty counted as driving ever since. Halts under 30 minutes still
  count as driving: traffic and lights look the same.
- **PB8. What was not seen counts as driving, the worst case.** Two positions in
  the same place at most 35 minutes apart say the truck stood there (a tablet off
  its charger sends one every 30), and so does an odometer that did not turn. One
  that did turn says it drove, though the truck is back where it was.
  10 hours or more not seen well enough leave the hours unused, not wrong.
- **PB9. A small move starts the 10 hours again**, a yard move included: staying
  within a quarter of a mile, never faster than 5 mph, is parked. A rest somebody
  entered is firmer: it ends only when the truck goes more than a mile, however
  short or halting the way, and then from when it left. A lone position that jumps
  away and back, with a rough fix or faster than 110 mph, is the GPS. When the
  truck went out of sight after the entry and is next seen elsewhere, the rest is
  not taken on trust: those hours count as not seen (PB8).
- **PB10. Only a driver alone in the truck.** With two aboard, nobody can tell
  from outside who drove or slept, so a team stays as entered. So does a driver
  whose seat and trip name different trucks, or whose truck is on somebody else's
  trip. A driver put in another truck is followed into it.
- **PB11. The truck's own device or telematics is believed before the driver's
  phone.** The phone counts only when the truck itself sent nothing.
- **PB12. One tap confirms or corrects.** The answer carries both versions of one
  time parked, off duty and on duty, ready to send back as an ordinary entry: the
  latest of 10 hours or more, else the latest of 30 minutes or more, so a lunch
  does not hide the night. "Off duty" for a time that is over is entered as back
  on duty since, the rest already in its clocks; for one still going on, as at
  rest. Apps ask only of 10 hours or more: a driver who unloaded for two hours and
  then went off duty would confirm two hours too many. An answer never turns another guess into something
  said: "on duty" counts every estimated rest as worked, and "off duty" says so of
  those before it too. A split somebody
  entered is kept with the answer, except by "off duty" for a time of 2 hours or
  more that is over: that would be a rest of its own, so enter the hours instead.
- **PB13. `HOS_FROM_POSITIONS`, on by default**, for each company to turn off.
  No new scope: whoever may see a driver's hours sees when the truck stood, and
  never where.
- **PB14. Open core.** It uses the positions the core already has. Live clocks
  from an ELD stay a premium module, and win over an estimate as any entry does.
- **PB15. A rest saved again after driving is not unbroken.** An app that fills in
  the last entry sends its old start back with the one number a driver put right,
  though they have driven since. Where the start is that of an earlier entry, the
  clocks are not what that rest would have left, and the truck's positions, a
  trip stop or an entry on duty show driving in between, the rest counts from the
  new entry's `asOf` only, and `restBroken` says so. A driver who enters the
  clocks of an unbroken rest, or a start of their own, is believed (PB1). The
  entry is kept as sent, and the question is asked when it is read, so positions
  sent late still count. `HOS_FROM_POSITIONS` stays on by default: with it off an
  app could repeat an old start just as well, and then only a trip stop or an
  entry shows it.

**Better than what is sold today.** Samsara and Motive have the clocks from
their own ELD; a dispatch system beside another maker's ELD needs a connection
to it or has none, and shows hours as old as the last call. Here one entry stays
good for the week from the truck's location alone, says which part is an
estimate, and is put right with one tap.

**For apps.** Clocks saved are somebody's word, and the server cannot tell that a
form was filled in from an estimate. So don't fill one in while `estimate.rests`
is not empty: ask about the rest first.

**Not done.** Personal conveyance looks like driving. A traffic jam of over 30
minutes without moving a quarter mile looks like a break. The question is not
asked by a push: the apps show it. Known limits: a rest somebody
entered at a stop is believed there too, so a driver who starts to load must
enter that; one position from the truck
itself since the entry leaves the phone unused for all of that time; a driver
seated in no truck is not seen between trips; only dispatched trips give stops;
a facility without coordinates is recognised only by a recorded arrival.

**Speed.** A week of positions for a page of drivers is packed and read in one
query for every ten, and what was made of positions over an hour old is kept in
memory for two hours, unless one from before then arrives late or the first is
pruned. 25 trucks with a week at one position every 30 seconds took about 2
seconds the first time and 0.04 after (2026-12-24, 4 cores).
