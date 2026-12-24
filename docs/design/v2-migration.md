# Moving from v2: decisions

A record of what was chosen (2026-12-23) and why. How to run it:
[operations/v2-migration.md](../operations/v2-migration.md).

v2 is the `ollie` server: Rust, with its records in LanceDB and its files on
disk. It kept lists (stops, revenue lines) as JSON inside a record, customers
as a name typed on each load, and pay worked out when asked for.

- **MV1. Two steps, with a folder between them.** An exporter reads v2's
  database; the server's CLI imports. LanceDB's native library is several
  hundred megabytes, too much to put in every server's image for a job done
  once. The folder can also be checked, kept and moved between machines.
- **MV2. From the data folder, not v2's API.** The API hides some fields,
  needs an account and pages through everything. The folder can be a copy, or
  mounted read-only. The exporter never writes to it.
- **MV3. All or nothing, and a trial run that is the real run.** `--dry-run`
  does the whole import in one transaction and rolls it back, so it meets
  every constraint a real one does.
- **MV4. Only into an empty company, and repeatable.** Ids are derived from
  the tenant and the v2 record, so importing again gives the same ones.
  `--replace` compares each row with a fingerprint taken at import, and
  refuses to lose work done in v3.
- **MV5. Money is copied, never recalculated.** Invoices are issued with v2's
  lines, rounded to the cent. Settled trips go on paid statements with the pay
  v2 froze. Invoiced, owed, revenue, settled pay and approved expenses are
  added up in v2 and again from v3's tables, and a difference stops the
  import.
- **MV6. Unpaid means what the company says it means.** v2 let a trip stay
  unsettled for ever, delivered or completed. `--pay-from` has no default, because either guess pays
  someone twice or not at all. What is older goes on a closing statement at
  0.00 that lists it.
- **MV7. Pay still owed is compared trip by trip.** v3 will work it out by its
  own rules, so the report names each trip where that differs from v2.
  Terminals are set as near to v2's rules as v3 allows, to keep those few: a
  truck up to a day late still earns detention, and a TONU pays the driver
  nothing.
- **MV8. Nothing is dropped silently.** Every v2 record is kept as it was in
  `v2_import_record`, with v2's history, and `olliefms v2 show` prints it. The
  report lists what changed on the way and what has no place in v3.
- **MV9. No one can sign in because of an import.** Accounts are matched by
  email or suggested as commands. People in v2's history without an account
  become disabled principals that carry their name only.
- **MV10. Quiet.** No events, notifications, emails or webhooks for imported
  records.
- **MV11. Privacy is kept.** A document v2 hid from drivers that v3 would show
  them, or the tablet in a truck, is typed as invoice backup, which they cannot
  open, with its own type as a tag. PODs and BOLs are the exception, because v3
  bills with them and the driver handled them; the report names each. Both
  kinds of note on a load, and why a trip was cancelled, are for the office
  only, as in v2.
- **MV12. Guesses are few and reported.** An address is split only where
  commas make it plain. Else the town at its coordinates is used, else it
  says Unknown. Customers are joined only when the names match apart from
  case and spaces; the report lists likely pairs for `--customer-map`.
- **MV13. The trip says where a load went.** v2's divert moved the delivery on
  the trip and left the load as planned, and v3 bills a load once a trip has
  left its deliveries. So a load's stop moves to where its trip took it. The
  report lists each, and any load v2 called delivered that v3 cannot bill.
- **MV14. Text files come across as PDFs** (added after a rehearsal on real
  data, where nine receipts and a rate confirmation were forwarded emails
  saved as text). v3 keeps documents people can open and send, so the import
  prints plain text and Markdown to a PDF and attaches the original inside
  it, so the words are still there where the font lacks a letter. The PDF
  carries no file name, because v2 kept equal files once and one of their
  names may be private. Word files and web
  pages are left out, because printing them faithfully needs an office
  program or a browser.

### Through the API

Added the same day. On a hosted server nobody but its operator reaches the
command line, and the owner decided that companies moving from v2 bring their
own records in, for free.

- **MV15. The same import, two ways in.** The API only carries the export and
  the choices to `applyImport`. The exporter stays the one tool a company runs,
  and sends too, so an agent needs one program and one permission.
- **MV16. An import is a trial run said yes to.** It names a trial that
  succeeded and takes its options, on the same export. Nobody imports what they
  could not have read first, and an agent cannot change a choice between the
  report and the import. A trial run from before the last import no longer
  counts: it showed what that import replaced.
- **MV17. A permission of its own,** `company:import`, for owners only. It
  replaces all of a company's records, so a program gets it only when an owner
  says so, and an app that registered itself cannot ask for it. Truck tablets
  never can.
