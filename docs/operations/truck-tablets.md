# Truck tablets

The admin and deployer guide to the tablet in a truck's cab (OllieFMS Cab, or
any other app that uses the truck device routes): what a company lets it do,
how often it sends where the truck is, and how to pair one. The decisions are
CT1 to CT13 in [../design/truck-tablets.md](../design/truck-tablets.md).

A tablet belongs to a truck. The office pairs it; no driver signs in on it. It
acts for the truck it was paired to, and shows who is seated there.

## Upgrading

Migration 0088 (`0088_truck_tablets`) adds `truck_tablet` and `device_pairing`,
each with tenant row-level security, and drops the `scopes` column of
`device`. There are no environment variables.

- **Stop every server running the older version before migrating.** It reads
  the dropped column, so its tablets would get errors. There is no way back
  but a backup.
- **Paired tablets keep working** with the secret they have. None needs
  pairing again, for this upgrade or a later one: what a tablet may do now
  follows your settings from its next request.
- **Trucks keep what their tablets could do.** Reporting defects, scale
  tickets and documents are off in the built-in default. Where a truck's
  tablet could do one of them before, it is switched on for that truck as the
  truck's own setting. Most tablets could handle documents, so expect
  most trucks to have `photos` on as their own. **Switching it off for the
  company does not reach those trucks**: `trucks` in
  `GET /v1/settings/truck-tablets` lists them, and setting a truck's value to
  null makes it follow the company.
- **Older tablets gain what the default has on.** One enrolled before trailer
  hooking or hours of service existed can do them now. Switch a feature off
  for the company if you don't want it.
- No scope is new. An app that managed devices with `devices:write` keeps
  working; `scopes` in a device's record now shows what its settings give it.

## What a tablet may do

`GET` and `PATCH /v1/settings/truck-tablets` hold the company's choices, and
`GET` and `PATCH /v1/trucks/{id}/tablet-settings` one truck's own. A truck
uses its own value where it has one, else the company's, else the default.
Send only what changes; null goes back to following the level above. A change
counts from the tablet's next request.

What the whole company has [switched off](feature-switches.md) is off on every tablet
too, whatever these say: `hours` with `hours_of_service`, `defects` with
`maintenance`, `inspections` and `scaleTickets` with theirs. The choices here are kept,
and count again when the feature is back on. `permitBook` has only its own switch.

| Setting | Default | What it lets the tablet do |
| --- | --- | --- |
| `trip` | on | See the truck's loads, trips and stops, and mark arrivals and departures |
| `checkCalls` | on | Send and see check calls |
| `trailers` | on | Hook and drop trailers |
| `hours` | on | Enter and show the seated drivers' hours available, and plan rests |
| `permitBook` | on | Show the permit book and keep its pages for when there is no signal |
| `defects` | off | Report and see defects of the truck and its trailers |
| `inspections` | off | Pre-trip and post-trip [inspection reports](inspection-reports.md), signed by a driver seated in the truck |
| `scaleTickets` | off | Enter and see scale tickets |
| `photos` | off | Send and see documents: PODs, receipts, photos, and pictures of a defect or a scale ticket |
| `locationSeconds` | 15 | Seconds between points while the truck moves, on the charger: 10 to 60 |
| `locationOffCharger` | `less` | Off the charger: `normal` (the same), `less` (less often) or `paused` (nothing until it is back on) |
| `locationOffChargerSeconds` | 300 | Seconds between points while moving off the charger in `less`: 60 to 540 |

The last three are off because many companies will have drivers do them on a
phone. Whatever is off, a tablet always sends its location (unless paused as
above) and shows its truck and crew. Check calls, trailers and hours need to
know the truck's stop, so with any of them on the tablet can still read its trips when
`trip` is off, and cannot mark an arrival.

**Off means off on the server**, not a hidden button. A tablet asking for
something switched off gets 403 `tablet-feature-off`, whose `features` lists
the settings any one of which would allow it. A link to a document that the
tablet asked for earlier stops too. Something it saved while out of signal,
that the server already has, is still answered as done when it sends it again.

A feature added in a later version starts switched off. You switch it on when
you want it, and paired tablets have it at once.

### Location and the charger

A parked truck's tablet sends a point about every 5 minutes, or every 30 in
`less` off the charger. The app also sends one when the truck stops, another
about 3 minutes later and one when it moves off, whatever the setting, so an
arrival is still noticed.

- **Less often** saves the battery of a tablet out of its mount. The truck's
  place on the map can be up to `locationOffChargerSeconds` old. At 9 minutes
  or less, IFTA miles are still measured between points, not estimated.
- **Paused** leaves a gap in the truck's positions: no arrivals noticed, no
  miles by state for that stretch, and after `ATTENTION_SILENT_MINUTES` (240)
  the trip shows as silent. Use it where a detached tablet goes home with the
  driver.
- A trip is not called silent for a parked tablet's slower rate: a truck with
  a paired tablet in `less` gets at least an hour, even when
  `ATTENTION_SILENT_MINUTES` is lower.

### Who may change it

Owners and fleet managers (`devices:write`); dispatchers can read
(`devices:read`). Switching a feature on, or back to following the level
above, also needs every scope a truck device can hold, the same as pairing:
nobody gives a tablet what they may not do themselves. Switching off needs
`devices:write` alone. With an external identity provider, give the role that
manages tablets the scopes in column `T` of [../scopes.md](../scopes.md).
Every change writes an audit row, `tablet settings set`.

## Pairing a tablet

1. The office asks for a code: `POST /v1/devices/pairing-codes` with the truck
   and a name for the tablet. The app shows it as a QR code and as ten
   characters, such as `7KQ4M-X2B9T`.
2. On the tablet, scan the QR code, or type your server's address and the
   code.
