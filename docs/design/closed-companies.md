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
  `paused`, `unpaid`) and `records_kept_until` are shown to the owner. Nothing is
  deleted by itself when that day comes (DC1).
- **CC4. A list of what is allowed, not of what is refused.** In a closed company a
  route answers 403 `company-closed` unless it is in `OPEN_WHEN_CLOSED`
  (`src/tenancy/closed.ts`), so a route added later is closed until someone decides
  otherwise. A test walks every route in the API document.
- **CC5. An owner can still cut someone off.** Besides the export and `GET /v1/me`, the
  list has disabling and signing out an account or an app, and resetting a password. A
  person who left must not keep a year's access to pay and licences. Nobody can be added,
  enabled again or given more access. Since 2026-12-24 `GET /v1/settings/support-access`
  is on it as well: support still looks at a closed company, and its owner may see that.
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
- **CC11. Rows with a time limit still end.** Positions, notifications and the logs are deleted
  by age in a closed company as in any other. The privacy policy gives those times without an
  exception for a company that left, and keeping where drivers were for longer than was
  promised would be the wrong surprise.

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

- The list of file parts is made when it is asked for. Files added afterwards may need a new
  list, which can't happen in a closed company.

## Deleting a company for good

Decided on 2026-12-23. The terms the owner approved that day say: "You can ask us to delete
your records sooner. After the year we delete them within 30 days." The privacy policy
answers a request within 45 days. How to do it:
[deleting a company](../operations/tenancy.md#deleting-a-company).

- **DC1. Nothing deletes by itself.** No job and no request deletes a company, whatever date
  has passed. A date set wrong, a stolen operator token or a bug in billing can then lose
  nothing. The price is one command a person runs, at most once per company that left.
- **DC2. One way for both cases.** A company that asked (`requested`) and one whose year is
  over (`year-over`) go the same way, so the way is well trodden before the first year ends.
- **DC3. Two steps, in two places.** Scheduling is over the API or on the host, and only for a
  company that is closed. Deleting is only `olliefms tenant delete`, on the host, by someone
  who can reach the database anyway. Without `--confirm <slug>` it is a trial run that counts
  every table and file.
- **DC4. The owners are warned,** by email two weeks and three days before, with the day, how to
  export and how to keep the account. The command refuses until a week after a warning was
  handed to the mail server; one that is only queued, or failed, does not count. A late
  warning moves the day, so that whoever is told a day has a week. When none could be sent,
  the operator says on which day they told the company (`--told-on`), and that is in the
  record.
- **DC5. A company that came back is never deleted.** Opening it again clears the schedule in the
  same write, and so does closing it on other terms. The database refuses to mark an open
  company deleted, or one before its day.
- **DC6. First it stops, then it goes.** The tenant is marked deleted, its address answers
  404 and none of its jobs is started. The command then waits until every process has seen
  that and the jobs that were running are done, so that nothing is written behind it.
  `tenant list` says `deleting` until everything is gone, and the server's log complains
  every hour about one that stopped half way.
- **DC7. The files, then all rows or none.** The files go first, because the rows say which
  there should be: when some are not in the store, it is probably the wrong store, and the
  command refuses. Then one transaction empties every table with a `tenant_id`, found in the
  database itself, the modules' included, children first; it looks again and gives up if
  one row is left. Any step can be run again.
- **DC8. Append-only stays append-only.** The journal, the audit log and the ledger let go of a
  row only when its company is marked deleted (migration 0098). No setting switches them off.
- **DC9. What stays is small and said.** The tenant's row without its name, so that neither the
  slug nor the address is ever given to someone else, while old links and apps might still
  point at it; and the operator's own audit rows about the company: its slug and address, the
  name it was made with, the username of the first owner invited, and who deleted it, when
  and how much.
- **DC10. Backups run out by themselves.** Nothing is taken out of them. The database's and the
  document store's expire as the operator set them; the hosted service keeps the first
  14 days and the second 30, which is what its privacy policy says.

**Where we go further than the products above:** the company is told twice, with the day,
before anything is deleted, and can still take everything out until then.

The same terms let the operator block an export only when it would put the service or other
people at risk, or the law forbids it. That is what a suspension is for.

An independent review before the merge tried to delete the wrong company and could not. It
found that a failed warning could count as one, that a job could write after the end, that
the wrong store looked like success, and nine smaller things. All are fixed.
