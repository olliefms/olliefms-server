# Tips drivers leave about stops

For whoever administers an olliefms server and for the office. The API is in
`src/llms.txt` and `openapi.json`, the rules are in `docs/STATE_MACHINES.md`
(section 53), and the decisions are in
[design/stop-tips.md](../design/stop-tips.md).

## Upgrading

Migration 0087 (`0087_facility_tips`) adds two empty tables, `facility_tip` and
`facility_tip_vote`, a link from documents to tips, and the empty column
`facility.moved_at`. It rebuilds one unique index and one check on
`document_link`, which blocks document uploads for the moment that takes. There
is no new setting, scope or job. Truck devices need no new enrolment, and an
external identity provider needs no change.

It is on for everyone who can read and write their own stops. There is no switch
to turn it off.

## Who can do what

| Who | Needs | Can |
| --- | --- | --- |
| A driver, or a truck's tablet, on its own trip | `stops:read:self` | read the tips of every place the trip goes to, but not who left them |
| | `stops:write:self` | leave a tip, confirm one or say it is out of date; reword or withdraw their own for 24 hours, until the office checks it |
| The office, reading | `facilities:read` (every office role: owner, fleet manager, dispatcher, billing, safety) | read every tip, hidden ones too, with who left it, who voted and what they noted |
| The office | `facilities:write` (owner, fleet manager, dispatcher) | leave tips, correct, check, hide and restore any |

A driver can leave a tip once the trip is dispatched and until 30 days after the
stop, unless the trip skipped it. Tips stay inside the company and are never on a
broker's tracking page.

## What a tip's status means

| Status | When |
| --- | --- |
| `current` | nobody doubts it |
| `disputed` | one person reported it, another tip answers differently, or the facility's address changed since |
| `outdated` | two people since it was last confirmed say it is no longer so, or its author does while nobody else has confirmed or checked it |

Drivers see all three, with the date someone last confirmed it. Only hiding a tip
takes it from them. A `hazard` is never outdated by votes: hide it once the
danger is gone.

## What the office does

Two notifications come of it
([notifications](notifications-and-webhooks.md)): `facility_tip.review` to the
office, for a new hazard, a tip someone reported and answers that
disagree; and `facility_tip.hazard` to the drivers of other trips on the way there. A tablet gets no
notifications: it shows the hazard first when it reads the trip's tips.

`GET /v1/facility-tips?needsReview=true` lists what waits. For each one,
`PATCH /v1/facility-tips/{id}`:

- `{"checked": true}`: it is right. Earlier reports no longer count.
- a corrected `topic`, `answer`, `text` or `place`: this checks it too.
- `{"hidden": true, "hiddenReason": "..."}`: drivers no longer see it or its
  photos. `{"hidden": false}` brings it back.

Hide a tip that names or insults a person. Every driver sent there reads it.
Nothing is ever deleted, and a facility with tips can be archived but not deleted.

## Inspecting

Set the tenant first, as for every table ([tenancy](tenancy.md)).

```sql
-- Tips a facility has, newest first
select topic, answer, text, checked_at, hidden_reason, created_at
  from facility_tip where facility_id = '...' order by id desc;
-- What people said of one
select verdict, note, driver_id, at from facility_tip_vote where tip_id = '...' order by at;
```
