# A company's own sign-in server: decisions

A record of what was chosen (2026-12-24) so that a company's people can sign in
with the accounts they already have, and why. How to set it up:
[company-sign-in.md](../operations/company-sign-in.md).

The owner asked for it, to link one hosted company to its own server, and
decided that it is **free, in the open core and in every plan**.

- **CS1. OllieFMS keeps issuing its own tokens.** The company's server is one
  more way to prove who you are, beside a password and a passkey. The apps,
  agents, tablets, roles and audit don't change, and nothing at the company's
  server has to know OllieFMS's scopes. `OIDC_ISSUER` is something else: it
  hands a whole server's sign-in to one outside issuer.
- **CS2. OpenID Connect, one provider a company.** The authorization code flow
  with PKCE (S256), a state and a nonce, and answers checked by the issuer they
  name. SAML is left out: every provider we looked at that speaks it speaks
  OpenID Connect too, and its signed XML is a long history of holes.
- **CS3. Only a signature by the provider's own key.** `HS256` is refused, though
  some providers use it until told otherwise: with it, whoever knows the client
  secret can be anybody.
- **CS4. A person is known by the provider's id for them.** (issuer, subject)
  and nothing else. An address changes hands; that id does not.
- **CS5. The first time, by an address the provider says it checked.** Only when
  `email_verified` is true and exactly one account, connected to nobody, has it.
  Whether OllieFMS itself ever checked that address does not matter: an
  administrator typed it to say who the account is for. A company can turn this
  off.
- **CS6. Never an administrator that way.** An address is not proof enough for
  the accounts that can do everything. Administrators, and anybody the address
  doesn't settle, sign in here once with the password or passkey they have, on
  the page the provider sends them back to. That connects the two for good. So
  a company's first owner needs no checked address. Somebody connected by an
  address who becomes an administrator later does the same, once.
- **CS7. Nobody gets an account by turning up.** The provider doesn't say what
  role a person has here. An administrator makes the account, with the address
  and no password, and the person's first sign-in connects it.
- **CS8. It can be made the only way in, for everyone but administrators.** Their
  password or passkey stays, so a provider that is down, gone or set up wrong
  never locks a company out. It can't be required before somebody has got in
  through it, nor while no administrator has a way of their own. That is looked at
  when it is turned on, not at every later change of roles, so the guide asks for
  two administrators with a password or passkey. Disconnecting an administrator
  by hand is refused while none has one.
- **CS9. When required, everyone goes by the provider again every few days**
  (7 unless changed, 1 to 90). Sessions and connected programs stop working until
  they do, and nothing is pushed to their phones or posted to their webhooks. So
  taking somebody off the company's server is enough: they are out
  of OllieFMS within that time, with nobody having to remember. Loosening the rule
  signs out for good whoever it kept out at that moment, so that a provider's bad
  day doesn't let former employees' old sessions back in.
- **CS10. A new issuer or client id starts over.** Everybody is disconnected and
  the secret is asked for again: ids mean nothing at another issuer, and at some
  providers nothing to another client.
- **CS11. The secret goes in and never comes out.** Encrypted with
  `MODULES_SECRET_KEY`, bound to the company, issuer and client, so a row copied
  to another company opens nothing.
- **CS12. The provider's address is a stranger's.** It is asked over https at
  public addresses only, with no redirect followed, 8 seconds and 256 KiB at
  most. `IDP_COMPANY_SIGN_IN_CIDRS` lets a deployer allow a private network.
- **CS13. One sign-in belongs to one browser.** Each step needs a state from the
  answer and a cookie of the browser that left, happens once, and is good for ten
  minutes. Both are stored as hashes.
- **CS14. Setting it takes every access there is.** Whoever chooses the provider
  can come in as anyone but an administrator, so `system:admin` alone, in a token
  narrowed to it, is not enough.
- **CS15. Turning it off always works.** The provider is asked only when it is
  new or being turned on. `olliefms idp company-sign-in off` does it on the host.
- **CS16. Signing out here leaves the company's own session alone.** People use
  it for other things.

- **CS17. Google's "verified" counts for Google's own addresses.** It also says it
  of an address elsewhere that someone once made a personal account with. For
  that issuer an address matches only at gmail.com or from a Workspace (`hd`).
- **CS18. An app that asks for a fresh sign-in gets one.** `max_age` and
  `prompt=login` go to the provider, and its `auth_time` is checked.

## A person's apps

Asked for by a company that wants a menu of its apps in its own top bar. Jim's
rule of 24 December 2026: only for someone who came in through the company's
server, and OllieFMS itself shows nothing. A company's own chrome module draws it.

- **CS19. The provider may say which apps the person has**, in a claim `apps`: a
  name, an https link and maybe an icon each. It is asked for with one more scope,
  which the administrator names; none by default. The claim is read from the ID
  token, else from userinfo, where there is room for icons.
- **CS20. The list belongs to one sign-in.** It is stored by session, never
  changes meanwhile, and goes with the session at sign-out, or within a day of it
  running out. A sign-in with a password or passkey has none. So nothing has to be
  kept fresh, and no token of the provider's is kept to ask again. What it costs:
  a new app shows after the next sign-in, and an app that outlives the browser's
  sign-in on its refresh token is without the list until then.
- **CS21. A list never fails a sign-in.** Entries that can't be used are left out,
  30 are kept, and a provider that answers `invalid_scope` is asked once more
  without the scope, so a typing mistake locks nobody out. Its size can
  still matter: an ID token over 32 KB fails the sign-in, and a userinfo answer
  over 256 KB or 8 seconds is lost whole, with an address that was only there.
- **CS22. Links only.** https, with no user name or password in them, in their
  normal form, so that whoever opens one can compare it to the letter. Icons are
  PNG or WebP inside the list, so showing it loads nothing from anywhere. A link
  gives no access: each app checks for itself.

[Okta](https://developer.okta.com/okta-sdk-java/17.0.0/apidocs/com/okta/sdk/resource/model/AppLink.html)
lists a person's apps in a launcher of its own;
[Microsoft 365](https://learn.microsoft.com/en-nz/microsoft-365/admin/manage/customize-the-app-launcher?view=o365-worldwide)
has tiles an administrator types, up to a day before they show. Where we do
better: any OpenID Connect provider that can send a claim will do, each person
gets their own list, and it is there at the sign-in it came with.

## What others do

| | [Motive](https://helpcenter.gomotive.com/hc/en-us/articles/6175453715869-Motive-Single-Sign-On-SSO) | [Samsara](https://kb.samsara.com/hc/en-us/articles/18709097464077-Single-Sign-On-SSO-Authentication) | [Fleetio](https://www.fleetio.com/pricing/plan-comparison) | OllieFMS |
| --- | --- | --- | --- | --- |
| Price | Enterprise plan | | An add-on, for at least one plan | Free |
| Protocol | SAML, OpenID Connect | SAML | SAML | OpenID Connect |
| Administrators matched | | by email | | by signing in here once |
| Removing it | | by Samsara's support | | by the company, at any time |

Where we do better: a person taken off the company's server loses OllieFMS too,
sessions and connected programs included, within a time the company chooses; an
email address never opens an administrator's account; and a company can't lock
itself out by turning it on.

## Left for later

- The provider telling us of a sign-out at once (back-channel logout), and
  accounts made and closed by it (SCIM). CS9 covers most of the need.
- Roles from the provider's groups.
