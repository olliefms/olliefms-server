# How the company did

The admin and deployer guide to `GET /v1/performance`: the figures on the
office app's home page. There is nothing to turn on, no setting and no
migration. The reasons are in [design/performance.md](../design/performance.md).

## Who sees what

| Figures | Needs | Built-in roles |
| --- | --- | --- |
| Trips, miles, on-time stops | `trips:read`, `stops:read` | owner, fleet manager, dispatcher, billing |
| The same by truck | also `assets:read` | owner, fleet manager, dispatcher |
| Revenue, and by customer | `loads:read`, `rates:read` | owner, fleet manager, dispatcher, billing |
| Spending | `expenses:read` | owner, fleet manager, dispatcher, billing |

To keep the company's revenue from somebody, give them scopes without
`rates:read`; they then don't see what a load pays either. Drivers and truck
tablets get nothing here. With an external identity provider, the scopes in its
tokens decide the same way.

Spending is left out while the company has expenses switched off.

## What a figure counts

- **Trips and miles**: trips delivered in those days and not cancelled, by the
  day of delivery. `tripsWithoutMiles` are those
  lacking their loaded or their empty miles. The needs-attention list has them
  as `trip_miles_missing` ([attention.md](attention.md)).
- **On time**: stops of loads the truck arrived at in those days, by the end of
  the appointment and [the grace](loads-and-customers.md#customers-with-loose-appointments)
  of the customer, load or stop. Those with no booked time are left out, and
  those arrived at and left at the very same moment: mostly moved
  from v2, which often knew only when the truck left. A figure that looks too low often
  means a customer whose appointments are loose: give it a grace, and past days are right
  at once.
- **Revenue**: all revenue lines of the loads delivered in those days, invoiced
  or not. A canceled load counts only as a TONU, with only its fee until it is
  invoiced. An invoiced load with no delivery recorded counts on the invoice's
  day. `loadsWithoutRevenue` have no line (or fee) yet: enter it and the figure is
  right at once.
- **Spending**: approved expenses the company carries, by the day they were
  incurred. What waits for review, is charged to a driver, or is driver pay is
  not in it.

It differs from the income in the books, which goes by invoices, accruals and
adjustments ([accounting.md](accounting.md)).

Days are those of the company's time zone. Left out, `from` and `to` are the
last 28 whole days.

## Load on the server

Each call adds the records up again, in about a second for a fleet delivering
a thousand loads a day and much faster for smaller ones. An app should keep an answer for
some minutes. The limits of lists hold here too ([list limits](../design/list-limits.md)):
a query that takes longer than `LIST_TIMEOUT_SECONDS` is answered 422
`list-too-slow`, and a company reading many at once waits its turn.
