# Email and branding: deploying and running

For whoever deploys and administers an olliefms server. The rules are in
`docs/STATE_MACHINES.md` (section 36, Email message); the API is in
`src/llms.txt` and `openapi.json`; the decisions behind it are R26's B1 to
B3, B18 and B19 (`docs/ROADMAP.md`, issue #49).

## What there is

- **Outbound email** is a core service. Anything in the server can queue a
  message (`queueEmail`, `src/email/store.ts`): broker tracking is its first
  user; notifications, dispatch messages and invoice delivery will use the
  same queue. A message is written in the same transaction as the change that
  wants it and sent afterwards by the `email.send` job, so a request never
  waits on a mail server. Each message records what it was for (`purpose`)
  and what it was about (a load, an invoice), and has its own `Message-ID`, so
  replies can be matched to it if inbound email is ever added.
- **The server's default transport** comes from the environment (below).
- **A tenant's own SMTP server.** A tenant's administrator can set its own
  SMTP server and From address (`PUT /v1/system/email/smtp`). Its mail then
  goes through that server; without one it goes through the server's default.
- **The brand**: a tenant's display name, Reply-To address and logo
  (`/v1/system/brand`). Email, the public tracking page and the sign-in
  pages show them.

Who does what (decision B19): the tenant's own administrator (anyone holding
`system:admin`, which the owner role has and which reaches only that tenant)
sets the tenant's SMTP server, brand and logo through the API. The server's
operator sets the default transport in the environment, can stop tenants
using their own SMTP (`EMAIL_TENANT_SMTP=off`), and has the `olliefms email`
commands for support. Every other setting is split the same way:
[operator access](operator-access.md).

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `EMAIL_PROVIDER` | `off` | `smtp` sends through `SMTP_HOST`; `log` writes each message's recipient and subject (never its body) to the server log instead of sending, for development; `off` sends nothing unless a tenant has its own SMTP server. |
| `EMAIL_FROM` | none | The address the server's mail comes from, a plain address (`dispatch@mail.example.com`, no display name: each tenant's name is used). Needed with `smtp` or `log`. Its domain is also the domain of every `Message-ID`, and what the server calls itself to `SMTP_HOST` (EHLO). Pick a domain whose SPF and DKIM records allow `SMTP_HOST` to send for it, or receivers will junk the mail. |
| `SMTP_HOST` | none | The SMTP relay. Needed with `EMAIL_PROVIDER=smtp`; refused otherwise. Amazon SES, Postmark, SendGrid, Mailgun, Microsoft 365 and Google Workspace all take SMTP. |
| `SMTP_PORT` | 587 (465 with `implicit`) | |
| `SMTP_TLS` | `starttls` | `starttls` requires STARTTLS (port 587); `implicit` is TLS from the first byte (port 465); `none` is plain text and only allowed to `localhost`, `127.0.0.1` or `::1` (a local relay). TLS 1.2 or newer, certificate checked. |
| `SMTP_USER` | none | Sign-in name, if the relay needs one. |
| `SMTP_PASSWORD` or `SMTP_PASSWORD_FILE` | none | Its password, or a file holding it (read once, at the first send). Needs `SMTP_USER`. |
| `EMAIL_TENANT_SMTP` | `on` | `off` refuses tenants their own SMTP server (`409 tenant-smtp-off`) and ignores any already stored: every tenant sends through the server's default. |
| `COMPANY_THEMES` | `on` | `off` lets no company have a [theme of its own](#the-companys-own-theme) (`409 themes-off`), and hides any already stored without deleting it. Set the same on every instance. |
| `EMAIL_LOG_RETENTION_DAYS` | 30 | Messages older than this are deleted from the log, daily (`email.prune`). |
| `MODULES_SECRET_KEY` | none | Already used by modules. Also encrypts tenants' SMTP passwords and the secret of a company's [own sign-in server](company-sign-in.md); without it a tenant cannot store one (`409 secret-key-missing`). Losing it means each tenant re-enters its password. |

### Google Workspace's relay, by network address

For a server whose outgoing address never changes, with no password to keep. In
the Admin console, under Gmail's routing settings, add an SMTP relay service:
allowed senders "Only addresses in my domains", "Only accept mail from the
specified IP addresses" with the server's public address, and TLS required. Google
says a change can take up to 24 hours. Then:

```bash
EMAIL_PROVIDER=smtp
EMAIL_FROM=dispatch@example.com   # in a domain of that Workspace account
SMTP_HOST=smtp-relay.gmail.com
```

Leave `SMTP_USER` unset. Google's
[guide](https://knowledge.workspace.google.com/admin/gmail/advanced/route-outgoing-smtp-relay-messages-through-google)
has the sending limits. On a cloud platform, check that outgoing
connections leave from one reserved address (on Google Cloud Run that takes a VPC
network with Cloud NAT). When the relay refuses the address, messages stay
queued and are tried again, with its answer as the error in the email log.

## How a message is sent

1. A feature queues it: one `email_message` row (`queued`) and one
   `email.send` job, in its own transaction. An address on the tenant's
   suppression list is written as `suppressed` instead and never sent.
2. The job (delivery lane, `JOBS_DELIVERY_CONCURRENCY` at once) picks the
   transport: the tenant's own SMTP server when it has one and
   `EMAIL_TENANT_SMTP` is on, else the server's. From is the tenant's display
   name (else its tenant name) at the tenant's From address or `EMAIL_FROM`;
   Reply-To is the brand's, when set. The logo, when there is one, goes inside
   the message as an inline image (`cid:logo`), so it shows without remote
   images.
3. On success the row is `sent` with `sent_at` and which transport sent it,
   and its body is deleted (bodies can hold a secret link; the log keeps the
   subject, recipient and outcome).
4. A temporary failure (no connection, a timeout, an SMTP 4xx answer, or the
   relay refusing this server: its sign-in, its network address or a sending
   limit (5.4.5)) is tried again after about 1 minute, 5 minutes, 30 minutes, 2,
   4, 8 and 8 hours: eight tries over about a day, then `failed`.
5. A refusal for good (any other SMTP 5xx answer) marks the message `failed` at
   once. It also puts the address on the tenant's suppression list (`rejected`),
   unless the refusal was a policy (5.7.x: taken for spam, a DMARC failure, a
   group closed to outsiders), which says nothing about the next message. Bounces that arrive later by email are not read: the server
   has no inbound mail.

A tenant's own SMTP host is checked like a webhook URL: it must resolve only
to public addresses (no private, loopback, link-local or cloud metadata
address), the connection goes to the address checked, and the port must be
25, 465, 587 or 2525, with STARTTLS or implicit TLS. The server's own
`SMTP_HOST` is the operator's choice and is not restricted.

A stored password is kept only for the host and user it was given for. A `PUT`
that changes either must carry `password` again, or `null` for none; without
it the change is refused (`409 smtp-password-required`) and nothing is stored,
so one mail service's password is never sent to another's server. Changing
only the port, `tls` or the From address keeps the password.

## Egress

SMTP is plain TCP to the relay's port, not HTTP: it does not go through
`HTTPS_PROXY`. Allow outbound TCP from every instance to `SMTP_HOST:SMTP_PORT`
and, when tenants may bring their own, to public addresses on ports 25, 465,
587 and 2525. Many cloud hosts block port 25 by default; use 587 or 465.

## Multi-instance and upgrades

Any instance's job runner sends; messages are rows, so a restart loses
nothing (a message being sent when an instance dies is sent again after its
lease lapses, so a receiver may rarely see a duplicate with the same
`Message-ID`). Every instance needs the same `EMAIL_*`, `SMTP_*` and
`MODULES_SECRET_KEY`. Migration 0048 adds `email_message`,
`email_suppression` and `tenant_brand`; nothing to do on upgrade. Migration 0090 adds the brand's `main_color`, and 0102 its `menu_color`, both empty. After 0102 a company
with a main color sees its email and tracking pages change to it. Email
stays off until `EMAIL_PROVIDER` is set.

## The brand

`GET /v1/system/brand` shows it; `PATCH /v1/system/brand` sets
`displayName` (null: the tenant's name) and `replyTo`; `PUT
/v1/system/brand/logo` takes the image itself as the request body and
`DELETE` removes it. The logo must be PNG, JPEG or WebP (SVG is refused: it
can carry script), at most 512 KB and 1024 pixels each way; its type is read
from its bytes. It is kept in the database and served publicly at
`/brand/logo/<sha256>.<ext>` on the tenant's own host, cacheable for ever
(a new logo is a new URL). `mainColor`
(`PATCH /v1/system/brand`, such as `#0a7b55`; null for none) is the company's
main color, for buttons, links and what is chosen. `menuColor` is the color of
the menu and of the bars at the top; null for a deep shade of the main color.
It needs a main color, and clearing that clears both.

From these two the server works out a whole palette, light and dark, with
stronger shades for the truck tablet ([the rules](../design/company-colors.md)). A color too pale or too dark for
text or a button is moved to the nearest shade that can be read, and the
colors for late, at risk and on time never change. `GET
/v1/system/brand/palettes?mainColor=%23d3202f` shows what a color would give,
with menu colors that go with it, and changes nothing. Every signed-in app gets
the name, colors, `palette` and logo in `GET /v1/me` (`brand`); a change reaches
a running tablet within 20 seconds. An app from before the palette goes on
using the main color alone.

The built-in sign-in pages (sign-in, consent, sign-out, one-time links and
their errors) are headed by the company's logo and name on its menu color, or
its main color if it set no menu color, with buttons in the main color and
`IDP_INSTANCE_NAME` below. A change shows within 5 seconds. The words on
a button are white or black, whichever reads better on the color. Logos
stand on white, in dark mode too, so upload one made for a light background.
The default tenant shows `IDP_INSTANCE_NAME` and `IDP_LOGO_FILE` until a
display name is set, whatever else is; any other tenant has a name from the
start. A server with `OIDC_ISSUER` set has its sign-in page elsewhere.

`GET /v1/brand` gives the same name, colors, palette and logo address to anyone, with no
sign-in, so that an app's own page before sign-in can match. It also gives the
company's [theme](#the-companys-own-theme) and the path of its
[chrome module](chrome-modules.md), if it has them. Nothing else about the company
is public: Reply-To is not in it.

Email and the tracking page use the light palette, in dark mode too: a mail app
doesn't say which it shows, and logos are made for white. PDFs (invoices,
statements) stay black on white. Email templates are planned.

## The company's own theme

A company can give its apps a look of its own: the app's name, a logo for the menu, the tab's icon, a font, corners,
spacing, and a menu at the side or along the top. Its administrator (`system:admin`) uploads it in the office app
under Settings, Appearance. It is data in the office app's
[theme format](https://github.com/olliefms/olliefms-app/blob/main/docs/themes.md), never code, and the decisions are in
[company themes](../design/company-themes.md). For now the office app follows it.

- `GET /v1/system/brand/theme` shows it, and whether this server allows themes (`available`).
- `PUT /v1/system/brand/theme` replaces it whole: `{"theme": {...}, "files": {"logo.png": "<base64>"}}`. Images are PNG
  or WebP of at most 512 KB and 1024 pixels each way, fonts are WOFF2 of at most 512 KB, four at most, and all files
  together are at most 2 MB. A request can reach 3 MB, so a proxy in front has to let that through. If anything is
  wrong, nothing changes. `colors` and `brand.manifest` are refused: colors are the brand's.
- `DELETE /v1/system/brand/theme` goes back to the default look. The logo and colors stay.

`GET /v1/brand` gives the theme to anyone, and its files are public at `/brand/theme/<sha256>.<ext>` on the company's
own host, so a proxy that passes `/brand/*` needs nothing more. A company needs the right to serve its font on the
web. The theme and its files are in the company's export.

Migration 0106 adds two tables, `tenant_theme` and `tenant_theme_file`, both empty, and changes none.

## Looking into it

- `GET /v1/system/email` (or `olliefms email show`): whether the tenant can
  send, through which transport, and as whom.
- `POST /v1/system/email/test` with `{"to": "you@example.com"}` (or
  `olliefms email test --to you@example.com`): queues a test message.
- `GET /v1/system/email/messages?status=failed`: the log, newest first, with
  each message's attempts and last error (the relay's answer, cut short). No
  bodies.
- `GET /v1/system/email/suppressions`, `DELETE
  /v1/system/email/suppressions/{address}`: addresses the tenant sends
  nothing to, and taking one off once the recipient's problem is fixed.
- `olliefms email smtp unset`: removes a tenant's own SMTP server, for
  support when a tenant's settings are broken; the tenant sends through the
  server's default again.

Every change through the API or CLI writes an `admin_audit` row
(`email smtp set`, `email smtp unset`, `email suppression remove`,
`brand set`, `brand logo set`, `brand logo remove`, `brand theme set`,
`brand theme remove`) with the host, port,
user and From address, never the password.
