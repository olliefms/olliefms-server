# Lists by page number: decisions

A record of what was chosen for `total` and `offset` on the API's lists
(2026-12-26) and why.

The lists answered a page and a cursor to the next one. That suits a program
that reads everything, but a person looking at a list wants to know how long it
is, go to page 7, and go back. The office app could only offer "Show more".

- **LP1. Two optional query parameters.** `total=true` adds `total` to the
  answer: how many records match the same filters on all pages together.
  `offset` skips that many records, in the list's own order. Page 7 of 50 is
  `limit=50&offset=300&total=true`. Without them a list answers exactly as
  before.
- **LP2. The cursor stays, and stays the way to read everything.** Records
  added or removed while someone pages by number move the ones after them, so
  one can be seen twice or missed; a cursor never does that. The page and its
  total are read one after the other, so a write between them can leave the
  total one off. A page opened by
  its number also answers `nextCursor`, so a program can go on from there.
- **LP3. `cursor` and `offset` together are refused** (400 `validation`): both
  say where to start.
- **LP4. Counting is asked for.** A count reads every matching record, a page
  only its own, so a caller that doesn't need the number doesn't pay for it.
- **LP5. The total is the caller's.** It counts what the caller would see by
  reading every page: own records only for a `:self` scope, nothing where the
  list would be empty. `countOf` (`src/http/pagination.ts`) is given the same
  conditions as the page, all but the cursor.
- **LP6. Every list that can be counted has both**, not only those the office
  app shows today. A list's query extends `listParamsSchema` and its answer is
  `pageSchema`; `test/unit/list-pages.test.ts` fails for a list that has one
  without the other.
- **LP7. Five lists can't, and use `cursorParamsSchema`**: events (cut down to
  the caller while they are read), an account's ledger (its balance runs on
  from page to page), suggested bank matches and facility tips (worked out
  while they are read) and positions (a track of points). They ignore both
  parameters, as every unknown one is, so a client can tell by the missing
  `total`. The same goes for an older server.

## What it costs

Measured on 200,000 trips and 200,000 loads, all open (400,000 stops of each,
row-level security on, pages of 50):

| List | Page only | Page and total |
| --- | --- | --- |
| All trips / all loads | 16 / 19 ms | 90 / 70 ms |
| Trips in a week / in two years | 0.06 / 0.4 s | 0.3 / 1.4 s |
| Loads in a week / in two years | 2.8 / 0.6 s | 5.8 / 1.7 s |
| Text search, trips / loads | 0.4 / 0.3 s | 1.2 / 0.8 s |

Page 3,001 by `offset` took 0.13 s for trips and 0.15 s for loads. So a page with its count
takes two to six times as long as the page alone.
A client that pages through an unchanged filter can keep the total it has.

## Compared with other products

From their public API references on 2026-12-26:

- [Samsara](https://developers.samsara.com/docs/pagination) documents cursors
  only: whether there is a next page, no total and no page numbers.
- [Fleetio](https://developer.fleetio.com/docs/overview/pagination) had page
  numbers with an exact total; its newer lists have cursors with an estimate
  of what is left, capped at about 500, and no way to jump.
- [Alvys](https://docs.alvys.com/reference/loads/search-loads) takes a page
  number and always answers a total; its reference shows no cursor.

Where this is better: one list serves both. A person jumps to any page and sees
the exact count, a program reads on by a cursor that never repeats or skips a
record, and nobody pays for a count they didn't ask for.

Sorting by a column is in [list-sorting.md](list-sorting.md).
