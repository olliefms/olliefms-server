# Fleets and the company's time zone

For a company's administrators and for the server's operator. Why it works this way:
[../design/fleets.md](../design/fleets.md).

## Terminal or fleet?

| | Answers | Example |
| --- | --- | --- |
| Terminal | Where is home? | Dallas yard: an address and a time zone |
| Fleet | Who do they run with? | Over the road, Regional, one customer's dedicated trucks |

A small company needs one terminal and no fleet. Don't add a second terminal only to tell two
groups at one yard apart: that is what fleets are for. How drivers are paid is a third
thing, a pay plan ([pay-plans.md](pay-plans.md)): a fleet may name one for its drivers (`payPlanId`), and otherwise changes
nobody's pay.

## Using fleets

Fleets use the terminal scopes, so no role changes: whoever holds `terminals:read` sees them, and
owners and fleet managers (`terminals:write`) create, rename and archive them. Putting a
driver in one needs `drivers:write`, and a truck or trailer `assets:write`, which dispatchers and
safety have too.

1. Create it: `POST /v1/fleets` with a `name`.
2. Fill it: `POST /v1/fleets/{id}/members` with `driverIds`, `truckIds` and `trailerIds`, up to 200
   of each at a time. Everyone named moves, or nobody does. Or set `fleetId` on one record.
3. Narrow a list to it: `fleetId` on `/v1/drivers`, `/v1/trucks`, `/v1/trailers` and `/v1/trips`.

- Each driver, truck and trailer is in one fleet at most. Moving it to another takes it out of the first.
- A driver's fleet and their truck's fleet are set apart, and nothing makes them agree.
- Trips are listed by who is in the fleet **now**. A driver who moves takes their old trips along.
- Putting a driver in a fleet that pays by another plan changes their pay, so it needs `pay:write` as well.
- To close a fleet, move its members out first (else 409 `fleet-in-use`), then archive it.
  Archived drivers and units may stay in it; restoring one then needs another `fleetId`, or null.

## The company's time zone

Some days belong to no one place: the default invoice date, quarters for fuel tax, the time of
the daily reminders (06:00), the day a driver's employment ends. They are counted in the company's time zone:

1. the one set with `PUT /v1/settings/time-zone` (`{"timeZone": "America/Chicago"}`, `terminals:write`);
2. else the default terminal's;
3. else UTC.

`GET` on the same address says which of the three is in use (`source`). `null` clears it.

A driver's own days still follow their terminal, and a stop its facility. Set the company's zone when the main
terminal isn't where the office is, or when there is no terminal. **Changing it, or the default
terminal while it isn't set, moves work done near midnight to another day**, so do it between quarters and not just
before a close:

- New dates and the daily reminders follow the new zone at once.
- Reports worked out when you open them (miles by month, aging as of a day) regroup past work too.
- Fuel tax miles already counted keep their old days. Count the open quarter again with
  `POST /v1/ifta/distance/recompute` ([ifta.md](ifta.md)), or a little may be counted twice or missed where the old
  and new days meet.
- Invoices, approved statements and closed months keep their dates.

## Upgrading

Migration 0111 adds the `fleet` table and an empty `fleet_id` on drivers, trucks and trailers. Nothing existing
changes, no environment variable is added, and every company goes on with its default terminal's time zone until it
sets its own. The time zone is kept in the tenant setting `company.time_zone`. While an older server still runs beside
the new one, it doesn't know that setting and goes by the default terminal, so set it once the upgrade is over.

The same release fixes clearing the company's pay schedule (`PUT /v1/settings/pay-schedule` with null), which failed
with 500.
