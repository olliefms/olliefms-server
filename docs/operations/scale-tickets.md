# Scale tickets

The admin and deployer guide to scale tickets: axle and gross weights read off
a truck scale, checked against federal limits as they are entered. The
decisions are SC1 to SC14 in the scale tickets decisions record.

**What the check covers.** Federal Interstate limits only (23 CFR 658.17):
20,000 lb on one axle, 34,000 lb on a tandem, 80,000 lb gross and the bridge
formula. State limits off the Interstate, kingpin distances, seasonal limits,
what a permit allows, and the allowances for auxiliary power units, natural
gas and battery trucks are not worked out, and every answer says so.

## Upgrading

Migration 0067 (`0067_scale_tickets`) adds `scale_ticket`,
`scale_ticket_axle_group` and `scale_ticket_trailer`, each with tenant
row-level security, and a column on `document_link`, whose unique index and
check are rebuilt: uploads and link changes wait while that runs. There are no
settings, jobs or outside services.

The four `scale-tickets:*` scopes were reserved before and are now in use.

- **Built-in identity provider:** owners and fleet managers hold all four,
  dispatchers and safety `scale-tickets:read` and `scale-tickets:write`,
  drivers the two `:self` forms. Safety's are new with this version. People
  get them when they next sign in, not when a token renews
  ([new permissions](../../README.md#new-permissions)).
- **External identity provider:** add the four scopes and grant them as above
  ([identity-providers.md](../identity-providers.md)).
- **Truck tablets** enter and show tickets only while `scaleTickets` is
  switched on for them ([truck-tablets.md](truck-tablets.md)). Whoever pairs
  one needs the scopes too, as an owner or fleet manager has.

## Entering a ticket

`POST /v1/scale-tickets` with the gross weight (`grossLbs`), or every axle
group's weight (`axleGroups`, front to back: steer, drive, trailer), or both.
The groups are the whole truck: steer and drive always, the trailer unless
`trailerIds` is empty, adding up to the gross within 2%. The number of axles in
a group (`axles`) is filled in as one steer axle, the truck record's other axles
and two trailer axles; set `axles` on the truck records, and send it for a
tridem or each group of a set of doubles.

The rest fills in from the moment the truck was weighed (`weighedAt`, now when
left out): the trip the driver or truck was dispatched on, that trip's truck,
driver and trailers (what was hooked to the truck then, if its trailers changed
since the trip was dispatched), else the truck the driver sat in and what was
hooked to it. Name any of them to say otherwise; `trailerIds: []` is a bobtail.

- A **driver** enters tickets for their own trips and the trucks they sat in
  around that day, and a **truck device** for its own truck. The **office**
  enters any.
- `reweighOfId` names the ticket that this one replaces after the load was put
  right. Both stay; the first shows `reweighedById`.
- `loaded: false` marks an empty weighing. Later loaded tickets of the same
  truck and trailers, for a year, then show the cargo's weight (`cargo`), and
  which empty ticket it came from to whoever may read that one.
  Weigh each truck and trailer pair empty once, with full tanks.
- The same ticket number from the same scale company or scale number is refused
  twice (409 `scale-ticket-exists`). Without either, a number is not checked.
- `fee` (`amount`, `paidBy`) also records the cost as a `scale` expense, which
  is reviewed like any other ([expenses](expenses.md)). It needs an expenses
  write scope, which a truck device does not hold. `expenseId` links one
  recorded earlier.
- `documentIds` attaches the photo; a photo can also be uploaded with a link
  of kind `scaleTicket` ([documents](documents.md)). A driver or
  device uploads it that way, or with a link to the trip. Such a paper counts as
  its trip's for a customer's required documents.

## What the answer says

`weights.verdict` is `over`, `within` or `incomplete` (nothing is over, but the
axle weights, or the spread of three or more axles together, are missing).
`weights.checks` lists each limit, and `weights.notChecked` what could not be
checked: `axle_count` means a group over 20,000 lb whose number of axles was only
assumed. When the axle groups come to more than the gross, the sum counts as
the gross. The bridge formula needs the axle distances (`spreadFeet`,
`gapFeet`); a usual five-axle tractor and 53-foot trailer can leave them out.
A spread-axle trailer needs `spreadFeet`, or it is held to a tandem's limit.

`weights.advice` says what to do:

- `slide_tandems_forward` or `slide_tandems_back`: move at least `minLbs` and
  at most `maxLbs`. `holes` turns that into pin holes by a rule of thumb (about
  250 lb a hole 4 inches apart, 400 lb a hole 6 inches apart). Weigh again.
- `remove_weight`: the gross is over, or more than its axle distances allow, by
  `minLbs`.
- `reload`: sliding the tandems can't put it right.

With the axle distances given, a slide is also checked against the bridge
formula at the distance it leaves.

`checkSteerRating` marks a steer axle over 12,000 lb: within the law, but often
over the tires' or axle's rating.

One ticket read by itself also shows `declaredLbs`, the weight on the loads
aboard, to holders of `loads:read` (drivers and devices are not shown a load's
weight), and, when over, `overweightPermitIds`:
the oversize/overweight permits in force that day, for holders of
`compliance:read`. Read the permit for the weights it allows; the verdict stays
`over`.

## The overweight notice

A ticket that is over, weighed in the last 24 hours, sends
`scale_ticket.overweight` to everyone who reads all scale tickets, once per
ticket ([notifications](notifications-and-webhooks.md)). Nothing is blocked: a
trip can be dispatched and driven whatever a ticket says.

## Correcting

`PATCH /v1/scale-tickets/{id}` changes the fields named. A gross that was
the sum of the axle groups follows them when they are corrected. Moving a
ticket to another truck needs its trip (`tripId`, or null) too; check its
driver and trailers, which stay as they were (on a truck device's entry the
driver follows who was seated). A driver or device
does so for tickets it entered, for 24 hours after; the office any time.
`POST /v1/scale-tickets/{id}/void` with a `reason` takes one out of use: it
leaves the lists (`voided=true` shows it) and counts for nothing, but is never
deleted. Its fee stays on the expense ledger; void that there. A ticket that
was weighed again can't be voided before the later one.

A truck, trailer or driver with a scale ticket has history: archive it rather
than delete it. Deleting a trip leaves its tickets, without the trip.
