# Taking the company's records out

For a company's owner, and whoever helps them. Everything the company has on the
server can be downloaded at any time: to keep a copy, for an accountant, or to move
elsewhere. It works the same when the company's account is closed
([closing a company](tenancy.md#closing-a-company)).

## Who can

People with the `company:export` scope. The `owner` role has it and no other role does,
because the export holds pay, licence numbers and medical card dates. To let one more
person do it, an owner adds the scope to their account (`extraScopes`), or on the host:

```bash
olliefms user scope grant pat company:export --allow-privileged
olliefms idp service-account create --name "Nightly copy" \
  --scope company:export --allow-privileged
```

An app must ask for the scope when it signs someone in, so people who were signed in
before the upgrade sign in again. With an external identity provider, add
`company:export` to the owners' role there ([identity providers](../identity-providers.md)).
A truck's tablet can never export.

## How

| Call | What you get |
| --- | --- |
| `GET /v1/export` | What there is: one download of records, the parts the files come in with their sizes, and the last 20 downloads with who made them |
| `GET /v1/export/records` | `...-records.zip`: every record |
| `GET /v1/export/files?from=...&through=...` | One part of the files. Take the addresses from the first call |

```bash
base=https://acme.example.com
auth="authorization: Bearer $TOKEN"
curl -fsS -H "$auth" "$base/v1/export" > plan.json
curl -fS -H "$auth" -o records.zip "$base/v1/export/records"
jq -r '.files[] | "\(.url) \(.filename)"' plan.json | while read -r url name; do
  curl -fS -H "$auth" -o "$name" "$base$url"
done
```

A token lasts 15 minutes by default. One that runs out during a download doesn't stop it, but a script with many parts needs a new token now and then.

**In the records archive**

- `README.txt` says what each file is.
- `spreadsheets/` has a CSV file per kind of record, for Excel or Google Sheets. A cell
  that would run as a formula has a `'` in front of it.
- `data/` has the same records as JSON lines, every value exact, for a program.
- `manifest.json` counts the records, so you can check that nothing is missing.

Records name each other by id: a trip's `truck_id` is an `id` in `truck`. Times are UTC.
Everything is as of the moment the download began.

**In the file archives** each document page, invoice PDF, customer statement and
factoring schedule has a name that says what it is, and `index ....csv` lists the record
each belongs to. A file the store no longer has is marked `missing` there.

**Not in it:** passwords, passkeys, API and signing keys, tracking links, all but the host
of a webhook's address, the text of emails, the email server's settings, and what add-on
modules keep for themselves (the README names them).

`notInTheBooksYet` in the manifest is normally 0 and 0. Above 0, some changes have no journal
entry yet: `waiting` ones will be in the next export, `failed` ones are listed in accounting.

## Good to know

- Nothing is kept on the server. A download that breaks off is started again: the
  records from the beginning, or that one part of the files.
- One records download and three file parts run at a time per company; another answers
  429 `export-busy`. On one server process, two and twelve for all companies together.
- A client that stops reading for two minutes is cut off, and a download may take an hour at
  most. It also ends within a minute when the person's account is disabled or loses the
  scope, when the company is suspended, and when the server restarts.
- If files were added after you asked for the list of parts, ask for it again.
- Every download is in the audit log as `company export`, and each document page in it is in
  that document's access log (`via` `export`).
- A records download uses one database connection while it runs. On a proxy in front of the
  server, allow long responses and don't buffer them.
- This is not a backup of the server: it can't be restored into one. Back up the database and
  the document store as before.
