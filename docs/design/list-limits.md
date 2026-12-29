# Limits on reading lists: decisions

A record of what was chosen to keep one company's long lists from holding up
the others on a shared server (2026-12-29) and why.

An instance has 10 database connections. A sorted page over 200,000 records
takes 1 to 3 seconds and a counted week of loads up to 6
([list-pages.md](list-pages.md), [list-sorting.md](list-sorting.md)), so ten
such requests from one company made everybody else on the instance wait.

- **LL1. One query of a list runs 10 seconds at most**
  (`LIST_TIMEOUT_SECONDS`). Postgres stops it itself (`statement_timeout`), so
  the connection is free again at once. The limit holds for each query: a page
  and its total are two.
- **LL2. A company reads 4 lists at once on an instance** (`LISTS_AT_ONCE`);
  more wait their turn, first come, first served. The time limit alone would
  not do: ten lists of 6 seconds are all under it. Ordinary lists take
  milliseconds, so nobody notices the turns. A list that waited 8 seconds is
  answered 429 with `Retry-After`, and one whose caller left gives up its
  place. Waiting, a page and its total stay under 30 seconds together, when
  our SDK would give up and ask again.
- **LL3. A stopped list is a 422 `list-too-slow`** that says what to do:
  filter, shorten the span, leave out `total` or `sort`. Not a 503 or 504,
  which our own SDK and many others send again by themselves, making it worse.
- **LL4. Lists only.** They are the GET routes that take a `cursor`, found in
  the API document, so a new list and a module's list are limited without
  anybody remembering to. A one-company server has the same limits, and can
  raise or turn them off. Single records, reports, writes, exports, imports,
  migrations and jobs keep the database's own setting.
  One report is limited as a list is, because everybody's home page reads it:
  the company's figures ([performance.md](performance.md), HP11). Such a route is
  named in `HEAVY` in `src/http/listLimits.ts`.
- **LL5. The pool sets the limit** when it hands out a connection, as it sets
  the tenant, and puts the database's own setting back when the next holder has
  none (`src/db/timeLimit.ts`). No store function passes it along, and no
  connection carries it to the next request. The three lists that also save
  or lock something small (notifications, webhooks, sign-in clients) are
  limited with it: one short transaction, all or nothing. Work a list starts
  but shares with others, such as trip plans, is not limited.
- **LL6. `offset` has no maximum.** Skipping costs at most what sorting the
  whole list does, and the time limit covers both.

What this doesn't do: a caller without the scope for a list waits its turn
before the 403, a turn is for the company and not the person, and several companies reading long lists at the same moment
can still fill an instance, for as long as the limit. More instances, or a
separate pool for lists, would be next.

## Compared with other products

From their public API references on 2026-12-28 and 29:

- [Samsara](https://developers.samsara.com/docs/rate-limits) limits requests
  per second, for each token (150) and organization (200), and some endpoints
  more strictly. One over the limit is a 429 with `Retry-After`.
- [Fleetio](https://developer.fleetio.com/docs/overview/rate-limiting) limits
  requests for each account by its plan, with the same answer.

Neither page mentions how long a query may run or how many run at once. Where
this is better: a limit on requests per second stops quick, harmless reads and
lets a few heavy ones through. This one goes by the time lists really take, so
a client that reads ordinary lists one after another is never refused, and one
that asks too much is told what to change.
