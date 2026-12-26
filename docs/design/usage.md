# What each company costs to serve

Asked for by Jim on 2026-12-26: "storage usage, database usage, map usage, etc.. things that actually cost us
money or could cost money", by customer. Code: `src/usage/`. For the operator:
[Who is expensive to serve](../operations/operator-access.md#who-is-expensive-to-serve).

| | Decision | Why |
| --- | --- | --- |
| US1 | One number for a company, a day and a kind, in `tenant_usage` | A year of eight kinds is 3,000 small rows a company. No log of requests, and nothing about a person |
| US2 | Counted in memory, added every minute and as the server stops | A write for each request would cost more than what it counts. A killed server loses a minute, so it is never for charging |
| US3 | Counted where the cost arises: `askService` for routes, `getJson` for addresses, the send job for email, the connection for bytes | A new caller of the same service is counted without being told to |
| US4 | Failed requests to a service count | They use up its allowance as well |
| US5 | Bytes are what was handed to the connection | Headers, live updates and long downloads cost the same as the rest, and nothing has to be read twice |
| US6 | Time until the answer begins, not processor time | Node can't tell one request's processor time from another's. As a share of the whole it says who keeps the server busy |
| US7 | The database is shared out by the size of rows as stored | Postgres knows a table's size, not a company's. Counting rows alone would make a PDF weigh as much as a check call. The parts add up to the whole, with indexes and free space |
| US8 | Measured once a day, a restart or not, in the `import` lane | It reads every table once. Behind it waits an import from v2 at most, which takes minutes itself |
| US9 | No prices here | They are the operator's own, and change |
| US10 | The routing service's own word on its allowance is kept as well | A key can be used elsewhere too, and then our count is too low |
| US11 | What a deleted company used is added to a sum without its name (`usage_total`) | Visitors' demos live for days. With their rows gone, last month would look cheaper than it was, and nobody's share would be right |

**Better than what others offer.** Commercial fleet systems show a customer its own plan limits at best. Here the
operator of a shared server sees for each company what drives the bill, down to its part of the database.

**Not counted:** web push and webhooks (free, and small), reads and writes of stored files (a cent for thousands), an
export from v2 that waits to be imported (gone within days), and
the apps' own files where another server gives them out. No AI or text-reading service is used.
