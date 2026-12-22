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

## What to route where

The MCP server answers `/mcp` on the API's own origin. Send that path to it and
everything else, `/.well-known/` and `/idp/` included, to this server. The MCP
server's own guide has the proxy configuration.

## Upgrading

No migration, and nothing changes for existing clients. With an external
provider, a token whose `aud` is `<API_RESOURCE>/mcp` used to be refused and is
now accepted.

## Checking it

```bash
curl https://fleet.example.com/.well-known/oauth-protected-resource/mcp
```

`resource` must equal, character for character, the address people type into
their agent. If it does not, `API_RESOURCE` (or the tenant's base URL) is not
the address the server is reached at. (With an external provider only
`API_RESOURCE` counts.)
