# Closed companies and the company's own copy: decisions

A record of what was chosen on 2026-12-23, and why. How to use it:
[taking the company's records out](../operations/company-export.md) for owners and
[closing a company](../operations/tenancy.md#closing-a-company) for the server's
operator. The rules are in docs/STATE_MACHINES.md section 35.

The owner's decisions (2026-12-23): there is no contract; a company that cancels
stays open until its prepaid time runs out, and its records are kept for a year
after that. People of a suspended, paused or cancelled company can still sign in and
export the company's data, and must re-activate the account, with billing on, to do
anything else.

Before this the only way to stop a company was `tenant suspend`, which shuts
everyone out, and there was no way to take everything out short of a database dump.

## What others do

Read on 2026-12-23:

| Product | After you leave or stop paying |
| --- | --- |
| [Samsara](https://www.samsara.com/legal/platform-terms-of-service) | Data can be exported during the term; after it, it may be deleted at once |
| [Motive](https://gomotive.com/terms-of-service/) | No obligation to keep customer data, and may delete any copies |
| [Rose Rocket](https://www.roserocket.com/terms) | Retrieval for 30 days after termination |
| [QuickBooks Online](https://quickbooks.intuit.com/learn-support/en-us/help-article/access-permissions/happens-quickbooks-online-data-cancel/L6qDpbE1B_US_en_US) | A year of read-only access after cancelling; after a declined card, no access to the data until it is paid |

QuickBooks is the best of them, and the year here is the same. **Where we go
further:** a company that has not paid can still take its records out; the export
is everything, the document files included, in one format to read and one to
import; it works any day and not only at the end; and the owner sees who
downloaded it.

## Closing

- **CC1. Closed is its own state, beside suspended.** A suspension stays the full
  lock-out, for abuse or a security problem, and wins over a closing. Lifting it
  leaves a closed company closed. One state with a flag would have made the wrong
  one easy to pick.
- **CC2. The moment is stored, not the state.** `closed_from` may be in the future,
  so billing sets the end of the paid time once, when someone cancels. Nothing has to
  run at that moment, and a billing service that is down then changes nothing.
- **CC3. Why and until when are for people to read.** The reason (`canceled`,
  `paused`, `unpaid`) and `records_kept_until` are shown to the owner. The server
  deletes nothing when that day comes (see "Not built").
- **CC4. A list of what is allowed, not of what is refused.** In a closed company a
  route answers 403 `company-closed` unless it is in `OPEN_WHEN_CLOSED`
  (`src/tenancy/closed.ts`), so a route added later is closed until someone decides
  otherwise. A test walks every route in the API document.
- **CC5. An owner can still cut someone off.** Besides the export and `GET /v1/me`, the
  list has disabling and signing out an account or an app, and resetting a password. A
  person who left must not keep a year's access to pay and licences. Nobody can be added,
  enabled again or given more access.
- **CC6. The refusal says so, in a way an app can act on.** It is sent after the CORS
  headers, so an app at its own address can read it. `GET /v1/me` has `company`:
  whether it is closed; since when and why, to who may export; and to an administrator
  `accountUrl`, where the account is switched back on.
- **CC7. Where to switch it back on is one server setting,** `ACCOUNT_URL`. Billing is
  not in the open core. The core only knows a link and a pair of calls
  (`PUT` and `DELETE .../closure`) for whoever does the billing.
- **CC8. What was under way is finished; nothing new starts.** Emails and webhooks
  already queued are sent, because holding them would send them up to a year later.
  Daily work (reminders, statements, compliance notices) skips the company. A module's
  jobs and events, and the daily report to a factor, wait.
- **CC9. Drivers and tablets are refused, and lose nothing.** A driver in the middle of a
  trip gets `company-closed` like everyone else. The closing is set ahead, so the
  owner can see it coming. A tablet keeps its pairing and works again after
  reopening. Apps should keep what they have queued to send, not drop it.
- **CC10. Broker links are gone, without a reason.** A tracking page answers as an ended
  link does: that a carrier has stopped paying is not its customer's business.
- **CC11. Old rows are kept.** What prunes positions, notifications, logs and emails by age
  leaves a closed or suspended company alone, so what it exports in month eleven is
  what it had on the day it closed.

## The export

- **EX1. The same export, open or closed.** A right that only works at the end is found
  broken at the end. An owner can keep a copy every month.
- **EX2. Two forms of the same records.** Spreadsheets for people, JSON lines with every
  value exact for a program. A cell that a spreadsheet would run as a formula gets a `'`
  in front, since drivers, customers and strangers typed some of them. The data files are
  not touched.
- **EX3. Every table, by a list a test checks.** `src/export/catalog.ts` names each table of
  company data as exported, with a line for the README, or as left out, with why.
  A new table fails the test until it is in one of the two.
- **EX4. No secret leaves.** Passwords, passkeys, keys, tokens, tracking links and the text of
  emails (it holds links) are left out. A webhook's address is cut to its host, since for
  Slack or Zapier the address is the key. One test looks for columns that sound like a
  secret; another downloads the export after real links and webhooks were sent, and looks
  for them in every byte.
- **EX5. Made while it is sent, never stored.** No archive of a whole company's pay and
  medical dates lies in a bucket waiting to leak, and there is no link to forward. The
  price is that a records download that breaks off starts again.
- **EX6. One moment.** The records are read in one database snapshot, after what waits to be
  posted to the books is posted, so an invoice and its journal entry agree. A change that
  can't be posted, or a very long queue, is counted in the manifest.
- **EX7. Files in parts.** Documents come in archives of about 250 MB, small enough for a
  browser to hold and to repeat alone. Their names say what they are
  (`pod/2026-12-23 load 1042 ... p1.pdf`), and an index ties each to its record. A file missing
  from the store is marked in the index instead of failing the rest.
- **EX8. Its own scope, the owner's alone.** `company:export` is in no other role, a program
  needs `--allow-privileged` for it, a self-registered app can't ask for it, and a truck's
  tablet is refused. An owner can give it to one more person, such as an accountant.
- **EX9. On record before the first byte.** Each download writes an audit row, which
  `GET /v1/export` shows, and each document page in it goes in that document's access log.
- **EX10. A few at a time.** One records download per company and two on a server process, so
  exports can't use up the database connections. The next one is told to wait (429
  `export-busy`). A client that reads nothing for two minutes is cut off, and no download runs
  longer than an hour, so nobody can hold a place.
- **EX11. Cutting someone off ends their download.** Every 30 seconds the server asks again
  whether they may have it, and whether the company was suspended.
- **EX12. A small company's export doesn't read everyone's rows.** `position` and `events` have an
  index by company, since on a shared server they hold millions of others' rows. The other
  tables are smaller and have none.

What modules keep in their own tables is not in the export; its README names the modules.
Offering modules a way to add theirs changes the module interface, so it is left for later.

## Known limits

- Pruning by age reads past the old rows of closed companies each time. That is fine for
  dozens of companies; with many large ones, prune company by company.
- The list of file parts is made when it is asked for. Files added afterwards may need a new
  list, which can't happen in a closed company.

## Not built: deleting after the year

Nothing deletes a closed company. That can't be undone, and the owner has not decided it
yet. If the answer is yes, the design would be:

1. Never by the server alone. An operator's call names the company, and it is refused
   unless the company is closed and `records_kept_until` has passed.
2. Two steps, 30 days apart: marked for deletion, with an email to every owner, then
   deleted. Reopening in between calls it off.
3. Rows go table by table under the company's row-level security, then its files
   (`t/<tenant id>/`), then the tenant's row is emptied down to its slug, so the address is
   never given to another company.
4. One audit row stays: which company, when, how many rows and files. Backups still hold the
   data until they expire, and the terms have to say so.

Also undecided: whether an operator may refuse an export when it would put others at risk or
the law forbids it. Today the only way is a suspension.
