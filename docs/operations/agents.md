# Agents and the MCP address

People connect their own agents (Claude, or any other MCP client) to OllieFMS
through the MCP server ([olliefms-mcp](https://github.com/olliefms/olliefms-mcp)).
The agent signs in at this server as its person and holds no more than that
person may do. This page is about the server's side: how such a client finds
the sign-in and what its tokens are good for.

## One API, two names

An MCP client asks for a token for exactly the address its user typed, path
included. So this server knows its API by two names:

| Name | Used by |
| --- | --- |
| `API_RESOURCE` (`https://fleet.example.com`) | the app, integrations, service accounts |
| `<API_RESOURCE>/mcp` (`https://fleet.example.com/mcp`) | MCP clients |

There is nothing to set. `GET /.well-known/oauth-protected-resource/mcp` names
the second in `resource`, and is otherwise the document at
`/.well-known/oauth-protected-resource`. With tenants and built-in sign-in,
each tenant's address has its own pair.

**Built-in sign-in.** The authorization server takes either name in `resource`
at authorize, token and refresh. The token is the same: its `aud`
contains `API_RESOURCE` (beside the userinfo endpoint when `openid` was asked
for) and never the `/mcp` name, so a program that checks the token itself must
look for `API_RESOURCE`.

**An external identity provider (`OIDC_ISSUER`).** `/v1` accepts either name in
`aud` when `OIDC_AUDIENCE` is unset or lists `API_RESOURCE`. When it lists only
something else (a client id, say), add `<API_RESOURCE>/mcp` to it if your
provider puts that in `aud`. The provider has to know the second name too:
[identity-providers.md](../identity-providers.md). An external provider's tokens
name one resource for the whole server, whatever the tenant
([tenancy.md](tenancy.md#addresses-and-sign-in)), so with one, agents connect at
`<API_RESOURCE>/mcp` only, not at a tenant's own address.

## Letting agents sign in without registering them

An agent has to be known to the authorization server before it can ask anyone
to sign in. You can register each one yourself (`olliefms idp client add`). Or,
with built-in sign-in, let programs identify themselves by a web address: the
way Claude's web, desktop and phone apps and Claude Code connect (OAuth *Client
ID Metadata Documents*). Off by default.

| Setting | Default | Meaning |
| --- | --- | --- |
| `IDP_CIMD` | `off` | `on` accepts an `https` address as a client id. The server fetches the document there, which gives the program's name and the addresses its answers may go to |
| `IDP_CIMD_HOSTS` | unset (`*`) | The hosts such an address may be on, comma- or space-separated: `claude.ai` for Claude alone. Whole names, no wildcard for subdomains. Unset or `*` is any public host |
| `IDP_CIMD_SCOPES` | unset (`*`) | The most such a program may be given. Unset or `*` is whatever its person holds, an administrator's `system:admin` included. A list (`trips:read, loads:read`) holds every such program to it |

Boot fails on a list without `IDP_CIMD=on`, a host written as a URL, or a scope
no person can hold. With an external identity provider these settings are
refused: that provider decides which programs it knows.

To let people use Claude and nothing else:

```bash
IDP_CIMD=on
IDP_CIMD_HOSTS=claude.ai
```

ChatGPT's programs are at `chatgpt.com`, and Cursor's, the Grok bot included, at
`cursor.com`.

**What people see.** The consent page, every time a program signs in: the host
the program is published at in the heading, the name the program gives itself
in quotation marks, the host the answer goes to when that is another, and what
it could do, in plain words. What could do lasting harm has a line of
its own (the company's settings, people, all records, money and driver pay,
tablets, webhooks); **Show details** lists every permission by name. A program on the person's own computer (Claude Code) is called that, since
any program there could use the same address; the page says to allow it only
after starting the sign-in oneself. A program's name is its own word: one that
reads as this server, as a client you registered or as a web address is not
shown.

**What a program gets.** A sign-in as its person: never more than the person
holds at each moment, less whatever `IDP_CIMD_SCOPES` leaves out. It stays
connected by a refresh token until the person is signed out or disabled, or you
stop the program (below).

**Any host, or a list?** With any host, someone can publish a document of their
own and send your people a link to a real consent page of yours. The page names
the host, and nothing happens without Allow, but a list is safer. Use one unless
people bring agents you cannot name in advance.

### Seeing and stopping them

```bash
olliefms idp client list                       # kind "metadata"
olliefms idp client disable https://claude.ai/oauth/mcp-oauth-client-metadata
```

or `GET /v1/idp/clients?kind=metadata` and
`POST /v1/idp/clients/{clientId}/disable`, the id percent-encoded. Disable to
keep a program out: it ends its refresh tokens and it stays out. Remove only
forgets it, and it is back at its next sign-in. Taking a host off
`IDP_CIMD_HOSTS`, or `IDP_CIMD=off`, refuses its programs' sign-ins and
refreshes from the next start. In every case an access token already given runs
out within `IDP_ACCESS_TOKEN_TTL`.

A change of `IDP_CIMD_SCOPES` reaches programs already connected at their next
refresh; boot writes one `idp cimd scopes` audit row when it changed any.

### Network, limits and several instances

- **Outbound:** HTTPS on port 443 to the program's host, resolved by this server
  and connected to directly. `HTTPS_PROXY` is not used, since the server must
  itself check that the address is a public one. Private and local addresses
  are always refused, and no redirect is followed. The name is looked up at the
  configured name servers; the hosts file is not read. If egress is filtered, open
  it to the hosts you listed (`claude.ai`).
- **When it is fetched:** at a program's first sign-in and once what is known has
  expired: as long as the document's `Cache-Control` says, between 5 minutes and
  a day, an hour when it says nothing. While its host does not answer, what is
  known is used until a day after it expired; a program nobody signed in with for
  longer has to wait for its host. Tokens are refreshed without fetching.
- **Limits, per tenant:** 60 programs not seen before an hour, 1000 in all. One
  that never got a token is forgotten after 7 days (a day when full), one unused
  after 90; a disabled one never is. With any host allowed, someone can use up
  the hour's 60, or name hosts that never answer (10 documents are fetched at a
  time), which keeps out new programs but not those someone already uses. A list of
  hosts prevents that.
- **Several instances and tenants:** programs are kept in the database, per
  tenant: a program disabled in one is not in another. The settings hold for
  the whole server.

### What an agent changed

A change made through an agent is its person's, and also names the program:

- `GET /v1/events?entityId=<id>` gives `clientId` beside `actorId`: the
  program's address, such as `https://claude.ai/oauth/mcp-oauth-client-metadata`,
  where a change made in the app has the app's own client id. `clientName` is its
  name: the one you gave it if you registered it, `Claude (claude.ai)` for a
  program known by its address, and `… (unverified)` for one that registered
  itself, since it chose that name. The event stream gives both too.
- `admin_audit` has it in `actor_client_id`, for changes to users, clients,
  devices and settings.

To list what programs known by an address changed in the last day, run this as a
superuser. The server's own database role sees no events outside a request, so
there it returns nothing. It reads the whole table, which may take a while on a
large one:

```sql
select tenant_id, occurred_at, type, entity_kind, entity_id, actor_id, client_id
from events
where client_id like 'https://%' and occurred_at > now() - interval '1 day'
order by id desc;
```

It is recorded from migration `0084` on; earlier rows have none. Work that follows
later from a change, done by a job, is recorded as the system's and has none. It says whose
token was used, which the program cannot choose, but any program on a person's
computer can sign in under the address of another that runs there.

### When an agent cannot connect

The person's page has a reference, and says which of three it is: this server
does not accept the program, cannot work with it, or could not check it. It does
not say why a check failed, since anyone may name an address and would learn what
this server can reach. The server's log has the reference and the reason:

| Reason | What to do |
| --- | --- |
| `… is not allowed by IDP_CIMD and IDP_CIMD_HOSTS` | If you trust the host, set `IDP_CIMD=on` and add it to `IDP_CIMD_HOSTS` when that lists any |
| `did not resolve`, `no answer within 5s`, a connection error | The server cannot reach the host: DNS or a filter on egress |
| `answered 404`, `not served as JSON`, `client_id is not the document's address`, … | The program's own document is wrong; its publisher has to fix it |
| `no supported token_endpoint_auth_method` | The program signs in with a key, which this server does not support |
| `too many new ones this hour` | Wait, or list the hosts you trust |
| `1000 exist` | Remove some you do not use (`olliefms idp client remove`) |
| `too many documents being fetched` | Try again; list the hosts you trust if it keeps happening |
| `this server's own host`, `not a usable address`, `not in a visitor's demo` | Never accepted |


## Links to files

A file too big for a conversation, or one the person is to add, goes by a link the
MCP server makes. What the link stands for (which file or upload, and the
sign-in it was made with) is kept here for it, so that every copy of the MCP server
can open it and none loses it by restarting: at `PUT`, `GET` and
`DELETE /v1/agent-links/{name}`, for that server only.

- **Sealed.** The MCP server encrypts it with a key that is only in the link. This
  database, its backups and its administrators hold a text they can't read,
  under a name that doesn't lead back to the link.
- **Short.** It ends with the access token it was made with, after 15 minutes at most, and is
  deleted within about a minute or two of that. A person has 200 at a time, 64 KB each.
- **Nothing to set.** It isn't in the history, the company export or the audit log. What
  a link does is recorded as always, as done by the person it was made for.
- **Whoever has the link can use it** until it ends, as before.

## What to route where

The MCP server answers `/mcp` on the API's own origin. Send that path to it and
everything else, `/.well-known/` and `/idp/` included, to this server. The MCP
server's own guide has the proxy configuration.

## Upgrading

Migration `0084` adds the program to events and audit rows. It rewrites nothing,
but needs each table to itself for a moment: if something holds one for 30
seconds, such as a running backup, it fails and the server does not start. Start
it again when that is done.
Migration `0083` runs at start and changes no client; sign-in by web address
stays off until `IDP_CIMD=on`. Going back to an earlier version after turning it
on: turn it off and remove the clients of kind `metadata` first, since an
earlier version does not know them.

With an external
provider, a token whose `aud` is `<API_RESOURCE>/mcp` used to be refused and is
now accepted.

## Checking it

```bash
curl https://fleet.example.com/.well-known/oauth-authorization-server/idp
# with IDP_CIMD=on: "client_id_metadata_document_supported": true
curl https://fleet.example.com/.well-known/oauth-protected-resource/mcp
```

`resource` must equal, character for character, the address people type into
their agent. If it does not, `API_RESOURCE` (or the tenant's base URL) is not
the address the server is reached at. (With an external provider only
`API_RESOURCE` counts.)
