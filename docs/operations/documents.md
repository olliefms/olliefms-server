# Documents

The admin and deployer guide to documents: rate confirmations, BOLs, PODs,
receipts, permits, manuals. What they are, who sees them, where the files
live, and how to look into one.

## What there is

- **A document** is one paper with one or more **pages**, in order: a POD
  photographed in three shots is one document with three pages. Each has a
  `type` from a fixed list, an optional title, notes, tags and `expiresOn`
  (a permit's or registration's last valid day; `expired` is computed).
- **Types:** `rate_confirmation`, `bol`, `pod`, `lumper_receipt`,
  `scale_ticket`, `fuel_receipt`, `toll_receipt`, `parking_receipt`,
  `receipt` (repairs, parts and supplies bought on the road), `accessorial`,
  `invoice_backup`, `permit`, `registration`, `insurance`, `inspection`,
  `ifta`, `license`, `medical_card`, `manual`, `policy`, `lease_agreement` and
  `lease_statement` (a [lease to a carrier](leases.md)), `photo` (a picture
  of a defect or damage), `other`.
- **Links** say what a document is about: any number of loads, load stops,
  trips, trip stops, drivers, trucks, trailers, customers, expenses,
  maintenance records, defects and leases. One BOL that
  covers two loads is stored once and linked to both. Each link is a real
  foreign key, so a link never names a record that is gone.
- **Pages** are PDF, JPEG, PNG, HEIC, WebP or TIFF, told by the file's own
  bytes (the name and the type the client claims are ignored). An empty file
  or any other type is refused (415 `unsupported-media-type`). At most 50
  pages, and `DOCUMENT_MAX_MB` for the whole upload.
- **Files are content-addressed:** a page names its bytes by their SHA-256.
  The same file uploaded twice is stored once, and a stored file can never
  change under the records that name it.
- **An audience** makes a document a **driver resource**: a safety manual for
  every driver, a permit for whoever drives truck 12, a terminal's yard rules.
  See "Driver resources" below.
- **Documents are archived, not deleted, through the API.** An archived
  document leaves the lists (`?archived=true` shows them to the office) and
  keeps its pages and links. Drivers and truck devices no longer see it, by
  id or in any list. One that backs a live invoice (linked to an invoiced
  load, one of its stops, a trip stop serving one of them, a trip carrying
  one, or a scale ticket of such a trip) can't be archived, and its links
  can't be changed so that it leaves that load or no longer counts for it (409
  `document-in-use`); void the invoice first, or link it to the load as well.
  The same goes for removing a trip or trip stop that holds such papers, and
  for changing the type of the only document of a type the customer requires.
  Voiding a scale ticket, or adding a second load to a trip, is refused only
  when a document the customer requires would stop counting for the invoiced
  load: link that document to the load first.
  Linking it to more records, or to another stop or trip that carried the same
  load, is fine. Old archived
  documents can be deleted for good from the command line (see "Purging").

## Who may do what

| | Owner | Fleet manager | Dispatcher | Billing | Safety | Driver or truck device |
|---|---|---|---|---|---|---|
| Read and download | every document | every document | every document | every document | all but money documents | own (below) |
| Upload and change | yes | yes | yes | yes | yes, but no money documents | paper types, own trips |
| Archive | any | any | own upload, within a day | own upload, within a day | own upload, within a day | own upload, within a day |

- **Money documents** (`rate_confirmation`, `accessorial`,
  `invoice_backup`, `lease_agreement`) need `rates:read` as well as the document scope: without
  it they are absent from lists and reads, and can't be uploaded.
- **A driver or truck device** (`blobs:read:self`) sees the documents it
  uploaded and those linked to its own trips (as a driver on the trip, or the
  device's truck), to the loads and load stops those trips carry (trips not
  cancelled, stops not skipped), or to its own [scale tickets](scale-tickets.md), and the
  photos of tips about the places its trips go to, and of defects on the truck
  it is in and the trailers behind it. It never sees a money document. It uploads
  `bol`, `pod`, `lumper_receipt`, `scale_ticket`, `fuel_receipt`,
  `toll_receipt`, `parking_receipt`, `receipt`, `photo` and `other`, linked only to its
  own trips, trip stops, the loads and load stops they carry, a defect it
  reported, a scale ticket it entered or (a `photo` only) a
  [stop tip](stop-tips.md) it left, and changes
  its own upload for a day after. It also sees the driver resources whose
  audience reaches it (below), and can't set an audience. A device's upload records the drivers seated
  in its truck at that moment (`onBehalfOf`).
- The scopes are `blobs:read`, `blobs:write`, `blobs:delete` and their
  `:self` forms (docs/scopes.md). They were already in the role bundles and
  the truck device bundle. A truck's tablet has them only while `photos` is
  switched on for it ([truck-tablets.md](truck-tablets.md)).

## Settings