- **MV18. Sent in parts, by hash.** Each table in pieces of 8 MB and each file
  whole, in any order, a few at a time. A dropped connection costs one part,
  and a second export sends only what changed. Load balancers often stop at
  32 MB, so a part is 25 MB at most.
- **MV19. Parts live in the document store.** Most files become documents, and
  then no byte moves again. A file goes only when no document and no export
  names it.
- **MV20. A job on a thread of its own, one at a time.** A trial reads the whole
  company into memory. On its own thread it holds up no other request, and one
  too large ends the run, not the server. A restart in the middle rolls it back
  and it runs again; the run's outcome commits with the import, so it never
  counts twice. After 30 minutes it is stopped, since the next company waits.
- **MV21. Nothing is left lying.** An export is deleted on request or 30 days
  after its last use, with old trial runs, in a closed company too. What an
  import did is kept. The rows are marked first and a job deletes the files, so
  a store that refuses, or a restart, only delays it. The PDFs an import makes
  of text files are marked the same way before they are stored.
- **MV22. `--replace` locks rows, not tables.** It used to lock every table it
  wrote, which would have held up all companies on a shared server. The price:
  a change that waited for it can find its record taken out and put back, and
  be refused, so the guide asks that nobody works in v3 meanwhile.
- **MV23. No file goes missing while it is imported.** Files are stored before
  the transaction, when nothing names them. The import then holds back every
  deletion of the company's files, and looks once more that each is there.

## What becomes what

| v2 | v3 |
| --- | --- |
| Terminals, with pay rates | Terminals. If every rate everywhere is 0, they are left unset |
| Facilities, contacts, tags | Facilities. The address is split into its parts |
| Drivers, trucks, trailers | The same, with who drives what and what is hooked |
| The customer name on a load | A customer |
| Loads, stops, revenue lines | Loads, load stops, revenue lines typed from their words |
| `tonu` | A cancelled load, reason TONU, with its TONU revenue |
| Invoice number and date on loads | An invoice; one summary invoice where loads of a customer share a number |
| `settled` loads | A payment of the full amount, method other |
| Trips and stops | Trips, their stops linked to the load's |
| Settlement reference and frozen pay | A paid statement per driver and reference |
| Maintenance records | Completed work orders |
| Expenses | Expenses, with who paid, review and receipt |
| Files | Documents typed from v2's tags, then the file name. Plain text and Markdown become PDFs |
| A record deleted in v2 that others name | An archived placeholder |
| Fleet users | Not created: a suggested command each |

## No place in v3

Kept with the original record or in the export only:

- AI summaries of documents, and the search index over them;
- average dwell per facility, miles per leg, and detention settings per stop;
- a document's link to a facility (the facility's name becomes a tag);
- stops on administrative loads, and earlier quoted rates;
- v2's history as v3 events (`v2 show` prints it);
- files that are not PDF, JPEG, PNG, HEIC, WebP, TIFF or plain text. These are not
  imported at all, and the report names each;
- passwords, PINs, passkeys, API keys and connected apps.

## Compared with other products

- [Fleetio](https://help.fleetio.com/en_US/import-rollbacks-2) imports from
  spreadsheets, and an import of new records can be rolled back within 24
  hours, whole. An import that updated records cannot.
- [Datatruck](https://www.datatruck.io/data-migration) has its own staff move
  loads, drivers, customers and settlements, with a preview before the import.
- [Alvys](https://alvys.com/features/easy-onboarding) offers a team that
  guides the move; its page does not say what is moved or how it is checked.

Where this goes further: the company can rehearse the move itself as often as
it likes; the money is added up on both sides and a difference stops the
import; an import can be replaced at any time, and refuses to when that would
lose work; and the original of every record can still be read afterwards.
None of those pages mentions the last three. Through the API, a company's own
agent can do the whole move, rehearsals included, with a permission for that
and nothing else; the pages above describe imports by the vendor's staff or by a
person at a screen.

## How it was tested

A real v2.10.0 server was built and filled through its API with made-up data.
Its export is the fixture of `test/integration/v2import.test.ts`, which also
imports a deliberately untidy version. A copy grown to 10,000 loads, 6,250
trips and 67,500 history entries was tried once by hand. The database files
were the same byte for byte after the export.

Through the API, the built server was tried with a copy grown to 5,600 loads:
stopped in the middle of an import, which then ran again and imported once; with
too little memory, which failed the run and left the server up; and with other
requests during a trial run, the slowest of which took 23 milliseconds. The
automated tests run the import without its own thread, so a change to
`worker.ts` needs a try on the built server.
