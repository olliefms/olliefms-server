# Notifications, Web Push and webhooks: deploying and running

For whoever deploys and administers an olliefms server. The rules are in
`docs/STATE_MACHINES.md` (section 17, Notification, and section 32, Webhook
and delivery); the API is in `src/llms.txt` and `openapi.json`; the decisions
behind it are R25's N1 to N12 (`docs/ROADMAP.md`).

## What there is

- **Notifications**: short messages to a person about something that happened,
  each naming the event that caused it (`causeEventId`). The server raises a
  fixed set of types:

  | Type | Who gets it | When |
  | --- | --- | --- |
  | `stop.running_late` | the office (`trips:read` on every trip) | a stop's ETA goes past its [grace](loads-and-customers.md#customers-with-loose-appointments), if it has one, and `RUNNING_LATE_NOTIFY_MINUTES` past its appointment, or past it at all when the facility is closed by then (`opensAt` says until when, `appointmentRequired` whether it must be booked again; [facilities](facilities.md)); once while it stays late, at most hourly when its ETA goes back and forth, afresh after a new appointment |
  | `check_call.delayed`, `check_call.issue` | the office | a check call says delayed or issue |
  | `trip.dispatched` | the trip's drivers (never a truck device) | the trip is dispatched, or a driver is put on a trip already dispatched; high urgency |
  | `trip.changed` | those who had the trip, but not a driver who made the change; high urgency | a held trip is undispatched, cancelled, TONU'd, given to another driver, or what its crew is told changes, on the trip, its load or a facility. Says what changed (`changes`, at most ten of `changeCount`); notes, instructions and reference numbers are named without their text ([trips](trips.md#changes-a-driver-has-to-confirm)) |
  | `compliance.expiring` (also before a [lease to a carrier](leases.md) ends) | `compliance:read` holders, and the driver for their own licence, medical card and driver-held permits or filings carried in the cab (a driver app opens `selfPath`, not `path`: `/me/driver` for a licence or medical card, `/me/permit-book` for the rest) | a licence, medical card, truck or trailer inspection or registration, or a permit, filing or insurance policy (docs/operations/compliance.md), is `COMPLIANCE_NOTICE_DAYS` from running out |
  | `maintenance.due` | `maintenance:read` holders (owner, fleet manager, dispatcher, safety) | once a day from 06:00 fleet time, a program service on a truck or trailer is due soon or overdue; once per state until a record completes it ([maintenance](maintenance.md)) |
  | `maintenance.defect_reported` | `maintenance:read` holders | a driver or truck device reported a defect; high urgency, "Unsafe" in the title when it is ([maintenance](maintenance.md#defects-from-the-road)) |
  | `maintenance.inspection_defects` | `maintenance:read` holders | a signed inspection report has a new defect, one that came back or one that became unsafe; once per report, high urgency, "Unsafe to drive" in the title when one is ([inspection reports](inspection-reports.md)) |
  | `scale_ticket.overweight` | `scale-tickets:read` holders (owner, fleet manager, dispatcher, safety) | a scale ticket weighed in the last 24 hours is over a federal limit; once per ticket, high urgency ([scale tickets](scale-tickets.md)) |
  | `facility_tip.hazard` | the drivers of other trips on the way there (never a truck device) | someone left a warning about a facility that a dispatched trip has yet to reach; once per trip, high urgency ([stop tips](stop-tips.md)) |
  | `facility_tip.review` | `facilities:write` holders (owner, fleet manager, dispatcher) | a driver left a hazard, a tip was reported out of date, or two tips disagree; once per reason until the tip is changed or checked ([stop tips](stop-tips.md#what-the-office-does)) |
  | `trailer.added_by_driver` | `assets:write` holders | a driver added a trailer the fleet had not recorded while hooking it; check it and clear `needsReview` ([drivers and assets](drivers-and-assets.md#drivers-hooking-trailers)) |
  | `trailer.moved_by_driver` | `trips:read` holders | a driver hooked a trailer the records placed on another truck; that truck's hitch ended |
  | `expense.reviewed` | whoever submitted the expense (with `expenses:read:self` or `expenses:read`) | someone else approved, partly approved or rejected it ([expenses](expenses.md)) |
  | `expense.reimbursed` | the driver | a payment made to them outside a statement in the last 30 days was recorded, or undone (`undone`), by someone else; once per payment; not for a driver who settles through another ([expenses](expenses.md#paid-back-outside-a-statement)) |
  | `invoice.delivery_failed` | `loads:invoice` holders (owner, fleet manager, dispatcher, billing) | an invoice's email was refused or given up on; high urgency ([invoice delivery](invoice-delivery.md)) |
  | `settlement.approved` | the statement's driver | their settlement statement was approved ([settlements](settlements.md)) |
  | `bonus.approved` | the driver | a bonus of theirs was approved ([bonuses](bonuses.md)) |
  | `bonus.review_ready` | `driver-settlements:read` holders (owner, fleet manager, billing) | once a day from 06:00 fleet time, bonuses of a period that ended, or of an event, came up for review; once for each program and period, or day of events ([bonuses](bonuses.md#approving)) |
  | `settlement.pay_due` | `driver-settlements:read` holders (owner, fleet manager, billing) | once a day from 06:00 fleet time, an owner-operator's or lease-purchase driver's approved statement is unpaid 3 days before its pay date; high urgency |
  | `escrow.interest_due` | `driver-settlements:read` holders | an escrow account held money through the last quarter with no interest posted |
  | `escrow.return_due` | `driver-settlements:read` holders | a terminated driver's escrow account still holds money; due back 45 days after termination |
  | `receivables.follow_up` | `revenue-settlements:read` holders (owner, fleet manager, billing) | once a day from 06:00 fleet time, an invoice still owed whose latest collection note's follow-up day has come, or whose promised day has passed; once per note and reason ([receivables](receivables.md)) |
  | `factoring.recourse_due` | `revenue-settlements:read` holders | once a day from 06:00 fleet time, a funded invoice of a recourse factor still owed and assigned: 15 days before the factor may charge it back (`stage` soon) and from that day (`past`); once per invoice, day and stage ([factoring](factoring.md)) |
  | `factoring.submit_failed` | `revenue-settlements:read` holders, high urgency | the factor's module gave up submitting a schedule; it is a draft again ([factoring](factoring.md)) |
  | `ifta.due` | `ifta:read` holders (owner, fleet manager, billing, safety) | from 06:00 fleet time, while the fleet files for at least one `own` truck and a quarter's IFTA return has no filing recorded: once 15 days before its due date (the last day of the month after the quarter, moved past a weekend) and once after it passes ([IFTA](ifta.md)) |
  | `tablet.silent` | the office with `devices:read` (owner, fleet manager, dispatcher) | the tablet of a truck at work has stopped calling the server, checked hourly at any time of day; once for each silence ([truck tablets](truck-tablets.md#a-tablet-that-goes-quiet)) |
  | `webhook.disabled` | the webhook's owner (in-app and push only) | one of their webhooks was turned off for failing |

  A person reads theirs at `/v1/notifications` and its stream, and chooses
  per type, at `/v1/me/notification-settings`, whether it shows in-app, by
  push and by webhook. With in-app off it still arrives, already read.
  Each one carries the words its push message has (`title`, `body`, `path`,
  `urgency`), a module's types included.
- **Web Push**: browser and phone notifications through the browser's own
  push service (Google, Mozilla, Apple, Microsoft). A client gets the
  server's public key at `GET /v1/push/key` and registers the browser's
  subscription at `POST /v1/push/subscriptions` (at most 10 a person; the
  oldest goes). Messages carry the title, a short body and a path in the app, and
  `selfPath` for a driver whose own page differs from the office's. Only the
  driver it is about gets `selfPath`.
  A message still queued is not sent once the person has read the
  notification in the app or turned push off for its type.
  High urgency is for what somebody must act on now. A phone that is dozing
  may hold a normal message back until it next wakes.
- **Webhooks**: a person registers an HTTPS URL (`/v1/webhooks`) and gets
  their own notifications posted to it as JSON, signed with
  [Standard Webhooks](https://www.standardwebhooks.com) headers
  (`webhook-id`, `webhook-timestamp`, `webhook-signature`). The id is
  `ntf_<notification id>`, the same on every retry, so a receiver drops
  repeats by it. Each webhook carries only the types its registering token
  could see and the owner still gets; it is checked again on every delivery.
  At most 10 a person. Each delivery is logged with its answer
  (`/v1/webhooks/{id}/deliveries`).

### Who gets what

Recipients are found from each person's **audience record**: the scopes (and
truck, for a device) they last used. It is written when they read their
notifications, open the notifications stream, call `/v1/me`, or register a
webhook, and is good for `NOTIFICATION_AUDIENCE_TTL_DAYS`. Someone who has
not opened the app in that time gets nothing until they do. In built-in mode
the record's scopes are cut to what the account is entitled to now, so a
role taken away stops notifications at once, those already queued for push or a
webhook, their retries and their resends included (the delivery log shows them
`skipped`); with an external identity
provider a role change shows from their next sign-in. A disabled principal
gets nothing, and so does anyone without `notifications:read` (truck
devices).

### A lost phone

Push reaches a browser without a sign-in, so signing a person out everywhere
also removes their push subscriptions: `olliefms user sessions revoke <user>`,
`POST /v1/idp/users/{id}/sign-out`,
disabling or re-enabling the account, a new password, a passkey reset, or the
person themselves at `POST /v1/me/sign-out-everywhere`. An access token the
phone still holds lasts until it expires (15 minutes by default) but cannot
register a subscription again, nor register or change a webhook:
`principal.signed_out_at` (migration 0081) records when the sign-out was, and
tokens from before it are refused there. An external provider's token must be
a minute newer, in case its clock runs ahead, and one that carries no `iat`
is refused for a day. With an external identity provider, sign the
person out there, then disable and enable their principal here
(`olliefms principal disable <id>`, `enable <id>`), which removes the
subscriptions. Each browser asks for push again at the next sign-in.
Webhooks already registered belong to the person, not a device, and are left
alone; check theirs if the phone was in someone else's hands. Relinking or
unlinking a principal removes its subscriptions too.

While an upgrade past migration 0081 is rolling out, an instance still on the
old version signs people out without removing their subscriptions. Sign a
person out again if you did so during the rollout.

What one person has registered:

```sql
select id, user_agent, created_at, last_success_at
from push_subscription where principal_id = '<principal id>';
```

## Settings

All are optional. A value that is not valid fails boot, naming the setting.

| Setting | Default | What it does |
| --- | --- | --- |
| `NOTIFICATION_AUDIENCE_TTL_DAYS` | `30` | How long a person's audience record counts (1 to 365). |
| `NOTIFICATION_RETENTION_DAYS` | `90` | Notifications older than this are deleted daily (up to 36500); `0` keeps them. |
| `RUNNING_LATE_NOTIFY_MINUTES` | `30` | How far past its appointment a stop's ETA must be to notify (1 to 1440). |
| `COMPLIANCE_NOTICE_DAYS` | `30,7,0` | Days before an expiry to notify, comma separated, up to 10 values from 0 to 365. `0` is the day it runs out. |
| `VAPID_SUBJECT` | none | A `mailto:` or `https:` contact sent to push services with each message. **Push is off until it is set.** |
| `PUSH_ALLOWED_HOSTS` | `fcm.googleapis.com,updates.push.services.mozilla.com,*.push.apple.com,*.notify.windows.com` | Push service hosts a subscription may name; `*.` matches subdomains. |
| `WEBHOOKS` | `on` | `off` stops webhook registration and delivery; queued deliveries are skipped. |
| `WEBHOOK_ALLOW_HTTP` | `off` | `on` lets a webhook use plain `http`. For tests only. |
| `WEBHOOK_ALLOWED_CIDRS` | none | Private ranges webhooks may reach (comma separated CIDRs), such as an internal automation host. Everything private is refused otherwise. |
| `WEBHOOK_LOG_RETENTION_DAYS` | `30` | Finished deliveries older than this leave the log (1 to 3650). |

`RUNNING_LATE_NOTIFY_MINUTES` and `COMPLIANCE_NOTICE_DAYS` are the instance's values; a tenant
may set its own with `olliefms tenant settings set` (docs/operations/tenancy.md, "Settings per
tenant"). Every instance uses a change within ten seconds.

`JOBS_DELIVERY_CONCURRENCY` (default 8) sets how many pushes and webhook
calls an instance makes at once (see
[jobs-and-geocoding.md](jobs-and-geocoding.md)).

The Web Push key pair (VAPID) is made by the server on first use and kept in
the `settings` table (`vapid_keys`), so every instance signs with the same
key. Back it up with the database. Nothing to configure.

## Network

- **Push**: outbound HTTPS to the push services in `PUSH_ALLOWED_HOSTS`.
  Behind an outbound proxy, set `HTTPS_PROXY`; push uses it.
- **Webhooks**: outbound HTTP(S) to whatever URLs people register, on any
  port. Webhooks never use `HTTPS_PROXY`: the server resolves the name
  itself, refuses any private, loopback, link-local, multicast or reserved
  address (IPv4 and IPv6, `169.254.169.254` included), and connects to the
  address it checked, so a DNS answer that changes in between cannot point a
  webhook inside your network. Redirects are not followed; each call times
  out after 10 seconds. If your egress firewall only allows listed hosts,
  webhooks will fail to reach anything not listed, and that shows in their
  delivery log.

What is sent: a push message holds the notification's title, a one-line
body and an app path (and `selfPath`, for the driver it is about). A webhook body holds the notification as its owner's
own list shows it (ids, numbers, names; never whole records).

## Jobs

All delivery is jobs (`docs/operations/jobs-and-geocoding.md`), so some
instance needs `JOBS=on`:

| Kind | Lane | What it does |
| --- | --- | --- |
| `notifications.fanout` | default | Finds who gets a raised notification, writes one row each, queues their pushes and webhook calls. Queued in the causing write's transaction. |
| `push.deliver` | delivery | One message to one browser. 5 tries; a subscription the push service calls gone (404, 410) is deleted. |
| `webhook.deliver` | delivery | One call to one webhook. 8 tries over about a day (5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 10 h), longer if the receiver sends `Retry-After`. |
| `compliance.scan` | default | Hourly; in each fleet time zone, once a day from 06:00 local, raises `compliance.expiring`, and does the other daily checks (maintenance, settlements, collections, factoring, IFTA). A check that fails for one company is logged (`compliance.scan: <check> for tenant <id> failed`), holds up nothing else, and is tried again the next hour. |
| `notifications.prune` | default | Daily; enforces `NOTIFICATION_RETENTION_DAYS` and `WEBHOOK_LOG_RETENTION_DAYS`. |

A webhook is turned off when its receiver answers `410 Gone`, or after 10
deliveries in a row were given up on with no success for three days. Its
owner gets `webhook.disabled` and can turn it back on
(`PATCH /v1/webhooks/{id}` with `enabled: true`), which sends again what it
missed in the last three days.

## Several instances

Every instance may run the runner; a job runs on one at a time. The VAPID
key is shared through the database. Rate limits at a receiver are per
webhook URL, not per instance, so with several instances the calls per
second to one receiver can reach the sum of their delivery lanes.

## Upgrading to migration 0043

Migration 0043 adds the audience, settings, push and webhook tables, a
`cause_event_id` and dedupe key on `notification`, and a running-late marker
on trip stops. It changes no existing rows. After upgrading:

1. Set `VAPID_SUBJECT` if you want push.
2. People start getting notifications once their app has read the
   notification list or called `/v1/me` once (their audience record).
3. Dispatch now **refuses** a trip whose driver, truck or trailer has an
   expired licence, medical card, inspection or registration (409
   `compliance-expired`, naming each). Fix the date on the record (or renew
   it) and dispatch again. One that runs out before the trip's last stop is
   allowed, with a `warnings` list in the answer.
4. The `webhooks:read` and `webhooks:write` scopes are now held by every role
   (each person's own webhooks). External identity providers that map scopes
   by hand need them added (`docs/identity-providers.md`).

## Looking into it

- **Someone gets no notifications**: check their audience record
  (`select * from notification_audience where principal_id = '…'`). None, or
  `refreshed_at` older than the TTL: they need to open the app. Check their
  settings (`notification_setting`) and that the type is theirs (table
  above).
- **Push not arriving**: `VAPID_SUBJECT` set? Then follow the notification
  through the server's log, by its id (`notification.id`). Lines start with
  `push:` and hold ids only, never the browser's push address or the words:

  ```
  push: notification 812 (trip.dispatched) for principal 0197…: queued for 1 subscription
  push: notification 812 (trip.dispatched) to subscription 0198…: sent, status 201, urgency high, try 1 of 5
  ```

  The first line says whether there was anywhere to send it: `not pushed` when
  no subscription is registered or push is turned off for the type. Then there
  is one line for each try:

  | Outcome | What it means |
  | --- | --- |
  | `sent` | The push service took it (201). From there it is up to the service, the phone and its settings; the server hears no more. |
  | `skipped` | Not sent, with the reason: already read in the app, turned off, the subscription gone, and so on. |
  | `gone` | 404 or 410: the browser unsubscribed. The subscription is deleted. |
  | `refused` | Any other answer, such as 400 or 403: not tried again. |
  | `failed` | 429, 5xx, a timeout or no answer: tried again, up to 5 times. With no status, the reason is an error code when there is one; `not sent, or no answer` on every try can also mean the browser registered unusable keys. An error on this server is logged with the job and not tried again. |

  The server doesn't keep these lines itself, so keep its log for as long as
  you may need to look back; removing a container removes its log. An instance
  killed in the middle of a try leaves no line for it. Pushes still waiting,
  and those given up on (`failed`), are in `select status, attempts, run_after,
  last_error from job where kind = 'push.deliver'`.
- **A webhook failing**: its owner sees the log at
  `/v1/webhooks/{id}/deliveries` (status, attempts, last status code, error,
  the first 1 KB of the answer) and can retry one
  (`POST …/deliveries/{deliveryId}/retry`) or send a test (`POST …/ping`).
  One test waits at a time: asking again while it is pending sends that one now.
  An administrator (`system:admin`) lists every webhook at
  `GET /v1/admin/webhooks` and can turn one off with
  `PUT /v1/admin/webhooks/{id}/disabled`.

From the admin CLI (audited):

```sh
olliefms webhook list [--disabled]     # every webhook, never its secret
olliefms webhook disable <webhook>     # turn one off; its owner can turn it on again
olliefms push rotate-key               # new VAPID key; every browser must subscribe again
```

Rotate the push key only if the private key leaked: every push
subscription is dropped, and each browser has to subscribe again with the
new public key.
