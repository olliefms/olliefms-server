# How the company did: decisions

A record of what was chosen for `GET /v1/performance` (2026-12-29) and why. The
owner asked for a home page in the office app that shows everything needing
attention and, for those allowed, how the company and its fleet are doing. The
first half is [the needs-attention list](../operations/attention.md); this is
the second.

- **HP1. One read for the whole page.** Trips, miles, on-time stops, revenue
  and spending come in one answer, with the same number of days before beside
  them and a series for a chart, so every number on a page is of the same
  moment and the same days.
- **HP2. Worked out when asked, stored nowhere.** A corrected mile or rate
  shows at once, and there is no nightly job to wait for or to go wrong.
- **HP3. Whole days, up to yesterday, unless asked otherwise.** A day still
  running makes any period look worse than the one before. 28 days hold
  each weekday four times on both sides. Days are the company's own, by its
  time zone.
- **HP4. A series is counted back from the last day**, so the latest part is
  always whole; only the oldest can be shorter.
- **HP5. Each record counts once, on one day.** A trip and its miles on the day
  it was delivered. A stop on the day the truck arrived. A load's revenue on
  the day the load was delivered, invoiced or not: when work was done, not when
  somebody got to the paperwork. An administrative load's and a TONU's on the
  day of its invoice, or without one the day it was entered or cancelled. An
  invoiced load with no delivery recorded, such as one moved from v2 without its
  trip, counts on its invoice's day: it was plainly earned. Of a TONU not yet
  invoiced only the fee counts, as in the books, since the lines booked stay on
  the load until the fee takes their place.
- **HP6. What is missing is counted, not hidden.** `loadsWithoutRevenue` and
  `tripsWithoutMiles` say how many records a figure lacks, because an average
  over half the loads is worse than none. A trip lacking either its loaded or
  its empty miles is one without miles, as for bonuses.
- **HP7. On time is by the end of the appointment and the stop's
  [grace](arrival-grace.md), to the minute**, with pickups and deliveries apart.
  A bonus program may allow more (15 minutes when it doesn't say), so a truck in
  at 8:04 for 8:00 can be late here and on time for the driver's bonus. A stop
  with no booked time, or whose arrival nobody saw (AG10), is not counted. Excuses given for a bonus don't change it: the customer
  still waited.
- **HP8. Spending is approved expenses the company carries.** What is charged
  back to a driver is left out. Driver pay is not an expense and is not in it,
  so no profit is shown here: the books have that, with pay and accruals
  (`accounting`).
- **HP9. Scopes of the records decide, no new one.** Each group of figures
  needs what reading its records needs: `trips:read` and `stops:read`;
  `assets:read` too by truck; `loads:read` and `rates:read` for revenue;
  `expenses:read` for spending. Whoever may read every record could add them
  up already. The `:self` scopes give nothing, since each figure is about the
  whole company.
- **HP10. Every truck is listed**, those that did nothing included: an idle
  truck is what an owner most wants to see, and a list of the busy ones hides
  it. Customers are the ten with the most revenue.
- **HP11. Limited as a list is** ([list-limits.md](list-limits.md)): each query
  in time, and how many a company runs at once, because many people open their
  home page at the same hour. At most 366 days and 100 parts.
- **HP12. What a figure lacks can be put right from the needs-attention list.** A
  load with no charges was there already (`load_rate_missing`). A delivered trip
  with no miles now is too (`trip_miles_missing`), as far back as the office
  app's figures reach, unless an approved pay statement counts it, since its
  miles can't change then. The owner asked for it: a warning beside the figures
  said that something was missing and led nowhere.

## What it costs

Measured on 100,000 trips and loads, about 960 a day, with row-level security
on: 0.9 s for 28 days (and the 28 before), 1.6 s for 91 days and for a
year. Without revenue 0.2 to 0.4 s. A fleet of 50 trucks has a small part of
that.

## Compared with other products

From their public pages on 2026-12-29:

- [Fleetio](https://fleetio.helpjuice.com/en_US/dashboard-overview) opens on a
  dashboard of widgets about vehicles, service, repairs and costs, which people
  can move and filter. Costs show only to those with the permission, and totals
  differ by what a person may see. It knows no loads, revenue or appointments.
- [Samsara](https://samsara.com/blog/introducing-the-operations-overview-dashboard)
  has an operations overview of equipment metrics that can be colored, sorted
  and filtered, each leading to its history.
- [Alvys](https://docs.alvys.com/help/insights/alvys-insights-getting-started)
  answers questions about its data in plain English, such as revenue by lane or
  on-time trends, for those with a permission and while the company's AI
  credits last.

Taken from them: figures cut to what the person may see, and each leading to
its records. Better here: the work, the money and the service to customers are
in one answer for the same days; it says how many records each figure is
missing; and it is part of the open core, with no credits to run out.

Not built: moving and hiding cards, targets, figures by driver, lane or fleet,
and fuel economy.
