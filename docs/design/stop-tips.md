# Tips drivers leave about a stop: decisions

A record of what was chosen on 2026-12-23 and why. Jim asked that drivers be
able to leave what helps the next driver at a stop: where the gate is, where the
bathrooms are, whether overnight parking is allowed. The admin guide is
[operations/stop-tips.md](../operations/stop-tips.md), the rules are section 53
of `docs/STATE_MACHINES.md`.

- **TP1. A tip belongs to the facility, not to the stop or the trip.** It is
  left through a stop of the driver's own trip and shows on every later trip
  that goes there. The office's own long text stays where it was, in the
  facility's `driverInstructions`.
- **TP2. Quick answers first, words when needed.** Eleven topics: hazard,
  entrance, check-in, waiting, backing, restroom, overnight parking, lumper,
  scale, safety gear and other. Most take a one-tap answer (overnight parking:
  yes, ask first, no). A tip can add text, a spot on the map, which is what
  "where is the gate" really asks for, and photos.
- **TP3. No new scope.** Whoever reads a trip's stops reads the tips there, and
  whoever may record arrival at an own stop may leave one. `facilities:write` is
  the office. A tablet keeps the scopes it was paired with, so a new scope would
  have meant pairing every tablet again.
- **TP4. Only from someone sent there, within 30 days of the visit.** The trip
  must have been dispatched and the stop not skipped. A confirmation then says
  how the place is now. A trip cancelled at the gate counts: that driver saw it.
- **TP5. Standing is worked out when read, never stored.** A tip is `current`,
  `disputed` or `outdated`, with the reasons and the date someone last vouched
  for it. One report disputes it. Two since it was last confirmed make it outdated,
  and so does its own author's while nobody else vouches for it: being first to
  answer is no veto. As many confirmations as there were reports, at
  most two and not the author's, settle it again.
- **TP6. Disagreement is shown, not resolved by a majority.** When two tips give
  different answers to a question with one right answer, both are marked, and the
  office is told. The office checking one settles it. Sending a truck to
  the wrong gate costs more than showing two answers for a day.
- **TP7. Votes never take a hazard away.** A low wire stays first in the list,
  at most disputed, until the office hides it. The person who left it
  may withdraw it for a day.
- **TP8. A hazard is told to crews already on the way.** Every other dispatched
  trip that has not reached the facility has its drivers notified, high urgency, once.
  The office is told too, and can check or hide it.
- **TP9. Drivers don't see who left a tip.** The office does. Naming the driver
  helps nobody at the gate and makes people careful about saying a customer's
  dock is bad. A photo is shown to them without its uploader, notes or file name. The note a driver adds when reporting a tip is for the office alone.
- **TP10. A driver's phone and their truck's tablet are one person.** A tip or
  vote from a tablet counts as the driver seated in it, when exactly one is. A
  driver can't confirm their own tip from the other screen and have it count twice.
- **TP11. Answering twice does the sensible thing.** An answer that is already
  there confirms it, so ten drivers saying "yes" are one tip confirmed nine
  times. A different answer from the same person takes back their old one, whether they left it or confirmed it.
- **TP12. The author has a day to fix it; the office always can.** Rewording
  starts the votes again. Nothing is deleted: a tip is hidden, with a reason, and
  can be brought back.
- **TP13. A facility that moves puts its tips in doubt.** They are all marked
  until someone confirms them at the new address.
- **TP14. Tips stay in the company.** They are behind the same row-level security
  as every record, and never on the public tracking page. Sharing them between
  companies would be worth more to drivers, but it raises consent and liability
  questions and is the owner's decision.
- **TP15. A limit on floods.** Sixty tips and votes an hour from one caller,
  which no driver reaches and a runaway client does.

## Compared with other products

From public pages read on 2026-12-23. No data was copied from any of them.

- [Dock411](https://apps.apple.com/us/app/dock411/id1129415900) covers the most:
  [up to 42 attributes a location](https://www.freightwaves.com/news/app-provides-shipper-details),
  from the real dock address to backing, hazards, restrooms and overnight
  parking. It is crowdsourced and
  [a team vets entries before publishing](https://www.overdriveonline.com/can-i-get-the-411/).
  It is a separate paid app with its own sign-in, and reviewers complain of
  docks that are missing. Those pages do not say how old an entry is or what
  happens when two disagree. Our topics cover the same needs with fewer questions.
- [Trucker Path](https://www.trucknews.com/english/trucker-path-app-adds-live-updates-crowdsourcing)
  has crowdsourced truck entrances, overnight parking, check-in, wait times and
  pictures. The announcement does not describe confirming an entry or marking it
  out of date.
- [Uber Freight](https://www.overdriveonline.com/business/article/14895785/uber-freight-adds-facility-ratingsreviews)
  lets carriers rate facilities and leave tips for others. The shipper sees the
  ratings too.
- [Samsara's address book](https://kb.samsara.com/hc/en-us/articles/38686319856653)
  is kept by the office. Its page does not mention tips from drivers.

Where this is better: a hazard reaches the trucks already heading there,
instead of waiting to be looked up. A driver sees how fresh each tip is and
whether anyone disputes it. It all sits on the stop the driver already has open,
with nothing to search for and no second app.

## Later

- Wait times measured from recorded arrivals and departures, instead of asked.
- Sharing between companies (TP14).
