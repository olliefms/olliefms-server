# Lists sorted by a column: decisions

A record of what was chosen for `sort` on the API's lists (2026-12-26) and
why. Page numbers are in [list-pages.md](list-pages.md).

Lists went by the age of their records. A person looking for truck 9, or for
the license that runs out next, wants to click a column's heading. The office
app can't sort by itself what it reads a page at a time.

- **LS1. One parameter.** `sort=unitNumber`, and `sort=-unitNumber` the other
  way round. One field at a time, as with a click on a heading.
- **LS2. Text sorts as people read it.** Capitals make no difference, and every
  run of digits counts as a number: 9, 10, A2, a10. It holds for unit and load
  numbers and for names alike. A run of more than 20 digits counts by its last
  20.
- **LS3. A record without a value comes last, both ways.** Someone who sorts by
  due date wants dates, not a page of blanks. A draft statement has no stored
  net pay, so drafts come last there.
- **LS4. Equal ones go oldest first.** The order is then whole: no record can
  be on two pages, or on none.
- **LS5. Cursors work as before.** A sorted page's cursor holds the last
  record's place in the order, so a program can read a sorted list to its end.
  The value in it is one the caller was shown on that page or could have
  asked for. A cursor from another order is refused (400 `invalid-cursor`).
- **LS6. Nobody sorts by what they are not shown.** An order tells what it is
  made from. `rateTotal` and `balance` need `rates:read`, a trip's `start` and
  `end` its stops, and with `loads:read:self` only `loadNumber` is left. All
  else is a 403, never a quiet change to another order.
- **LS7. The answer repeats `sort`.** An older server ignores the parameter,
  as every unknown one, and a client can tell by the missing field.
- **LS8. `sort` replaces `order`** on trips and loads.
- **LS9. Ten lists have it:** trucks, trailers, drivers, customers,
  facilities, loads, trips, invoices, settlements and inspections. The fields
  are in each store's `..._SORTS` and its route's `sortParam`;
  Documents were added on 2026-12-30 ([document-lists.md](document-lists.md)).
  `test/integration/list-sorting.test.ts` tries every one the API names.
- **LS10. Customers don't sort by what they owe.** That is added up from
  invoices and loads for each customer shown; sorting would add it up for all
  of them on every page. The receivables aging report already answers it.
- **LS11. A dropped trailer names its place.** `droppedFacility` (id, name,
  city, state) stands beside `droppedFacilityId`, for callers with
  `facilities:read`, so a list needn't read each facility.

## What it costs

No index serves these orders: the page is picked from every record the filters
leave. Measured on 200,000 open loads (400,000 stops) and as many trips,
row-level security on, pages of 50:

| Order | First page | Page 3,001 by offset | Next page by cursor |
| --- | --- | --- | --- |
| Load number | 1.3 s | 3.0 s | 2.1 s |
| Customer's name | 0.3 s | 0.6 s | 0.3 s |
| First appointment | 1.6 s | 3.1 s | 2.1 s |
| Last appointment | 1.6 s | 2.6 s | 2.1 s |
| Rate | 1.4 s | 2.3 s | 2.3 s |
| Trip number | 1.3 s | 1.6 s | 1.7 s |
| Trip start | 1.4 s | 2.2 s | 2.1 s |
| Trip end | 1.3 s | 2.5 s | 2.3 s |

Time goes with the number of records that match, so a list filtered to open
work, or a company with a few thousand records, takes a small part of that. An index
for each order would slow every write for a list few sort; add one when a
company needs it.

## Compared with other products

From their public API references on 2026-12-26:

- [Samsara](https://developers.samsara.com/reference/listvehicles) lists
  vehicles with filters and a cursor, and no order to choose.
- [Fleetio](https://developer.fleetio.com/docs/overview/filtering-and-sorting)
  takes `sort[created_at]=asc` on its newer lists and answers `sorted_by`. Its
  guide doesn't say where blanks go or how numbers in text sort.
- [Alvys](https://docs.alvys.com/reference/loads/search-loads) searches loads
  by page number and has no order to choose.

Like Fleetio, the answer says which sort was applied. Where this is better:
unit 9 comes before unit 10, blanks never crowd out the dates, one sort works
by page number and by cursor, and an order never gives away a value the caller
may not see.
