# Pay plans

For a company's administrators and for the server's operator. Why it works this way:
[../design/pay-plans.md](../design/pay-plans.md).

A pay plan is how a group of drivers is paid: rates, pay schedule, per diem and minimum pay. "Company
drivers", "Owner-operators" and "Trainees" could be three, all at one yard.

| | Answers |
| --- | --- |
| Terminal | Where is home? |
| Fleet (optional, [fleets.md](fleets.md)) | Who do they run with? |
| Pay plan | How are they paid? |

## Who is on which plan

Each driver is on one: the plan on **their own** record, else **their fleet's**, else **the company's**. Rates set
on a driver, or on a trip, win over the plan's. `GET /v1/drivers/{id}/pay` shows how one driver is paid now and where
each part comes from; `GET /v1/drivers?payPlanId=` lists everyone a plan pays.

What a plan leaves out: a rate is then not set, while the pay schedule, per diem and minimum pay are the company's
([settlements.md](settlements.md), [per-diem.md](per-diem.md), [minimum-pay.md](minimum-pay.md)).

Reading plans needs `pay:read`, and changing them, or who is on one, `pay:write` (owners and fleet managers have both, and a preview needs both). The pay
schedule needs `driver-settlements:write` too. Someone without `pay:write` can't put a driver in a fleet that is paid
by another plan (403).

## Moving from terminals

A company that sets pay on its terminals goes on so until an administrator moves it:

1. Look first: `POST /v1/pay-plans/preview` with `{"fromTerminals": true}`. Every driver should come back with
   an empty `changed`.
2. `POST /v1/pay-plans/from-terminals`. Creating a first plan does the same.

- Terminals with the same pay settings share one plan, named after the first; the main terminal's is the
  company's plan. Rename them as you like.
- **Nobody's pay changes.** Every driver's is compared, and if one would differ nothing is moved (409).
- `withoutTerminal` names drivers who had no terminal. They had no rates but their own and still don't: choose a plan
  for them.
- The company's time zone is set to the main terminal's, unless it had its own.
- Trips already sent and approved statements aren't touched.
- Import from v2 first ([v2-migration.md](v2-migration.md)): it is refused once there are plans.

**It can't be taken back.** Do it once no older server runs any more. Going back to a server from before pay plans
would pay by the terminals as they were on that day.

An app from before plans still shows a terminal's pay, which is its plan's. It can change it while only that
terminal's drivers are on the plan; otherwise it gets 409 `pay-plans-in-use`. **Moving a driver to another terminal no
longer changes their pay.**

## Day to day

| To | Do |
| --- | --- |
| Make a plan | `POST /v1/pay-plans` `{"name": "Trainees", "copyFrom": "<plan>", "payRates": {"loadedRatePerMile": 0.45}}` |
| Put a driver on it | `PATCH /v1/drivers/{id}` `{"payPlanId": "<plan>"}`; null goes back to the fleet's or company's |
| Put a fleet on it | `PATCH /v1/fleets/{id}` `{"payPlanId": "<plan>"}` |
| Give a raise | `PATCH /v1/pay-plans/{id}` `{"payRates": {...}}` |
| Per diem, minimum pay | `PUT /v1/pay-plans/{id}/per-diem`, `PUT /v1/pay-plans/{id}/minimum-pay` |
| Make it the company's | `PATCH /v1/pay-plans/{id}` `{"isDefault": true}` |
| Stop using it | Put its drivers and fleets on another, then `{"archived": true}` |

**Try a change first.** `POST /v1/pay-plans/preview` takes the change (`driverIds` or `fleetId` with a
`payPlanId`, or a `planId` with new terms) and answers with each active driver whose pay would change, before
and after. Nothing is kept.

What a change reaches:

- **Rates:** trips sent from then on. A trip already sent keeps the rates, and the plan's name, it was sent with.
- **Pay schedule:** statements started after it.
- **Per diem:** a driver who comes on to it starts that day; one already on it keeps their first day. Days on no
  approved statement yet are paid as the new plan has it: **nothing, if it has no per diem**. Approve the last
  period's statement before taking a driver off per diem, for putting them back starts them anew.
- **Minimum pay:** every statement not yet approved. Approve the last period's before moving a driver to a plan with
  another minimum.

## Upgrading

Migration 0112 adds the `pay_plan` table and an empty `pay_plan_id` on drivers, fleets and terminals. No
environment variable is added and nobody's pay changes until a company moves.
