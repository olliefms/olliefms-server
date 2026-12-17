# Broker tracking

R26 lets a carrier share a load's progress with its customer (a broker or
shipper) through **tracking links**: a public page, `/track/{token}`, and the
same as JSON, `/v1/tracking/{token}`, on the company's own address. Pushed
updates by webhook and email come in a later release. Decisions: issue #49;
state machine: [STATE_MACHINES.md section 37](../STATE_MACHINES.md).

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
  0.01 degree (about 1 km) unless the load's **precise** switch is on.

Never the driver, the truck or trailer, rates, documents, notes, special
instructions or check calls. The page has no script, refreshes itself every
minute, and is sent with `Cache-Control: no-store`, `X-Robots-Tag: noindex`,
`Referrer-Policy: no-referrer` and a Content-Security-Policy that allows only
its own stylesheet and images from the same host.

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
- The page is served on each tenant's base URL, so the reverse proxy must pass
  `/track/*` through to the server as it does `/v1/*` and `/brand/*`.
- No new egress: tracking calls no outside service. Emailing a link uses the
  email settings ([email-and-branding.md](email-and-branding.md)).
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
