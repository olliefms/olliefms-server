# Setting a company up from outside: decisions

A record of what was chosen on 2026-12-23 so that a sign-up service can bring a
new company onto a server with several tenants, and why. How to use it:
docs/operations/tenancy.md, "Setting a company up from outside". The rules are in
docs/STATE_MACHINES.md section 35.

Before this, the operator's API could add a tenant, but its first owner took a
shell on the host, its apps had no OAuth clients until someone made them by hand,
and an app on an address of its own could not call the server, since
`CORS_ORIGINS` was one exact list.

- **TP1. The owner gets a link, never a password.** The call answers a one-time
  link at the company's own address. No password passes through the sign-up service
  or an email, and the person can choose what only they know.
- **TP2. The caller sends the link.** The server sends no email here: the service
  that took the sign-up knows the person's words and brand, and a new company has
  no mail settings yet.
- **TP3. It can be repeated until the account is set up, and never after.** Emails
  get lost and addresses mistyped, so the same username may be invited again, with
  a new address. Once an owner has had a password or a passkey the answer is `owner-exists`
  for good. The database marks that moment (`user.set_up_at`), because asking what
  the owner has now would reopen a company whose owner removed a passkey. The operator's account therefore can't open a company in use, which keeps
  the split between operator and company ([operator access](../operations/operator-access.md)).
- **TP4. Not the default tenant.** An owner there holds `system:admin` where the
  operator's own account lives, so that one is still made on the host.
- **TP5. One transaction for both tenants.** The owner is written in the new tenant
  and the audit row in the operator's. Two transactions could leave an owner nobody
  recorded, or hold two connections for one request. `inTenantOf` switches the
  transaction's tenant and back, and a test lists who may call it.
- **TP6. App clients come from one file, not from the call.** Every company has the
  same apps, so they are the deployment's to declare: `IDP_TENANT_CLIENTS_FILE`, with
  `{tenant}` and `{base_url}` in the URIs. Existing companies follow a change at the
  next start, which a copy made at sign-up would not. During a rolling deployment
  an old process can put the old file back for a company it first meets then, so an
  address is changed by adding, then removing.
- **TP7. A clash is logged, not fatal.** One company using a client id for something
  else must not take that company offline, nor any other.
- **TP8. `{tenant}` in `CORS_ORIGINS` means this tenant only.** A wildcard would have
  let any company's app address, or anything else under the domain, call every
  company. The placeholder is filled with the slug of the tenant being called.

- **TP9. A policy refusal fails the email, but doesn't block the address.** A
  relay that doesn't know the server is retried, since fixing the relay fixes the
  message. Spam or DMARC refusals (5.7.x) fail at once so the office sees them, and
  the next message to that person is still sent.

Compared with other products: Alvys asks carriers to
[request a demo](https://alvys.com/sign-up) and
[says its team gets them running in days](https://alvys.com/features/easy-onboarding).
Here a small carrier can have its own address, owner and apps from one form, with
nobody to wait for.
