# Seeing how a company is set up: decisions

What was chosen on 2026-12-24, and why. The owner asked for the people who run a
hosted server to see how a company is set up when it needs support, and
confirmed: settings and usage, not loads or pay, and every look recorded. The
guide is
[../operations/operator-access.md](../operations/operator-access.md#helping-a-company).

- **SV1. An answer made for the purpose, not a key to the company.** Most
  products let support sign in as the customer, and then everything is open.
  Here the server puts together one fixed answer, field by field
  (`src/tenancy/supportView.ts`): counts, times, settings the company set
  itself, which features are on, and what isn't working. No load, pay,
  document, customer, or person's name or address is in it, so there is nothing
  to look away from. Names people type are left out as well, since they can hold
  anything: a program is given by its kind and site. The one exception is a
  truck's unit number, when its tablet is quiet, because support has to say which.
- **SV2. A failure is given as a kind.** A mail server's own words often name
  the recipient. `sign-in`, `unreachable`, `refused`, `settings`, `attachment` and `off` say
  what to do next, and what is none of them is `other`, not a guess.
- **SV3. The company sees who looked and why.** Each look needs a name and a
  reason, and writes them in the company's own history in the same transaction
  that reads: no record, no answer. Its administrators read them at
  `GET /v1/settings/support-access`, also once the company is closed, and they
  are in its export. Salesforce and Zendesk have the customer grant access and
  keep a log on their side; Samsara and Motive publish no such log. Showing every look to
  the customer without being asked is where this goes further.
- **SV4. A permission of its own, `instance:support`.** `instance:read` is held
  by programs that face strangers (sign-up) or only count trucks (billing).
  Neither should learn how a company is set up.
- **SV5. The person's name is what the calling tool says.** The server knows only
  the tool's service account. It refuses an email address, which the history would
  mask, leaving a look by nobody. The tool signs its people in and must pass the
  right name on.
- **SV7. The operator's own history says only that there was a look** (2026-12-24): the
  company, the time and the service account. It never expires, so who looked and
  why are left to the company's history, which is deleted with the company. A tool
  that needs them longer keeps its own record, with an end. A look at the default
  tenant is refused, because that history is the operator's.
- **SV6. No approval by the customer first.** Someone whose sign-in or email is
  broken can't press "allow". What is shown is little enough, and told
  afterwards. Anything more (records, or acting for them) would need asking
  first, and is not built.
