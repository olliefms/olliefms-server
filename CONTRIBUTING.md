# Contributing to olliefms-server

Thank you for helping. Before anything is merged, read this.

## Licensing and the CLA

olliefms-server is owned by OG Holdings US, Inc. and licensed under the GNU
Affero General Public License version 3 with the OllieFMS Module Exception
(see `COPYRIGHT`, `LICENSE` and `LICENSE-MODULE-EXCEPTION.md`).

Every contributor signs the OllieFMS Contributor License Agreement
(`docs/legal/CLA.md`) before their first pull request is merged. It lets
OG Holdings keep offering OllieFMS under this licence, change the module
exception, and offer commercial terms, which an AGPL-only contribution would
prevent. You keep the copyright in your work. To sign, post the comment that
section 7 of the agreement gives on your pull request. Until a CLA bot
records signatures automatically, a maintainer checks the comment and lists
the account, date and CLA version in `docs/legal/SIGNATORIES.md` before
merging. Pull requests opened by AI agents or bots count as contributions of
the person or entity that runs them, who must have signed.

Maintainers: do not merge a pull request with code or documentation from
anyone who has not signed, including code copied from elsewhere. Code under
another licence needs that licence to be compatible with the AGPL and with
OG Holdings' commercial terms; ask before adding it.

## How to work

Read `AGENTS.md` for the codebase's rules and `docs/ROADMAP.md` for what is
planned. A new or changed setting is documented for deployers and admins in
the same pull request (`.env.example`, the README and `docs/operations/`).
Run `npm run lint`, `npm run typecheck` and `npm test` before opening a pull
request.

## Modules

Proprietary or separately licensed modules are welcome once the module host
exists; they are covered by the module exception, not by this repository.
See `docs/legal/MODULE-INTERFACE.md` for what a module may rely on.