3. The office's screen follows `GET /v1/devices/pairing-codes/{id}` until it
   says `used`.

The code works once, for 15 minutes. A new code for the same truck cancels the
one waiting, and `DELETE /v1/devices/pairing-codes/{id}` cancels it by hand.
The tablet's long secret goes straight from the server to the tablet; nobody
sees or copies it.

A code that works many times exists only for a [demo company](demo-company.md).

**Replacing or resetting a tablet.** Ask for a code with `deviceId` instead of
the truck. The tablet that uses it takes over that device, and the old
tablet stops working at that moment, not before. If the old tablet was lost or
stolen, do not wait: revoke it now
(`POST /v1/devices/{id}/revoke`, or `olliefms device revoke`) and pair the new
one as a new device.

**If pairing fails:**

- The tablet says the code is not valid: it was used, cancelled, replaced,
  mistyped or is older than 15 minutes. The answer is the same for all of
  them. Make a new one.
- The code is refused though it is fresh: whoever made it has lost the right
  to pair tablets or been disabled since, or the device it was for was revoked
  or disabled, or the truck was archived. The pairing then shows `cancelled`, and the audit log has a
  refused `device pair` row.
- The tablet lost its signal just as it paired: the office sees `used`, but
  the tablet has no secret. Make a code with the `deviceId` the pairing shows.
- 429: ten tries a minute from one network. Wait the seconds in
  `Retry-After`. If your reverse proxy sets `RATE_LIMIT=off`, limit
  `POST /v1/devices/pair` there, as you do unlock.

`PUBLIC_BASE_URL` is the server address in the QR code, so it must be one the
tablet can reach, and `https`: OllieFMS Cab refuses a code that names an
`http` server. `POST /v1/devices` still enrols a tablet by a secret copied
by hand, for scripts. If the address changes, see
[Changing the server's address](changing-address.md).

## Keeping tablets up to date

A tablet keeps `GET /v1/me/changes/stream` open. It gets a short version of
each of six things: its trips; what drivers say of their stops; its settings; who is seated, with the time
zone; its truck and trailers with their open defects; and the company's name,
logo and color. When one differs from the one it has, it reads that part
again. A trip, tip, roster, trailer or defect change reaches it within about a
second, a settings, time zone or brand change within about 25. The permit
book, check calls, hours, scale tickets and documents are read when their
screen is opened, and the maintenance that is due once a day. After a stretch with no
signal it compares once and is up to date; nothing is replayed.

Each open stream is one connection to the server, one per tablet: a tablet
that lost its signal and connects again ends its old one. If your reverse proxy
buffers responses or closes idle ones sooner than 30 seconds, let this path
through as you do `/v1/events/stream`. The tablet falls back to
`GET /v1/me/changes`.

## Which tablets need a look

A tablet reports about every 5 minutes, and when its power changes
(`PUT /v1/me/health`): battery, whether it has power, the app's version,
Android's version, and how many things it saved that the server has not had
yet. `GET /v1/devices` shows the last report as `health`, and `lastSeenAt`,
when the tablet last called at all (to within 5 minutes). Only the last report
is kept (`device_health`, migration 0090).

- **Not seen for hours, and its truck is moving:** no signal, switched off, or
  the app was closed. The office is told of this one, below.
- **On power false in a truck that keeps it mounted:** the mount or its cable.
- **`unsent` high and not falling:** it has signal trouble, or the server
  refuses something it saved.
- **An old `appVersion`:** it needs an update.

### A tablet that goes quiet

No setting stops every driver from closing or removing the app, so the server
tells the office when a tablet stops calling
([why it works this way](../design/silent-tablets.md)). Any call counts, so
`less` and `paused` location never look like silence.

| The truck | The tablet last had power | Told after |
| --- | --- | --- |
| At work: a trip dispatched, from `ATTENTION_SILENT_MINUTES` before its first appointment | yes | `ATTENTION_SILENT_MINUTES` (240), at least an hour |
| At work | no, or it never said | twelve hours, or `ATTENTION_SILENT_MINUTES` if that is longer |
| No trip | yes | three days, in the list only |
| No trip | no | never: it was put away or ran flat |

At work the time counts from the later of the last word and the start of the
trip, and a driver alone who was entered as resting gets ten hours first.

- **In the list** of [what needs attention](attention.md) it is
  `tablet_silent`, with when the tablet was last heard, its power, battery and
  unsent items. When nothing else was heard from the trip either, the trip's
  own `trip_silent` item says it all instead.
- **As a notification**, `tablet.silent` goes once for each silence, for trucks
  at work, to whoever reads every trip and holds `devices:read` (owner, fleet
  manager, dispatcher), within about an hour. Each person can turn it off for themselves. After the server
  itself was down or could not be reached, it waits at least half an hour, so the tablets have time
  to come back.

**What to do.** Call the driver: most often the tablet lost its power or the
app was closed, and opening it is enough. If the app was removed, install it
and pair it again with a code for the same device. If the tablet is lost or was
replaced, revoke it: an old tablet still paired is listed too.

**Told when nothing is wrong?** A truck that works where there is no signal
for hours needs a longer `ATTENTION_SILENT_MINUTES`, which each company can
set; it moves `trip_silent` too.

## The company's look

Tablets show the company's name and logo in its own colors, in shades made for
full sun and for night; late and on time never change. Set them once for every
app with `/v1/system/brand`
([email-and-branding.md](email-and-branding.md#the-brand)).

## Audit

`device pairing-code create`, `device pairing-code cancel`, `device pair` and
`tablet settings set`, beside the older `device enrol`, `device rotate-secret`
and `device revoke`. A `device pair` row names the person who made the code.
Codes and secrets are never written to it, or to the log.
