# Looking through documents: decisions

A record of what was chosen for `linked`, `shared`, `sort`, a wider `q` and
`about` on `GET /v1/documents` (2026-12-30) and why.

A document could be opened from the load, truck or driver it was linked to.
One linked to nothing could only be found by reading every document there is,
and nothing said what the others were about but an id.

- **DL1. "Unfiled" means that no record uses it.** `linked=false` leaves out
  documents with a link, and also those that a record names in a field of its
  own: a vendor bill, a carrier statement, a payment, a pay adjustment, a
  safety record, a factoring notice or release, a toll statement, or an
  invoice it was sent with. Judged by links alone, a bill's scan would look
  unused and somebody would archive it.
- **DL2. A record that was voided or archived still uses its paper.** The
  paper says why it was.
- **DL3. Sharing isn't filing.** A handbook every driver can read is about no
  record. `shared` asks for an audience, `linked` for a record, and the two go
  together.
- **DL4. Each document says what it is about, in words.** `about` has one entry
  for each record: its kind, id, name (`L-10507`, `101`, `Bob's Tires, bill
  B7`) and `parentId`, what it is part of and opened from. The names are the
  ones that stand now, worked out when read.
- **DL5. Nobody is told what they can't read, but the office is told that there
  is more.** A record whose kind the caller has no scope for is left out and
  counted in `aboutHidden`. A name inside a name follows the same rule: without
  `drivers:read` a safety record is `accident, 2026-11-03`.
- **DL6. A driver is told of links only.** With `blobs:read:self`, records that
  name a document are neither shown nor counted, and `linked` and `shared` are
  a 403: the answer would tell a driver that a safety record names their photo.
- **DL7. Search looks where the words are.** Many scans have no title, so `q`
  also reads the notes, the tags and the pages' file names. It doesn't read
  what is on the page.
- **DL8. Four sorts:** `createdAt`, `title`, `type` and `expiresOn`, by the
  rules of [list-sorting.md](list-sorting.md). `type` goes by its code (`bol`,
  `pod`), not by a label in some language.
- **DL9. No filter, search or sort goes by words the caller isn't shown.** A
  driver reads the photo of another's tip without its title, notes, tags and
  file name; these no longer find it either.
- **DL10. An audience goes back as it came.** Its entries have a `name` now.
  A client that sends the list back sends the names too, so they are taken and
  ignored rather than refused.

## A new record that has a document

Prefer a kind of link (`document_link`, `LINK_KINDS`) when it can have several
papers; it then needs its name in `aboutLink` (`src/documents/about.ts`) and
its scope in `READ_BY` (`src/policy/documents.ts`). A column of its own needs an
entry in `NAMING` instead. `test/integration/document-lists.test.ts` fails
until either is there.

## What it costs

Measured on 200,000 documents, 198,000 links and 50,000 invoice sendings,
row-level security on, pages of 50, the test database on the same machine:

| List | Page only | Page and total |
| --- | --- | --- |
| All | 0.15 s | 0.14 s |
| `linked=true` | 0.3 s | 1.1 s |
| `linked=false` | 1.9 s | 3.0 s |
| `sort=title` | 0.8 s | 0.9 s |
| `linked=false&sort=title` | 1.4 s | 3.1 s |
| `q` | 0.2 s | 0.7 s |

These `linked=false` times are with nothing unfiled, the slowest case: it looks at every
document. No index would help: it asks what isn't there.

## Compared with other products

From their public pages on 2026-12-30:

- [Samsara](https://developers.samsara.com/reference/getdocuments) lists
  documents in a span of time, by type. It has no search, no order to choose
  and no filter for documents that belong to nothing.
- [EZ Loader](https://ez-loader-tms.helpscoutdocs.com/article/230-document-management-v2)
  has a page of documents waiting to be processed, for files that came by
  email or upload, and matches them to a load by its number.

Like EZ Loader, there is one place to find what nobody has filed. Where this is
better: it holds for every record a paper can belong to and not loads alone, it
can't call a bill's scan unused, and it says when a document is used by
something the reader may not see.
