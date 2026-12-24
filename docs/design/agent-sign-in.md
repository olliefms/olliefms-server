# Agent sign-in: decisions

A record of what was chosen (2026-12-22) so that people can connect their own
agents, and why. How to run it: [agents.md](../operations/agents.md).

The goal is an agent with its person's own privileges, connected by the person,
without an administrator registering each program.

- **AS1. The MCP address is a second name for the API, not a second API.**
  Agents ask for a token for `<API_RESOURCE>/mcp`, because MCP clients insist
  the resource be the address typed. The authorization server reads that as
  `API_RESOURCE`, so there is one audience, one set of consents, and no token
  exchange between the MCP server and `/v1`.
- **AS2. Programs are known by a web address.** Client ID Metadata Documents
  ([IETF draft](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document-03))
  are what Claude uses, and better than dynamic registration: the host
  is something a person can judge, and there is one entry per program rather than
  one per install.
  Dynamic registration stays for clients that know only that.
- **AS3. Off until a deployer turns it on.** It makes the server fetch an
  address a stranger chose, and lets programs nobody vetted ask people for
  access. A deployer decides that, once, in one line.
- **AS4. All a person holds, by default.** A narrower default would make every
  agent less than its person, which is the thing asked for. A deployer who
  wants less lists scopes. This is unlike dynamic registration, which never
  gives an administrator's scopes, because there a client's name is all that is
  known of it.
- **AS5. The person is asked every time.** Remembering a consent is safe when a
  program's addresses never change. A document's can. Asking each time means a
  code only ever goes to an address the person has just read. Signing in again
  is rare, since the refresh token keeps an agent connected.
- **AS6. Nothing goes to a program's addresses before Allow**, errors and
  denials included, so a published document cannot turn this server into an
  open redirector.
- **AS7. Public clients only.** Programs that prove themselves with a key
  (`private_key_jwt`) are refused with a reason in the log. Claude does not
  need it.
- **AS8. Known programs outlive an outage.** A day of grace when the host does
  not answer; none when it answers that the document is gone or wrong.
- **AS9. Client ids are unique per tenant.** The same program connects to every
  company on a server, and one company's administrator can disable it without
  touching the others.

- **AS10. A change names the program as well as the person.** Events and audit
  rows keep `actorId` as whom it was done for and add `clientId`, the program
  whose token did it. An agent acts for its person, so it is not an actor of its
  own; but "did Dana change this, or did Dana's agent?" has an answer. The id is
  stored, not the name, since a name is the program's own word and may change.

- **AS11. A program's own name is never shown bare in the history.** Whoever
  reads an event gets `clientName`, so that a dispatcher sees a name without the
  right to look programs up. A program could call itself "OllieFMS app" or a
  colleague's name. One known by its address is therefore followed by the
  address's host, which it cannot choose, and one that registered itself by
  `(unverified)`; only a name an administrator gave stands alone. This is in the
  text itself and not a flag beside it, so that an app which just prints it is
  safe. Drivers and tablets are not told who in the office did what. The consent
  page follows the rule too: its heading names the checked address, "an
  unverified program" or "a program on this computer", and the program's own
  name comes after that, quoted and cut short.

Where the draft is not followed to the letter: up to 10 KiB is read, not the 5
it recommends; and an address that failed is left alone for 10 seconds, so that
a flood of sign-ins to a dead address is not a flood of fetches.

## Compared with other products

| Product | Who may connect an agent | What it may do |
| --- | --- | --- |
| [Samsara](https://developers.samsara.com/docs/mcp) | anyone, with their own login | read only, within the person's role and tags |
| [Motive](https://helpcenter.gomotive.com/hc/en-us/articles/38105893445789-Motive-MCP-for-Claude-and-ChatGPT) | fleet admins only | reads and some changes; sees the whole fleet whatever the role |
| [Alvys](https://docs.alvys.com/docs/mcp) | companies Alvys has enabled; approved programs only | read only during its beta |
| [Auth0](https://auth0.com/docs/get-started/auth0-overview/create-applications/register-applications-with-cimd.md) (an identity provider) | programs an admin imported, or any once self-registration is on | what the tenant configures |

As those pages stood on 2026-12-22. What is better here: every person can
connect an agent, it can change what they can change and nothing more, and the
company, not the vendor, chooses whose programs may connect and the most they may
be given. Each sign-in shows whose program it is and where the answer goes, and
every change made with a token says which program made it (what a job does later,
as a consequence, is recorded as the system's).

## Limits

- With any host allowed, a stranger can use up the hourly allowance of new
  programs, or tie up their fetches. Listing hosts ends that.
- Any program on a person's computer can claim to be Claude Code, because its
  answers go to that computer. The page says so; it cannot be prevented.
