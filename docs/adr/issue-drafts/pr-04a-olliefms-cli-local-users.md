# Plan (#4a): `feat(cli): olliefms CLI, create-owner and local user commands`

- **ADR:** `docs/adr/0001-auth.md` (§8)
- **Chain item:** #4a
- **Needs:** #2 (scope catalog validation; independent of OIDC and #3)
- **Compatibility:** Additive (new CLI binary and `admin_audit` table)
- **State machines doc update:** No

## Goal

Ship the in-process `olliefms` admin CLI early on the current better-auth user tables so self-hosted deployments have a first-owner bootstrap and break-glass local user administration path, while establishing the CLI framework and `admin_audit` table reused by #8, #12, #14, #16, and #17.

## Scope Lock

### In scope
- Add `olliefms` bin entry in `package.json` and `src/cli/` composition root:
  - Connects to Postgres in-process using server config (`DATABASE_URL`, etc.) without starting an HTTP server.
  - Refuses to run when migrations are pending (exit 5); supports `--migrate` under the same advisory lock as boot.
  - Supports `--json` machine output and standard exit codes (`0` ok, `1` error, `2` usage, `3` not found, `4` refused, `5` migrations pending).
  - Never accepts secrets/passwords on argv (use `--password-file` or TTY `--prompt`).
- Add append-only `admin_audit` database table and Drizzle migration (`command`, `target`, `os_user`, `result`, `created_at`). Every mutating CLI command writes one `admin_audit` row in the same transaction and writes **no `events` row** (respecting upstream #19 and `AGENTS.md`).
- Implement built-in user commands (against current better-auth tables; moved to `src/idp/cli/` in #13):
  - `olliefms create-owner --username U [--name N] [--email E] [--password-file F | --prompt] [--if-none]` (refuses exit 4 if an owner exists; `--if-none` exits 0 as no-op).
  - `olliefms user add --username U [--name N] [--email E [--email-verified]] --role R… [--scope S…] [--password-file F]` (validates `--scope` against #2's catalog, accepting short or prefixed names; rejects `*`).
  - `olliefms user list [--status active|disabled] [--role R]` and `user show <user>`.
  - `olliefms user disable <user> [--reason T]` and `user enable <user>` (revokes sessions; refuses disabling last active owner, exit 4).
  - `olliefms user role set|add|remove <user> <role>…` (refuses removing last active owner, exit 4).
  - `olliefms user scope grant|revoke|list <user> [<scope>…]` (validated against catalog; no `*`).
  - `olliefms user password set <user> [--password-file F]` (revokes sessions).
  - `olliefms user passkey list <user>` and `user passkey reset <user> [--credential ID]` (revokes sessions).
  - `olliefms user sessions revoke <user>`.
- Update `README.md` quick start with `docker compose exec server olliefms create-owner`.

### Out of scope
- `principal`, `oidc verify`, and `oidc check` commands (#8).
- `device` CLI commands (#12).
- `idp` CLI commands (#14, #17) and one-time reset/enrol links (`user password reset-link`, `user passkey reset --link`, #16).
- Extracting built-in CLI commands into `src/idp/cli/` and enforcing `managed_by_idp` in external mode (#13).
- HTTP admin routes (`/v1/principals` #10, `/v1/idp/users` #16).

## Acceptance Criteria
- Integration tests cover: `create-owner` (first owner, second-owner exit 4, `--if-none`), last-owner protection on disable/demote, catalog validation rejecting unknown scopes and `*`, `--password-file` / never reading passwords from argv, pending-migration exit 5 and `--migrate`, `--json` output, and `admin_audit` row written per mutation with zero `events` rows written.
- `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build` pass.
