# A company's own sign-in server

A company can let its people sign in to OllieFMS at its own OpenID Connect
provider: Authentik, Keycloak, Google Workspace, Microsoft Entra, Okta and
others. The sign-in page gets a button, "Sign in with Acme". Why it works as it
does: [the decisions](../design/company-sign-in.md).

Built-in accounts only. A server with `OIDC_ISSUER` set has no accounts of its
own, and none of this ([identity providers](../identity-providers.md)).

## For the deployer

| Setting | Default | |
| --- | --- | --- |
| `MODULES_SECRET_KEY` | none | Encrypts the client secret. Without it only a public client, with no secret, can be used (`409 secret-key-missing`). Losing it means entering the secret again; until then the button answers with an error, and administrators still get in by password |
| `IDP_COMPANY_SIGN_IN_CIDRS` | empty | Private networks a provider may be on, comma-separated (`10.0.0.0/8`). Any company on the server can then make it ask addresses there, so leave it empty on a server with several companies |

The server asks the provider's address itself, over `https` with a certificate
Node trusts (`NODE_EXTRA_CA_CERTS` for one of your own). It must be able to look
the name up and reach it.

Migration 0103 adds three tables and changes none. Migration 0105 adds one, and
columns to two of those.

### Nobody can get in

Administrators always can, with their own password or passkey, under
"Administrators: sign in here". If none has one:

```sh
olliefms idp company-sign-in show
olliefms idp company-sign-in off
olliefms user password reset-link olive
```

With several companies, put `--tenant <slug>` first. `off` keeps who is connected
to whom, so it can be turned on again.

## For the company's administrator

You need the owner role, and an administrator's account on the provider.

1. **Copy the address to register.** In the office app, open **Settings**, then
   **Single sign-on**. It shows the redirect address:
   `https://<your OllieFMS address>/idp/sign-in/company/callback`.
2. **Make an application at the provider**: OpenID Connect, a web application
   (confidential client), the authorization code flow, with exactly that redirect
   address. It needs the scopes `openid`, `email` and `profile`. Note its client
   ID, its secret and the provider's issuer address.
3. **Turn it on.** Back on that page, press **Set up**. Fill in the name for the
   button, the issuer address, the client ID and the secret, then **Save**. The
   address of the provider's discovery document will do as the issuer. If the
   provider can't be used, the message says why.
4. **Try it yourself, in a private window.** Press the button and sign in at the
   provider. OllieFMS asks you to sign in once the old way too, because you are an
   administrator. After that, the button is enough.
5. **If everyone should use it**, press **Edit single sign-on** and tick **Require
   for everyone but administrators**. It can be ticked once somebody has signed in
   with the button.

### The same over the API

`GET /v1/idp/company-sign-in` answers the address to register as `redirectUri`.
This turns it on:

```http
PUT /v1/idp/company-sign-in
{
  "name": "Acme",
  "issuer": "https://auth.acme.example/application/o/olliefms/",
  "clientId": "…",
  "clientSecret": "…",
  "enabled": true
}
```

A `422 provider-unusable` says what is wrong with the provider. To require it, send
the same settings again with `"required": true` and without `clientSecret`.

### Who gets in as whom

- Someone who has used the button before is known by the provider's id for them,
  whatever their name or address is now.
- The first time, OllieFMS looks for one account with their email address, if
  the provider says it checked that address (`email_verified`).
- Otherwise, and for every administrator, the page asks them to sign in once with
  their OllieFMS password or passkey. That connects the two.
- Nobody gets an account by signing in. Make it first (`POST /v1/idp/users`) with
  their email address; it needs no password if the address will match. Check
  the address: whoever has it at your provider can come in at once, with no link.

**Match users by verified email** (`matchEmail`) can be turned off. `GET /v1/idp/users/{id}`
says whether an account is connected, how, and when it was last used.
`DELETE /v1/idp/users/{id}/company-sign-in` disconnects one and signs it out.
Someone with no password or passkey here whose address doesn't match can't get
back in until you send them a link to set one (`POST /v1/idp/users/{id}/links`).
An administrator is not disconnected while no administrator has a password or
passkey (`409 administrator-needs-own-sign-in`).

### When someone leaves

With `required` on, taking them off your provider is enough: within
`recheckDays` (7 unless you change it) their sessions and connected programs stop.
Nothing is sent to their phone or webhooks after that either. To cut them off at
once, disable the account in OllieFMS as well, which takes
effect on their next request.

Without `required`, they may still have a password here. Disable the account. The
same goes when you turn `required` off, or the host does with `off`: whoever was
kept out at that moment is signed out for good, but **a password they still know
works again**. So go through the accounts of people who left first.

Keep at least two administrators with a password or passkey of their own, and
check it before you change an administrator's role. OllieFMS makes sure of one
when you turn `required` on, and not afterwards. If the last one is lost while the
provider is down, only the host can help, with the commands above.

`required` doesn't touch administrators, truck tablets or service accounts. An
agent someone connected stops with its person's sign-in and starts again once they
have signed in.

### Notes on some providers

