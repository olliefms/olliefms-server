# Invoice PDFs and delivery

How an issued invoice becomes a PDF and reaches the customer (decisions IV1 to
IV6, issue #50). The state machine and its invariants are in
[docs/STATE_MACHINES.md section 28](../STATE_MACHINES.md#28-invoice).

## What is added

- Migration 0057 adds `invoice_rendition` (each version of an invoice's PDF,
  bytes kept in the row) and `invoice_delivery` (each sending), both with
  `tenant_id` and forced row-level security, and five columns on `customer`:
  `invoice_delivery_method`, `invoice_auto_send`, `invoice_attachments`,
  `invoice_portal_url`, `invoice_portal_notes`. Existing customers get no
  method (email when they have invoice addresses, else portal), no automatic
  sending and combined attachments. An invoice issued before the upgrade gets
  its first PDF when it is first downloaded, sent or corrected.
- No environment variable and no tenant setting. Email goes through the
  sender the server or the tenant already has ([email and branding](email-and-branding.md));
  without one, an email sending answers 409 `email-off`. Portal and mail
  sendings need no email.
- The `email.send` job now reads document pages from the blob store
  (`DOCUMENTS_*`) when it sends an invoice. A server that runs jobs needs the
  same blob store settings as the one that serves uploads (as it already
  does with `JOBS=on`, the default).
- The `pdf-lib` library (MIT) renders and merges PDFs; nothing runs a browser.

## The PDF

Rendered when the invoice is issued, again whenever a change to its number,
dates or notes changes what it prints, and again before each sending (it also
prints the load's stops and reference and the company's brand, which can
change). The same content gives the same bytes, so a new version is kept only
when something printed changed. Lines and the bill-to never
change after issue (void and reissue for that). Every version is kept:
`GET /v1/invoices/{id}/pdf` answers the latest, `?version=n` an older one, so
what a customer received can always be shown. The invoice shows its latest
version under `pdf`. It prints the company's name and logo (PNG or JPEG; a WebP
logo is left off the PDF), the bill-to, the remit-to, the load's stops, the
charges, the total and the notes. Reading it needs `loads:read` and
`rates:read`.

Settlement statements download the same way, rendered when asked:
`GET /v1/settlements/{id}/pdf` ([settlements](settlements.md)).

## Each customer's method

`invoiceDelivery` on `PATCH /v1/customers/{id}`:

| Field | Values | Default |
| --- | --- | --- |
| `method` | `email`, `portal`, `mail`, `none`; `factoring` and `edi` are reserved for later items | null: `email` when the customer has invoice addresses, else `portal` (`effectiveMethod` shows which) |
| `autoSend` | email the invoice as soon as it is issued | false |
| `attachments` | `combined` (one PDF: the invoice, then the documents) or `separate` | `combined` |
| `portalUrl`, `portalNotes` | where and how the office uploads | none |

`none` is for a customer that pays from paperwork alone, such as a Landstar
BCO's loads, paid on the carrier's settlement after the POD goes in through
Trans-Flow: the invoice is a record of what is owed, never sent. Record the
payment on it when the settlement arrives.

## Sending

`POST /v1/invoices/{id}/send` (`loads:invoice`):

- **Email** (the customer's method, or `method: "email"`): one message to each
  of the invoice's addresses (the customer's when it was issued), or the
  `to` given, carrying the latest PDF and the documents the customer requires,
  in its order (a BOL standing in for the POD where the customer allows it).
  The pages that go are fixed when the sending is queued. Combined: PDF pages
  are copied in and PNG and JPEG pages placed on letter pages, phone photos
  turned upright by their EXIF orientation; HEIC, WebP and TIFF pages go as
  files beside it. Everything together
  must fit in 20 MB (409 `attachments-too-large`: send by portal or mail).
  The files are built when the message goes, by the `email.send` job.
- **Portal or mail**: records an upload or a mailing done by hand, with the
  confirmation or tracking number (`reference`) and the day (`sentOn`).

Issue and send in one call with `send: true` on `POST /v1/invoices` (email
customers only: 409 `delivery-not-email` otherwise). A customer with
`autoSend` is emailed on issue without asking; if that can't go (no address,
email off, too large), the invoice is still issued and a failed sending is
recorded and notified.

Refused: a void invoice (`invoice-void`); a `none` customer unless a method is
given (`delivery-none`); `factoring` and `edi` (`delivery-unavailable`); a
freight invoice whose required documents are missing and were not waived at
issue (`documents-missing`); no address (`no-recipients`).

## The record

`GET /v1/invoices/{id}/deliveries` lists every sending, newest first: method,
recipients, files, the PDF version, who and when, and the status. An email is
`queued` until every message is sent (`sent`), or `failed` with the reason as
soon as one is refused for good, given up on after about a day of tries, or
its files can't be built (a store that doesn't answer is tried again, as any
email is); an address on the suppression list fails it at once.
A failure raises `invoice.delivery_failed` to everyone who can invoice
(owner, fleet manager, dispatcher, billing). Portal and mail sendings are
`recorded`. The invoice shows `lastSentAt`. An invoice can be sent again at
any time.

## Inspecting and fixing

- The messages of a sending: `GET /v1/system/email/messages` (`system:admin`) lists
  them with their status and last error; their `related` names the delivery.
- A refused address stays suppressed until removed
  (`DELETE /v1/system/email/suppressions/{address}`); fix the customer's invoice
  addresses, then send again.
- `failure: "a document page is missing from the blob store"`: the job's
  blob store settings differ from the API's, or the file was purged.
