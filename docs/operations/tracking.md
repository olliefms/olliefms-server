# Broker tracking

R26 lets a carrier share a load's progress with its customer (a broker or
shipper) through **tracking links**: a public page, `/track/{token}`, and the
same as JSON, `/v1/tracking/{token}`, on the company's own address, and
**pushed updates** to the customer's own system (webhooks) and people (email).
Decisions: issue #49; state machines: [STATE_MACHINES.md sections 37 and
38](../STATE_MACHINES.md).

## What the customer sees

- The carrier's name and logo (`/v1/system/brand`, see
  [email-and-branding.md](email-and-branding.md)).
- The load number and the customer's reference.
- A status: booked, dispatched, in transit, delivered or cancelled.
- Each stop: pickup or delivery, the facility's name (or the stop's label),
  city and state, the appointment, the ETA until arrival, and the arrival and
  departure times.
- Where the truck is, **only** from the trip's dispatch until the final
  delivery is departed, and only a point under two hours old. It is rounded to
  0.01 degree (about 1 km) unless the load's **precise** switch is on. Above
  the coordinates it says the town they are near, "Near Jackson, TN" (see
  "Place names"). The
  position's time, and the page's "Updated" line, are shown in the time zone
  where the truck is (from bundled data, no lookup); stop times use each
  stop's own zone.

Never the driver, the truck or trailer, rates, documents, notes or special
instructions. Pushed updates add only a check call's status and delay reason,
never its notes, location or temperatures. The page has no script, refreshes itself every
minute, and is sent with `Cache-Control: no-store`, `X-Robots-Tag: noindex`,
`Referrer-Policy: no-referrer` and a Content-Security-Policy that allows only
its own stylesheet and images from the same host.

### Place names

`position.near` in the JSON and in webhooks, the first line of the page's
position, and the position line of an email name the town the truck is near.
Null (and coordinates alone, as before) when no town is within 80 km.

- The town is worked out from the coordinates **shown**, after rounding, so it
  tells a customer nothing the coordinates don't. The precise switch changes
  the coordinates, not how the town is chosen.
- It is the town whose limits the point lies in, else the nearest one, larger
  towns reaching farther. A point in the United States, or within 1 km of it
  (rounding can carry a truck in Laredo over the river), never gets a Canadian
  or Mexican name.
- Towns ship with the server (about 15,900 places, 2 MB): in the United States
  and its territories those of 1,000 people and up, in Canada and Mexico only
  the larger ones, so a truck there more often shows coordinates alone. There
  is no setting, no download and no outbound request, so nothing to allow in a
  firewall and no outside service that learns where trucks are.
- City limits are kept to about 400 m, so right at one the page can name the
  neighbour. Townships that are not towns to the Census Bureau (Edison, NJ)
  read as the nearest town that is. The coordinates are what counts.
- To take newer data, follow the comment at the top of
  `scripts/build-places.ts` and rebuild; new names come with a server release.

## Turning it on

Tracking is per load and **off by default**.

- A customer's defaults, `PATCH /v1/customers/{id}/tracking`
  `{share, precise}`, and its contacts, `POST /v1/customers/{id}/tracking/contacts`
  `{kind: email|link, label, email?}`, are copied onto each load created for
  it afterwards: the switches, and one link per contact. Loads already made
  keep their own. Moving a load to another customer revokes the links copied
  from the old customer's contacts and adds the new customer's; the switches
  stay as they were.
- On a load, `PATCH /v1/loads/{id}/tracking` `{enabled, precise}`. Switching
  off **pauses** every link (the page shows only the carrier); switching on
  brings them back.
- `POST /v1/loads/{id}/tracking/links` adds a recipient. Every link's URL is in
  `GET /v1/loads/{id}/tracking`, so the office can copy it at any time.
- `POST /v1/loads/{id}/tracking/links/{linkId}/send` emails an email link (the
  tenant must be able to send email). The message carries one-click
  unsubscribe headers; a recipient who unsubscribes gets no more email about
  that load (`unsubscribedAt`), and the page keeps working for them.
- `DELETE /v1/loads/{id}/tracking/links/{linkId}` revokes a link for good.

Scopes: `loads:read` to see a load's tracking, `loads:write` to change it
(owner and dispatcher by default), `customers:read`/`customers:write` for a
customer's defaults. Drivers and devices see none of it.

## Pushed updates

Once a minute the `tracking.tick` job (default lane, one job for the instance
that visits each tenant) follows the event journal from where it last stopped
and, for each load with tracking **on**, compares what its page would show with
what it showed last time. Each change becomes one update:

| Type | When |
| --- | --- |
| `dispatched` | the load's first trip is dispatched |
| `arrived`, `departed` | a stop's actual arrival or departure is recorded |
| `eta_changed` | a stop's ETA moves by 30 minutes or more (at most every 30 minutes a stop, until arrival) |
| `check_call` | the driver or office records a check call (status and delay reason only) |
| `delivered` | the final delivery is departed |
| `cancelled` | the load is cancelled |
| `position` | the truck's position, at an interval the recipient chose (see below) |