| Variable | Default | |
|---|---|---|
| `DOCUMENT_STORE` | `fs` | `fs`: files on local disk. `s3`: an S3-compatible bucket |
| `DOCUMENT_STORE_PATH` | `./data/documents` (the image: `/var/lib/olliefms/documents`) | `fs` only. The directory the files go in |
| `S3_ENDPOINT` | | `s3` only, required. The service's URL, such as `https://s3.us-east-1.amazonaws.com`, `https://<account>.r2.cloudflarestorage.com` or your MinIO |
| `S3_BUCKET` | | `s3` only, required. Create it first, private |
| `S3_REGION` | `us-east-1` | `s3` only. R2 takes `auto` |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | | `s3` only, required. Or `S3_ACCESS_KEY_ID_FILE` and `S3_SECRET_ACCESS_KEY_FILE`, read when the store is first used |
| `S3_FORCE_PATH_STYLE` | `on` | `s3` only. `off` addresses the bucket as `<bucket>.<endpoint host>` |
| `DOCUMENT_MAX_MB` | `25` | One upload, every page together (1 to 200). An upload is held in memory while it is checked, about twice this per request at worst, so size the server for it |
| `DOCUMENT_LINK_TTL_SECONDS` | `300` | How long a signed page link works (30 to 3600) |
| `DOCUMENT_ACCESS_LOG_RETENTION_DAYS` | `365` | How long the access log keeps a row (0 to 36500; `0` keeps it for ever) |

An `S3_*` setting with `DOCUMENT_STORE=fs` fails boot, so a half-finished
switch is noticed. The S3 key needs `s3:PutObject`, `s3:GetObject` and
`s3:DeleteObject` on `arn:aws:s3:::<bucket>/documents/*`, and `s3:ListBucket`
on `arn:aws:s3:::<bucket>` (used only by `document purge`), and nothing else.
Objects are written under `documents/ab/cd/<sha256>`.

**Egress:** with `s3`, the server calls `S3_ENDPOINT` over HTTPS (or HTTP if
you give an `http://` URL, for a MinIO on a private network). With `fs` it
calls nothing.

**A reverse proxy** in front of the API must let request bodies of
`DOCUMENT_MAX_MB` plus a little through on `POST /v1/documents`. The Caddy
proxy in docker-compose.yml leaves this route to the server's own limit and
holds every other one to 1 MiB.

## Downloads and signed links

`GET /v1/documents/{id}/pages/{n}/content` streams a page with the caller's
bearer. Its ETag is the page's SHA-256 and never changes, so the driver app
may keep a copy for good (`Cache-Control: private, immutable`); a copy kept on
a phone can't be taken back from the server. The response is sent with
`Content-Security-Policy: sandbox` and `nosniff`, so a page opened in a
browser can't run anything.

`POST /v1/documents/{id}/pages/{n}/link` returns a URL that serves that one
page to whoever holds it for `DOCUMENT_LINK_TTL_SECONDS` (and only while the
person who asked for it can still sign in), for a phone's PDF
viewer that can't send a bearer. The link is an HMAC signed with a key derived
from `AUTH_SECRET`: rotating `AUTH_SECRET` ends every link at once. The
server streams the bytes in both cases, even with S3, so the bucket stays
private.

## Driver resources

A document with an `audience` is shown to the drivers it names, on top of
the documents linked to their trips. An audience entry is one of:

| `kind` | `id` | Reaches |
|---|---|---|
| `allDrivers` | none | every driver, and every truck device |
| `driver` | a driver | that driver |
| `terminal` | a terminal | the drivers whose home terminal it is |
| `truck` | a truck | the drivers seated in it now, and its device |
| `trailer` | a trailer | the drivers whose truck has it hitched now |

Access follows the roster as it is now: when a driver is unseated, the truck's
permits leave their list, and the next driver sees them. Only office callers
with every-document reach (`blobs:write`) set an audience; a money document
can't have one. A resource past its `expiresOn` stays visible with
`expired: true`, so a driver can still show the old card while the new one is
on its way: replace it, then archive the old one.

## Access log

