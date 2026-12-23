# Moving from OllieFMS v2

For whoever runs the server and is moving a company from OllieFMS v2 (the
`ollie` server) to v3. What is moved to where, and why:
[design/v2-migration.md](../design/v2-migration.md).

The move has two steps. `olliefms-v2-export` reads v2's data folder and writes
an export folder. `olliefms v2 import` loads that folder into v3. v2 is only
ever read, so it stays as it was and you can go back to it.

Upgrading the server to the version with this command adds one table,
`v2_import_record`. There are no new settings.

## Before you start

- v2.10 is what this was tested with. Update an older v2 first if you can.
- The v3 company must be empty: no loads, customers, drivers, facilities or
  the like. Accounts may exist, and it helps if they do: a v2 person whose
  email address belongs to one active v3 account is matched to it, and their
  history carries their name.
- Built-in accounting must not be open yet. Open the books after the import,
  so its opening balances include what was imported.
- Rehearse, as often as you like, while v2 stays in use. The simplest is a
  trial server with a database of its own, or `--dry-run` on the real one. A
  spare tenant (`olliefms --tenant rehearsal v2 import ...`) works only where
  the database role is an ordinary one ([tenancy.md](tenancy.md), "Database
  role"). The compose file's role is a superuser, which row-level security does
  not bind: with a second tenant there, every import is refused, because it
  could reach the other company's records.

## 1. Export

Stop v2, or copy its data folder and export the copy. v2's folder holds
`lancedb` (`LANCEDB_PATH`) and `blobs` (`BLOB_STORE_PATH`).

With Node 24, from a checkout of this repository:

```bash
cd packages/v2-export
npm ci
npm start -- --db /srv/ollie/data/lancedb --files /srv/ollie/data/blobs \
  --copy-files --out ~/v2-export
```

Or in a container, with v2's folder mounted read-only and no network:

```bash
docker build -t olliefms-v2-export packages/v2-export
mkdir -p ~/v2
docker run --rm --network none --user "$(id -u):$(id -g)" \
  -v /srv/ollie/data:/v2:ro -v ~/v2:/out olliefms-v2-export \
  --db /v2/lancedb --files /v2/blobs --copy-files --out /out/v2-export
```

On a Mac without Docker, use the Node way.

The export holds the company's records and files. Keep it private and delete it
when the move is done. It holds no passwords or keys.

## 2. Trial run

Put the export where the server's CLI can read it. This copies it into the
running server's container, readable to the server's user:

```bash
tar -C ~ -c v2-export | docker compose exec -T server tar -x -C /tmp
docker compose exec server olliefms v2 import /tmp/v2-export --dry-run --report /tmp/v2-report.txt
docker compose exec -T server cat /tmp/v2-report.txt > v2-report.txt
```

(With `compose.macos.yml`: `opossum -f compose.macos.yml exec -i server` in
place of `docker compose exec -T server`; see
[macos-containers.md](macos-containers.md).)

A trial run does the whole import and then undoes it. The report says:

| Part | What to do with it |
| --- | --- |
| Records | Compare the counts with v2. |
| Money | Each line is added up in v2 and again from what v3 holds. The import refuses to finish if they differ. |
| Driver pay v2 never marked as paid | Decide `--pay-from` (below). |
| Trips v3 works out differently | Trips still to be paid whose pay v3 calculates to another amount, and why. v3 pays no loaded miles or extra stops for a cancelled trip, starts detention at the appointment when the truck came early, and pays it at pickups, deliveries, relays and empty moves only, with one free time for the whole trip. Check them before approving a statement. |
| Never marked as billed in v2 | Delivered and TONU loads, and open administrative ones. v3 will ask for these loads to be invoiced. If they were billed, mark them in v2 and export again. |
| Look at these | Records that need a person: an address that could not be read, a missing file, two customers that may be one. Where v2 kept no invoice date, the day of delivery is used; where it kept no day of payment, the invoice's day. |
| Imported, but not as v2 had them | For example a number used twice, now with a suffix, or a text file (`.txt`, `.md`), now a PDF with the original attached inside it. Files v3 does not keep, such as Word files and web pages, are under "Look at these": save the ones you need as PDF, upload them to v2 and export again. |
| No place in v3 | What is kept only with the original record. |
| People without a v3 account | A ready command for each. |

Fix what you can in v2, export again, and repeat.

### Decide first

Most of a move's work is these four choices. The trial run's report has what
each needs:

1. **Driver pay already settled.** v2 often holds years of trips never marked
   as paid. If pay is up to date, give `--pay-from` the day of the move. The
   older trips, and approved expenses a driver paid, then count as settled,
   with a note that v2 does not hold when or how.
2. **Loads billed outside v2.** v3 asks for every load under "Never marked as
   billed" to be invoiced. Mark the ones that were billed in v2 first.
3. **Customers to join.** v2 kept a name on each load, so one customer can
   have several spellings. List them in a `--customer-map`.
4. **Files that will not come across.** Word files, web pages, zips and the
   like are named under "Look at these". Look for the only copy of a receipt,
   rate confirmation or proof of delivery, save it as a PDF and upload it to v2.

### Options

| Option | What it does |
| --- | --- |
| `--pay-from DATE`, `all` or `none` | Which delivered, completed or cancelled trips and approved expenses without a settlement in v2 v3 still owes the driver. Many companies never marked older pay as settled in v2. From the date on, they go to v3 as still to be paid. Older ones go on a statement called `V2-CLOSING <driver>` at 0.00, so v3 does not pay them again. Needed when there are any. |
| `--terms-days N` | Payment terms for the imported invoices' due dates, 0 unless given. v2 had none. |
| `--customer-map FILE` | A CSV of `name in v2,name in v3`, to join customers v2 spelled several ways. v2 had no customer list, only a name on each load. The `--report` file ends with every name and its number of loads. |
| `--files DIR` | v2's `blobs` folder, if the export was made without `--copy-files`. |
| `--no-files` | Leave the uploaded files behind. |
| `--report FILE` | Write every line of the report there, not only the first few of each kind. |
| `--json` | The result for a program. |

## 3. Import

Stop v2 for good, export once more, then:

```bash
docker compose exec server olliefms v2 import /tmp/v2-export \
  --pay-from 2026-12-13 --report /tmp/v2-report.txt
```

Everything is imported or, if anything fails, nothing. No email, push
notification or webhook goes out for the import, and one entry is added to the
admin audit log. 10,000 loads take well under a minute.

If it ends with an error after files were stored, the stored files stay in the
document store, and the next import uses them again.

### Importing again

`--replace` takes the earlier import out and brings the new export in, in one
step. Records keep their ids. It refuses if:

- anything was added in v3 since, such as a new trip. There is no option past
  this, because the new records would lose what they point to;
- imported records were changed in v3 since. `--discard-changes` accepts
  losing those changes. A v3 upgrade between the two imports that adds a column
  to a table can look like a change to every row of it.

Opening an invoice's PDF or a document does not count. Sending an invoice does.
While it runs, the server's writes to these tables wait.

## 4. After it

1. Run the `olliefms user add` commands from the report. Nobody's password,
   PIN, passkey or API key moves. With an external identity provider, add the
   people there.
2. Link each driver's record to their account, so they see their own trips.
3. Look at open loads and trips. v3 starts watching them like any others, so a
   stop whose appointment has long passed can raise a late notice.
4. Check a few invoices, statements and trips against v2.
5. Give addresses that say "Unknown" a town and state.
6. Check the pay rules on each terminal. So that v3 pays old trips as v2 did,
   terminals with pay rates get `lateGraceMinutes` 1440 (a truck up to a day
   late still earns detention) and `tonuPay` 0 (nothing to the driver for a
   truck ordered and not used). They apply to new trips too until you change
   them.
7. Look at loads listed under "cannot invoice". v2 called them delivered, and v3
   has no trip that left each of their deliveries. Give them a trip with those
   times.
8. Set customer billing terms, then open the books if you use accounting.
9. Delete the export and the copy in the container:
   `docker compose exec server rm -r /tmp/v2-export /tmp/v2-report.txt`.

To see what v2 held for a record, by its v3 or v2 id:

```bash
docker compose exec server olliefms v2 show 0198f0c2-7a3e-7b1c-9d2e-5f6a7b8c9d0e
```

It prints the original record, what it became, and v2's history of it. The
originals stay in `v2_import_record`, which only this command reads.

## When it refuses

| It says | Do |
| --- | --- |
| The company is not empty | Use a new tenant or database. |
| The books are open | Import into a company whose books are not open. |
| A file does not match the manifest | The export was changed or cut short. Export again. |
| v2 changed a table during the export | Stop v2 and export again. |
| Both `dispatchers` and `fleet_users` exist | v2 stopped part way through an upgrade. Start v2 once, stop it, export again. |
| The server has several companies and its role ignores row-level security | Use an ordinary database role, or a server of its own. |
| The totals differ | Nothing was imported. Please report it with the lines shown. |