Turning a load's tracking on takes a snapshot first, so only what happens
afterwards is pushed. While it is off nothing is pushed, and webhook deliveries
already queued are skipped. Updates are kept 30 days.

### Webhooks

A customer's system gets its loads' updates by webhook. Up to 5 per customer:

- `POST /v1/customers/{id}/tracking/webhooks` `{url, description?, types?,
  positionMinutes?}`. The answer carries the signing **secret**, shown this
  once (an `Idempotency-Key` is refused, so a replay never shows it again).
  `types` null means every type; `positionMinutes` is 15, 30, 60, 120 or 240
  (left out or null: no timed positions, the default; a recipient opts in).
- `PATCH .../webhooks/{webhookId}` changes it, or `{enabled: true|false}`
  switches it on or off (on again resets its failure count).
- `POST .../webhooks/{webhookId}/rotate-secret` gives a new secret; the old one
  also signs for a day, so the receiver can switch over.
- `GET .../webhooks/{webhookId}/deliveries` is its delivery log.
- `DELETE .../webhooks/{webhookId}` removes it.

Each POST is signed like the notification webhooks (Standard Webhooks:
`webhook-id`, `webhook-timestamp`, `webhook-signature`; see
[notifications-and-webhooks.md](notifications-and-webhooks.md)), with a JSON
body `{id, type: "tracking.<type>", version: 1, occurredAt, update, load,
link}`, where `load` is the same `tracking.v1` view as `/v1/tracking/{token}`
and `link` is a tracking link the server keeps on the load for that webhook (it
shows on the load as a link of kind `link`). A position adds `position`. The
`id` is stable across retries, so a receiver can drop duplicates.

Delivery runs in the delivery lane with the R25 rules: the URL is resolved and
refused when it points at a private or reserved address (`WEBHOOK_ALLOW_HTTP`
and `WEBHOOK_ALLOWED_CIDRS` apply), no redirect is followed, a failure is
retried up to 8 times over about a day, a `410 Gone` switches the webhook off
at once, and failures with no success for 3 days switch it off. `WEBHOOKS=off`
turns tracking webhooks off too. Deliveries are logged and pruned after
`WEBHOOK_LOG_RETENTION_DAYS`.

### Email

Each active **email** link whose holder has not unsubscribed gets the load's
updates made since the link was, in one message at most every 10 minutes
(updates in between are combined: "Load 123 (ref PO-9): 3 updates"). By
default every type but `position`. The office can choose per link:

```http
PATCH /v1/loads/{id}/tracking/links/{linkId}
{"updateTypes": ["arrived", "delivered"], "positionMinutes": 120}
```

`updateTypes` null means the default; `positionMinutes` is null (none), 120 or
240 for email. Every message has one-click unsubscribe, and needs the tenant's
email to be set up ([email-and-branding.md](email-and-branding.md)).

### Positions

Timed positions are **off** for every recipient unless it asks for them (a
webhook's or email link's `positionMinutes`). When on, a position goes out
only while the page would show one (from dispatch until the final delivery is
departed, a point under two hours old, rounded unless the load is precise),
only when there is a point newer than the last one sent, and no more often
than the recipient's interval.

Nothing is sent when nothing happened: an email or webhook delivery is made
only for a new update of a type the recipient takes, or a due position it
asked for. The 10-minute email window only combines updates; it never sends
on its own.

## Sign-up on the tracking page

The usual flow: the dispatcher makes a link (`POST /v1/loads/{id}/tracking/links`
`{kind: "link"}`) and shares its URL any way they like (email, text, chat).
Whoever opens it can choose **Get updates by email or webhook** at the foot of
the page (`/track/{token}/updates`), or a system can do the same over JSON:

