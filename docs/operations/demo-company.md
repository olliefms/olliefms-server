# A demo company

For whoever runs a server and has to let someone try the tablet app
(OllieFMS Cab) with no truck and nobody to help: Google Play's reviewers, a trade
show, a prospect. A demo company has made-up trucks, crews and trips, and a pairing
code that works for up to a year and any number of times. The decisions are DM1 to
DM10 in [../design/demo-company.md](../design/demo-company.md).

It needs a server that serves several companies (a [tenancy module](tenancy.md)). On a
server with one company, that company is the real one and can't be a demo.

**Treat the code as public.** Whoever has it sees the demo's records and can write
to them as a truck's tablet does. Never put real records in a demo company.

## Setting one up

On the server's host:

```bash
olliefms tenant create demo --name "Demo Trucking" \
  --base-url https://demo.example.com --demo
olliefms --tenant demo demo code create
```

The second command prints the server's address and the code, once. The records are made as
tablets are paired, so the company is empty until then. Only the code's hash is stored. If your commands run where output is kept, such
as a cloud job's log, the code is in that log.

Whether a company is a demo is said when it is made and can't be changed: not by a
command, and not in the database. For a real company, make another.

Don't close the demo or set `JOBS=off` on every server: background jobs keep its trips
fresh.

## What to give the reviewer

The server's address and the code, and how to use them: *open the app, choose to type
the code, enter the server and the code*. In Google Play Console that is under **App
content > App access**. The code doesn't open the office or driver apps.

## The code

| Command (with `--tenant <slug>`) | What it does |
| --- | --- |
| `demo code create [--days N]` | A new code, for 1 to 365 days (365 when left out). The code before it stops, with its tablets |
| `demo code show` | Whether there is a code, until when it works, how often it was used and which trucks have a working tablet. Never the code |
| `demo code revoke` | The code stops at once, and so does every tablet it paired. Their records are archived |

Making and revoking a code write `demo code create` and `demo code revoke` to the
company's audit log, and each use a `device pair` with `demoCodeId`. **Put a reminder in your calendar to
make a new code before the old one ends**, and to change it in Play Console: the
server doesn't tell you.

When a code runs out, its tablets stop within a quarter of an hour.

**If the code gets out** and is misused, revoke it and make another.

## What a tablet sees

Each use of the code makes a truck (`DEMO-1`, `DEMO-2`, ...) with a driver, a trailer,
three places and a trip: San Jose to Sacramento and Sparks, picked up an hour ago, the next
stop in about five hours. Nobody else gets that truck, so nobody sees what somebody else
entered. While a tablet is in use, a trip that is over or late is replaced
within about 45 minutes of the last change to it. The permit book is empty.

Five tablets work at a time. The sixth takes the place of the one paired longest ago, which
then has to be paired again. The truck, driver, trailers and places of a tablet that
stopped are archived within a quarter of an hour or so; its past trips stay in the office's list.
Anyone with the code can push the others out by pairing five times, so make a separate demo company for
Google's reviewers if you hand out codes elsewhere too.

A code pairs at most 60 tablets in an hour and 200 in a day (then 429 `too-many-requests`, for
everyone who tries it), and one tablet may make 30 changes and 120 reads a minute and store about
1,000 positions an hour. These limits can't be set. If someone uses them up, make a new code: it
starts from nothing. All that is entered is kept, so look now and
then at how much there is, and make a new code if someone is filling it.

What tablets may do in the demo is set as for any company
([truck tablets](truck-tablets.md)). Leave `photos` off, or strangers can store files
on your server.

## Upgrading

Migration 0100 adds two empty tables and a column to `tenant`. No company you have
becomes a demo, there are no environment variables, and nothing else changes.
