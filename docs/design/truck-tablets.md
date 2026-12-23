# Truck tablets: decisions

What was chosen for the server side of OllieFMS Cab, 2026-12-23, and why. The
owner asked for a tablet that is the truck's own, paired by the fleet with no
driver signing in, whose features each company chooses from the office. The
admin guide is [../operations/truck-tablets.md](../operations/truck-tablets.md).

- **CT1. A company default, and a truck's own values over it.** Eight features
  and three location settings. A truck stores only what differs, so a change
  to the company's default reaches every truck that has not chosen otherwise.
- **CT2. A tablet's scopes are worked out from the choices on every request**,
  and stored nowhere. This changes ADR 0001 section 5.2, which fixed them at
  enrolment; the reasons and limits are there. Before, each release that
  added something for tablets meant pairing every tablet again.
- **CT3. The ceiling stays.** The features map to a fixed list in the code
  (`TRUCK_DEVICE_SCOPES`), every record scope in it a `:self` one. A stored
  choice can pick among the features and nothing else: an unknown name or a
  wrong type chooses nothing. No setting names a scope.
- **CT4. New features start off.** An upgrade never widens a paired tablet;
  someone at the company does.
- **CT5. Switching on needs what pairing needs:** `devices:write` and every
  scope a truck device may hold. Switching off needs `devices:write` alone, so
  that nobody is kept from closing something.
- **CT6. Defects, scale tickets and documents default to off**, because the
  owner expects drivers to do them on a phone. Upgraded trucks keep what their
  tablet had.
- **CT7. 403 `tablet-feature-off` is its own answer.** The app can say "your
  company has switched this off" instead of a general refusal. The permit book
  has no scope, so its routes check the setting itself.
- **CT8. A one-time pairing code, not a secret to copy.** Ten characters (50
  random bits), 15 minutes, one use, one waiting per truck, ten tries a minute
  per network, only its hash stored. Guessing one is about 1 in 10^15 a try.
  The maker's authority is judged again when the code is used. The secret is
  made at that moment and shown to the tablet alone.
- **CT9. Off the charger a company picks normal, less often or paused.** The
  default is less often, 5 minutes apart while moving. The slowest allowed
  stays under the ten minutes past which IFTA miles become estimates.
- **CT10. A slower tablet is not a silent truck.** The needs-attention list
  waits for two missed parked reports before it says so.

- **CT11. Versions, not events, tell a tablet what changed.** The event journal
  names records and values a tablet may not see, and a replay grows with the
  time out of signal. A tablet gets a short version for each of six parts (trip,
  tips, choices, crew, equipment, brand), worked out from the records themselves. A reconnect costs about 150 bytes
  however long it was gone. Trip events only make the server look sooner; it
  also looks about every 20 seconds, which covers settings and the brand. A
  new stream ends the tablet's last, so connections lost with the signal do
  not count against it.
- **CT12. The last health report, not a history.** It answers which tablets
  need a look. Reporting uses `positions:write:self`, which every tablet
  always holds, so it needs no new scope.
- **CT13. One logo and one main color for the company, not the tablet.** They
  are fields of the brand that email and tracking already use, readable by
  every signed-in app in `GET /v1/me`. The app keeps its text readable on any
  color; the server checks only that it is one. A full palette per company was
  left out: a tablet is read at a glance, by day and night, and its own
  contrast matters more.

**Better than what is sold today.** The driver apps of the big telematics
platforms are built around a driver's sign-in, with an admin's switches for
what the app shows. Here the truck itself is the account: nobody signs in, a
relief driver sees the right trip because the office seated them, and a switch
closes the feature on the server, for any app on that tablet, from its next
request. A feature shipped later needs no visit to the truck.