Every page served, by bearer or by signed link, writes a row: document, page,
who (for a link, the person who asked for it), how (`bearer`, `link`, or
`permit_book` for a page printed into a crew's permit book PDF, since
migration 0063) and when. `GET /v1/documents/{id}/accesses` (`blobs:read`) shows the newest 500.
Answers of 304 (the app's copy is current) are not logged.

The `documents.access-prune` job deletes rows older than
`DOCUMENT_ACCESS_LOG_RETENTION_DAYS` once a day, in batches of 10,000. Boot
queues it. With `0` nothing is deleted.

## Documents required before an invoice

A customer's `requiredDocuments` lists the types an invoice for its loads
needs (any type but `other`), such as `["pod", "bol"]`. `podFromBol: true`
lets a BOL stand in for the POD for customers who take a signed BOL as proof
of delivery. `POST /v1/invoices` for a delivered freight load counts the live
documents linked to the load, its stops, the trip stops serving them (not
skipped, on trips not cancelled) and the trips carrying it. A document linked
to a whole trip counts only when that trip carries no other load: on a trip
with two loads, link each POD to its stop or its load. If any type is missing it answers 409
`documents-missing` with `missing: [...]`.

- **Fleet default:** `GET`/`PUT /v1/settings/required-documents`
  (`customers:read` / `customers:write`) holds the `requiredDocuments` and
  `podFromBol` a new customer starts with. Changing it doesn't change existing
  customers. Out of the box it is empty, so nothing is required until you say.
- **Waiver:** `waiveDocuments: { "reason": "..." }` on `POST /v1/invoices`
  issues anyway. The reason is kept on the invoice (`documentsWaived`)
  and the `invoice.issued` event records the reason and the missing types.
- TONU and administrative loads are not checked.

## Purging

The API never deletes a document. To delete old archived ones for good, with
their pages, links, audience, access log and the files no other page uses:

```
olliefms document purge --archived-before 2025-01-01 --dry-run
olliefms document purge --archived-before 2025-01-01
```

Each run also deletes **orphaned files**: files in the store that no record
names and that are more than a day old, left by an upload that crashed
between storing its bytes and writing its rows. Uploads are checked before
any byte is stored, so a refused upload leaves nothing behind.

A purge never deletes a file that a document committed meanwhile names. If
someone uploads the same bytes as an old orphan while a purge runs, either the
purge sees the new record and keeps the file, or it deletes the file first and
the upload, checking the store once its records commit, writes it again. That
check is one extra look at the store per page (a `stat` on disk, a `HEAD` on
S3).

`--dry-run` counts and changes nothing. A document that backs a live invoice
is kept and counted as `kept`. The run is in the audit log
(`document purge`). Files are removed from the store after the database
commits; one the store refuses to delete is reported and left behind, which
is harmless. A purge can't be undone, so take a backup first.

## Several instances

With `fs`, every instance must see the same directory (one host, or a shared
volume): an instance that didn't receive an upload answers 503
`store-unavailable` for its pages. Use `s3` for a deployment on several
hosts. Uploads write the files before the records, so a crash between the two
leaves only a file no page names, which is harmless and which `document
purge` sweeps up a day later.

## Backups

With `fs`, back up `DOCUMENT_STORE_PATH` together with the database: a page's
row names its file there, and a restore of one without the other leaves pages
that answer 503 (database newer) or files no page names (files newer, which is
harmless). With `s3`, turn on the bucket's versioning or replication as your
provider offers. Encrypt copies you keep elsewhere
([backups](encryption.md#4-backups)).

## Upgrading to migration 0042

Migration 0042 adds the `blob`, `document`, `document_page`,
`document_link`, `document_audience` and `document_access` tables, the
customer columns `required_documents` (empty) and `pod_from_bol` (false), and
the invoice column `documents_waived_reason`. Existing customers require
nothing, so invoicing works as before until you set requirements. With docker-compose, the
new `documents` volume is created on the next `docker compose up -d`. A
deployment that runs the image another way should mount a volume at
`/var/lib/olliefms/documents`, or set `DOCUMENT_STORE=s3`, before the first
upload: otherwise the files live only in the container.

## Day to day

- **A driver can't see a document.** It must be linked to a trip the driver
  is on (or its truck, for a device), or to a load that trip carries on a stop
  not skipped, or have an audience that reaches the driver as the roster
  stands now, and not be a money document. `GET /v1/documents/{id}` as an
  office user shows its `links`.
- **A page answers 503 `store-unavailable`.** The store didn't answer (S3
  down, wrong credentials) or the file is missing (an `fs` volume not mounted
  on this instance, or restored without the files). The server log says
  which S3 status came back.
- **A document is on the wrong load.** `PATCH /v1/documents/{id}` with the
  whole `links` list puts it right; the change and the old and new links are
  in its events.

- **Someone uploaded a document and nobody knows where it is.** List what no
  record uses (below), then link it to its record with `PATCH`, or archive it.

## Inspecting

- Documents no record uses, newest first:
  `GET /v1/documents?linked=false&sort=-createdAt`. A bill's or a payment's
  scan is not among them, though it has no `links`: see `about`, and
  `aboutHidden` for records the caller may not read
  ([decisions](../design/document-lists.md)).
- Documents shared with drivers: `GET /v1/documents?shared=true`.
- By a word in the title, notes, tags or a file name: `?q=<text>`.
- A load's documents: `GET /v1/documents?loadId=<id>`; a trip's:
  `?tripId=<id>`; a truck's permits: `?truckId=<id>&type=permit`.
- Archived ones: `GET /v1/documents?archived=true`.
- Who opened a document: `GET /v1/documents/{id}/accesses`.
- Why an invoice was refused: the 409's `missing`, against the customer's
  `requiredDocuments` and `GET /v1/documents?loadId=<id>`.
- A document's history: `GET /v1/events?entityId=<document id>` shows its
  upload, every change (with old and new values) and its archiving, and who
  did each.