| Provider | |
| --- | --- |
| Authentik | Choose a **Signing Key** on the OAuth2 provider. Without one it signs with the client secret, which is refused. The issuer is `https://<host>/application/o/<application>/`. Since 2025.10 it says no address is checked; if your administrators are the ones who set addresses, a scope mapping of your own for `email` can say `email_verified: true` ([its docs](https://docs.goauthentik.io/add-secure-apps/providers/oauth2)). Otherwise people connect by signing in once |
| Google Workspace | The issuer is `https://accounts.google.com`. Make the application **Internal** in Google Cloud, so that only your Workspace's people can use it. If it is External, somebody can connect a personal Google account with their OllieFMS password and keep it after they leave. An address matches only when it is at gmail.com or from a Workspace |
| Microsoft Entra | Use your tenant's own issuer, `https://login.microsoftonline.com/<tenant id>/v2.0`, not `common`. Its [tokens](https://learn.microsoft.com/en-us/entra/identity-platform/optional-claims-reference) don't say that an address was checked, so people connect by signing in once |

### A list of the person's apps

**Additional scope** on the Single sign-on page (`appsScope` in the API) is one
scope more to request at sign-in. Most companies leave it empty. OllieFMS reads
one thing from it: a claim `apps`, the list of apps the person has at the
company, which the company's own top bar (a chrome module) can show as a menu.
OllieFMS itself shows nothing of it.

1. At the provider, add a scope, for example `apps`, that makes it send a claim
   `apps`, and **allow it for the OllieFMS client first**. A provider that answers
   `invalid_scope` is asked again without it, but one that shows an error page of
   its own stops people there.
2. In the office app, open **Settings**, **Single sign-on**, press **Edit single
   sign-on**, type the scope's name under **Additional scope** and save. Over the
   API, send the settings again with `"appsScope": "apps"`; left out of a later
   change, it stays, unless the issuer or client ID changes. Emptied, or `null`,
   it ends and the lists are deleted. Do this once every copy of the server runs
   this version.
3. Sign in with the button in a private window. `GET /v1/me/apps` (`me:read`)
   answers the list, or `null` when none came.

```json
{
  "apps": [
    { "name": "Fuel cards", "url": "https://fuel.acme.example/", "icon": "data:image/png;base64,…" }
  ]
}
```

| | |
| --- | --- |
| Where | Userinfo, whose `sub` must be the ID token's, or the ID token, which wins. A whole ID token over 32 KB fails the sign-in, so icons belong in userinfo. That may be 256 KB and take 8 seconds; past either it is lost whole, and with it an email address that is only there, so send no more than 30 apps |
| `name` | 1 to 40 characters of plain text |
| `url` | `https`, up to 2,000 characters, no user name or password. No secrets either: programs the person connected can read the list |
| `icon` | Optional: `data:image/png;base64,` or `data:image/webp;base64,`, up to 6,000 characters |
| Order, number | As sent, the first 30. An entry that can't be used is left out, and so is a second one with the same link |

The list belongs to that sign-in. It changes at the next one, and is deleted when
the person signs out, or within a day of the sign-in running out: 30 days
after the browser last came by the sign-in pages, even if the app is used daily,
and 90 days in all. The daily job needs `JOBS=on` on one server at least. Someone who came in with a password or passkey has none.

### What the provider learns, and what OllieFMS keeps

The person's browser goes to the provider, which sees that they are signing in to
OllieFMS and when. OllieFMS keeps the provider's id for them, how they were
connected and when they last came. Their name and address there are shown on the
connecting page and are deleted within a day.
With `appsScope` set, the list of their apps is kept for as long as the sign-in.
A company's [export](company-export.md) leaves all of this out, as it does
passwords.

### When it doesn't work

The page gives a reference. The server's log has it, with the reason:

| In the log | |
| --- | --- |
| `token: answered 400` or `401` | The client id, the secret or the redirect address is not what the provider has |
| `discovery: …`, `keys: …` | The provider can't be reached, or answers with an error |
| `ID token: ERR_JOSE_ALG_NOT_ALLOWED` | It signs with the client secret: give the application a signing key |
| `ID token: ERR_JWT_CLAIM_VALIDATION_FAILED` | The token is for another client or from another issuer, or a clock is more than a minute off |
| `went on without userinfo: …` | Userinfo failed, was too big or too slow. The person got in without the list, or was asked to connect if their address was only there |
| `asked for apps: …` | The provider sent no app to show. This alone never stops a sign-in. `no apps claim that is a list`: with `went on without userinfo` just before it, that is why. Otherwise check that the provider sends `apps`, by that name, for the scope, in the ID token or in a userinfo whose `sub` is the ID token's. `0 sent`: it says that this person has none. Otherwise see the rules for each entry above. No such line and no list: **Additional scope** (`appsScope`) is not set, the provider refused it (next row), or they have not signed in with the button since |
| `the provider refused the scope for apps` | **Additional scope** (`appsScope`) is not a scope the provider knows, or not allowed for the client. People get in, without the list |
| `the provider answered …` | The person gave up there, or the provider refused them |
| `the client secret can't be read …` | `MODULES_SECRET_KEY` is missing or another one: set it back, or enter the secret again |
| `the provider did not ask for the fresh sign-in …` | The app wants the person to prove themselves again, and the provider let them through on an old sign-in, or doesn't say when it was (`auth_time`) |
