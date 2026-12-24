# A demo company

For whoever runs a server and has to let someone try the tablet app
(OllieFMS Cab) with no truck and nobody to help: Google Play's reviewers, a trade
show, a prospect. A demo company has made-up trucks, crews and trips, and a pairing
code that works for up to a year and any number of times. It can also be the front door
to [demos that visitors start themselves](#demos-that-visitors-start-themselves), for the office and driver apps. The decisions are in [../design/demo-company.md](../design/demo-company.md).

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
content > App access**. The code doesn't open the office or driver apps; for those, give the
address of the [front door](#demos-that-visitors-start-themselves).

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

## Demos that visitors start themselves

With `DEMO_VISITOR_URL` set, the sign-in page of a demo company (made as above) offers three buttons: **Owner**, **Dispatcher** and
**Driver**. A press gives the visitor a company of their own, with twelve trucks at work, six weeks of invoices and
expenses, and no password. They can change anything in it, add trucks and pair a real tablet from the office app. People with an account in the front door
itself sign in under *Sign in with an account*. The page to link to from a website is
`https://demo.example.com/idp/demo`.

| Variable | |
| --- | --- |
| `DEMO_VISITOR_URL` | Where visitors' companies are, such as `https://{tenant}.example.com`. Unset: there are none. Needs a tenancy module and the built-in sign-in, else the server doesn't start |
| `DEMO_VISITORS_MAX` | How many there may be at a time, 1 to 500. Default 40 |
| `DEMO_PRIVACY_URL` | Your privacy policy, an https address. The pages with the three buttons link to it. Unset: no link. Strangers use these pages, many of them sent by an app store, so set it on a public server |

Visitors are led to the apps at `OFFICE_APP_URL` and `DRIVER_APP_URL` ([settings](../../.env.example)), such as `https://{tenant}.driver.example.com/sign-in`: with `{tenant}` or `{base_url}` in them, and `/sign-in`, where the apps start the sign-in at once and let the visitor change from one role to another. Unset, it is `/sign-in` at the demo's own address.

`{tenant}` is the company's slug, `demo-` and twelve random characters. So the name server, the certificate, the tenancy module,
`CORS_ORIGINS` and `IDP_TENANT_CLIENTS_FILE` must take any slug, as they do when customers sign up by themselves
([tenancy](tenancy.md)). **Don't let a customer take a slug that starts with `demo-`.** Set the variables on every server process, and leave `JOBS` on for
at least one.

**When they end.** A day after it was last used, or seven days after it was made, a demo is deleted with everything in it. No
other company is ever deleted by the server. A visitor who comes back earlier to the front door, in the same browser, finds
the same demo. When all places are taken, the one unused for longest is ended early, but not within 30 minutes of its last use (10 minutes, if it was only
opened), and then one of a network that has more than three. If there is none, the visitor is asked to try later: raise `DEMO_VISITORS_MAX` if that happens.
One network has at most a fifth of the places, and at least four. That goes by the visitor's address, so set `TRUSTED_PROXIES` right: behind a proxy the server doesn't know, everyone is one network.

**What doesn't work in them.** Nothing is sent: emails show as sent in the app and go nowhere, and there are no pushes or webhooks. Accounts, connected programs, modules,
the company's name and the export can't be changed or used (403 `demo-blocked`). A demo holds 60 files and 40 MB (403
`demo-full`), none over 6 MB. The limits on requests are in [the rate limiter's design](../design/rate-limiter.md).

**What is kept about a visitor**, for your privacy policy: a cookie at the front door, for a week, that leads back to their demo. With the demo, and deleted
with it: what they put in (a paired tablet's positions too), their sessions, which may hold their internet address and browser, and a hash of their network's address. Your
database's backups and your proxy's logs keep theirs for as long as you set.

**What they cost.** Three are kept ready, each made anew when it has waited four hours, and each is a few MB in the database. The trucks of those in use move every 30 seconds, less often when many are in use: the job that moves them takes at most a quarter of the time, whatever `DEMO_VISITORS_MAX` is. The address of a demo is all anyone needs to look
into it, so the page asks visitors to put nothing real there.

**Switching them off.** Take `DEMO_VISITOR_URL` away and restart. Nobody can start or enter one then, and those there are end as above. In
`olliefms tenant list` they have slugs that start with `demo-`; there is nothing to do for them.

## Upgrading

**Upgrade every server first, then set `DEMO_VISITOR_URL`.** A server from before it, on the same database, knows nothing of
these limits: it would send a stranger's emails and webhooks for real. For the same reason, before going back to an older version, take `DEMO_VISITOR_URL` away, restart, and wait until
`olliefms tenant list` shows no slug that starts with `demo-`: up to seven days, or a day after the last visitor.

Migration 0101 adds five empty columns to `tenant` and two triggers. No company you have changes, and the server deletes no
company but visitors' demos.

Migration 0100 adds two empty tables and a column to `tenant`. No company you have
becomes a demo, it has no environment variables, and nothing else changes.