- **Email**: `POST /v1/tracking/{token}/subscriptions` `{email}` (or the page
  form). A confirmation email (purpose `tracking.confirm`) goes to the
  address; nothing else is sent until its owner presses **Confirm** on the
  page it links to (48 hours; opening the link alone confirms nothing, so a
  mail scanner can't). The answer is the same whether or not a message went,
  and asking again within 10 minutes sends nothing more. The address then
  appears on the load as an email link with `signedUpFrom` set and
  `confirmed: true`, and gets updates like any other email link. Unconfirmed
  sign-ups are deleted a day after their code expires.
- **Webhook**: `POST /v1/tracking/{token}/webhooks` `{url, types?,
  positionMinutes?}` (or the page form). The answer shows the signing secret
  once (an `Idempotency-Key` is refused). The webhook starts `pending`; the
  `tracking.verify` job (delivery lane) POSTs it a signed
  `{"type": "tracking.verify", "challenge": "..."}`, and it becomes `active`
  only when it answers a 2xx with the challenge in its body. The check is
  tried 4 times over about half an hour; a webhook that never passes is
  removed. It carries updates for that one load only, signed and shaped like
  a customer webhook, and appears under `webhooks` on the load.

Limits: 10 email addresses and 2 webhooks per shared link, only while the
link is active (a paused load answers 409 `link-paused`); 5 sign-ups at once
and 10 an hour per client network (`tracking-signup`); a sign-up posted from a
page on another site is refused (403). Revoking the shared link revokes every
email link and deletes every webhook signed up from it. The office can also
revoke one sign-up's link, or remove one webhook with
`DELETE /v1/loads/{id}/tracking/webhooks/{webhookId}`.

The page offers email only when the company can send email, and webhooks only
when `WEBHOOKS` is on.

## How long a link lasts

A link stops working, and answers 410, when the first of these happens:

| Event | Setting |
| --- | --- |
| revoked by the office | |
| the load is cancelled | |
| days after the load's final delivery | `TRACKING_EXPIRE_AFTER_DELIVERY_DAYS` (default 7, 0 to 90) |
| days after the link was made | `TRACKING_MAX_DAYS` (default 60, 1 to 365) |

Both are environment variables for the instance's value, and tenant tunables
a company may override:

```bash
olliefms --tenant acme tenant settings set TRACKING_EXPIRE_AFTER_DELIVERY_DAYS 3
olliefms --tenant acme tenant settings unset TRACKING_EXPIRE_AFTER_DELIVERY_DAYS
# or, by the company's owner: PATCH /v1/settings/fleet
```

## Limits and abuse

The page and the JSON are limited per client network (a burst of 30, then 60 a
minute), and requests for unknown, revoked or expired links are charged to a
second bucket (a burst of 10, then 30 a minute) that refuses the network once
empty, so guessing tokens is slow on top of the 256 random bits each holds.
The limits follow `RATE_LIMIT`, `RATE_LIMIT_STORE` and `TRUSTED_PROXIES` like
the others (README, "Per-network limits"). Opens are counted on the link
(`openCount`, `lastOpenedAt`), at most once a minute.

## Deploying

- Migration 0049 adds `customer_tracking`, `customer_tracking_contact`,
  `load_tracking` and `tracking_link`, all with row-level security. Nothing
  else changes for existing loads: they have no links and tracking off.
- Migration 0051 lets a tracking link and a tracking webhook record the link
  they were signed up from, adds confirmation fields to `tracking_link`, a
  `load_id` and `pending` status to `tracking_webhook`, and the
  `tracking.confirm` email purpose. The reverse proxy must pass POSTs to
  `/track/*` (the page's forms) as it does GETs.
- Migration 0050 adds `tracking_snapshot`, `tracking_update`,
  `tracking_webhook` and `tracking_webhook_delivery` (row-level security) and
  update preferences on `tracking_link`. The `tracking.tick` job is queued at
  boot; on its first run in a tenant it starts at the journal's head, so no
  history is pushed after an upgrade.
- The page is served on each tenant's base URL, so the reverse proxy must pass
  `/track/*` through to the server as it does `/v1/*` and `/brand/*`.
- Egress: tracking webhooks POST to the URLs customers give, from the server,
  like the notification webhooks. A firewall that blocks outbound HTTPS blocks
  them (their log shows the error); `WEBHOOKS=off` turns them off. Email uses
  the email settings ([email-and-branding.md](email-and-branding.md)).
- Place names need no migration and no setting. After the upgrade
  `position.near` appears in `tracking.v1` and in webhook bodies; a receiver
  that refuses unknown fields must be told.
- No new environment variables: pushed updates use the webhook and email
  settings already there.
- Multiple instances need nothing extra; use `RATE_LIMIT_STORE=postgres` to
  share the limits.

## Looking into a link

- `GET /v1/loads/{id}/tracking` shows each link's `state`, `expiresAt`,
  `openCount`, `lastOpenedAt`, `lastSentAt` and `unsubscribedAt`.
- A customer says the page shows no truck: the load must be on a dispatched
  trip that has not departed its final stop, and the truck (or, without one,
  the driver) must have reported a position in the last two hours.
- A customer lost a link: copy its URL again from the load, or add a new one.
- Someone who should no longer see a load: revoke their link, or switch the
  load's tracking off to pause every link at once.
- A customer's system gets nothing: check the webhook's `status` and
  `disabledReason` and its delivery log (`lastStatusCode`, `lastError`), and
  that the load's tracking is on. Switch it on again once their receiver
  works.
- A page sign-up says it never got the confirmation: look for its
  `tracking.confirm` message in `email_message` (suppressed, failed?). It can
  sign up again after 10 minutes for a new one.
- A signed-up webhook stays `pending`: its `disabledReason` says why the check
  failed; the receiver must answer the `tracking.verify` POST with a 2xx whose
  body contains the challenge.
- A recipient gets no email updates: the link must be an active email link
  that has not unsubscribed, the types it chose must include the update, and
  the tenant's email must be working (`email_message` shows each one queued
  with purpose `tracking.update`).
