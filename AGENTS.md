# olliefms-server agent guide

API contract: openapi.json (regenerate with `npm run openapi`). Agent-facing overview: src/llms.txt.

Rules that are structural, not advisory:
- Access decisions live only in policies. Handlers return presented rows only.
- Domain tables reference `principal.id`, never `user.id`: a user is identity-provider data, and only the built-in accounts have one. Use `principalId` from the resolved principal. A built-in principal has its user's id, but never assume that outside account creation and migration 0018; find an account's principal by `(issuer, subject)` (`src/core/auth/directory.ts`). Principals are never deleted.
- A user is created only by `createUserAccount`, in the caller's transaction. A check that a user may act uses `src/idp/account.ts`, which needs the user and the principal both active. A transaction that writes both rows locks the user first.
- Authorization reads scopes only. Role names exist only in src/idp, which expands them to scopes when it resolves a principal, and in the admin CLI, which assigns them. A policy decides record reach with reachOf (src/core/auth/reach.ts) and field visibility with scopeMask (src/policy/scopeMask.ts). A stop write goes through checkStopWrite (src/policy/stopWrite.ts).
- Scope strings are declared only in src/core/auth/scopes.ts; a new scope needs a catalog entry, bundle, route declaration and regenerated docs/scopes.md (`npm run scopes`).
- registerAction adds a scoped POST route. Its handler runs in one transaction, the same one that records its Idempotency-Key response, and writes an event only when it calls writeEvent. writeEvent holds a lock until commit so event ids commit in order: call it last. Production boot registers no actions. Sign-in, device enrol, unlock, rotate and revoke, credential revoke, and principal provisioning (bootstrap, create, link) write their rows and do not write events.
- The admin CLI (src/cli/) writes admin_audit rows, never events. Every mutating command goes through `audited` (src/cli/audit.ts): one row in the change's transaction, or its own for a refusal or not-found, with detail from a per-command allow-list. Output goes through src/cli/output.ts and errors through src/cli/errors.ts, so no secret or raw database error is printed. A change that can create the first owner or remove an active one takes `lockOwners` (the IdP's, through `OwnerGuard` in the core) before any row lock.
- Boot order: migrate, seed install_id when it is missing, load the built-in identity provider and create auth (built-in mode only: a dynamic import of src/idp when `OIDC_ISSUER` is unset; a failed import fails boot), await the events LISTEN, build the app, then bind HTTP in src/index.ts. There is no job runner and no recovery pass.
- State machines, their invariants, and transition tables: docs/STATE_MACHINES.md. A change to any of them updates that file.
- Authentication architecture: docs/adr/0001-auth.md. Module import boundary: core code (`src/core/` and everything outside `src/idp/`) must never import `src/idp/`, `better-auth` or `@better-auth/*` (type imports included) and names no role; `src/idp/` may import from core only through `src/core/auth/public.ts`, plus infrastructure (`src/db`, `src/http`, the CLI framework in `src/cli`, `src/config.ts`, `src/ids.ts`); only composition roots (`src/boot.ts`, `src/cli/run.ts`) dynamically load `src/idp/`, and only when `OIDC_ISSUER` is unset. The core reaches the module through `BuiltinAccounts` (src/core/auth/builtin.ts), absent in external mode. Only `src/core/auth/builtinAccount.ts` (lock a built-in account's user row and sign it out, in either mode) and the type-only `src/policy/sensitive.ts` read the IdP's tables in `src/db/schema/auth.ts`. External mode still knows the module's routes (`src/core/http/builtinRoutes.ts`) and commands (`src/cli/builtinCommands.ts`) by name, to answer them as before; tests check both lists. Enforced by test/unit/boundary.test.ts and Biome `noRestrictedImports`. Policies read scopes only, never role names.
- One identity provider per instance, fixed by `OIDC_ISSUER`. When it is set (external mode), only that issuer's access tokens authenticate, through `IssuerVerifier` (src/core/auth/issuer.ts): better-auth is never consulted, and the sign-in and session routes are not mounted.
- Truck devices (src/core/auth/devices.ts, routes in src/core/http/devices.ts) work in both modes. A `Bearer olldv_…` is a device's, resolved before anything else and never handed to better-auth or the verifier. A device holds exactly the scopes stored at enrolment; a route about people (accounts, credentials, principals) refuses `kind: "device"` whatever it holds, and enrol, rotate and revoke refuse it too. A device secret or bearer is never stored, logged, audited or replayed: only SHA-256 hashes are written, and the secret-bearing routes refuse `Idempotency-Key`. Built-in mode refuses a compact JWS bearer and never hands one to better-auth. A refused credential answers through `signInRequired` (src/core/auth/principal.ts) on every route that needs a caller; public routes ignore it.
- Within API major 1, only additive changes once `/v1` reaches GA; renames and removals then go to `/v2`. While pre-release (pre-GA), breaking changes to `/v1` are permitted when backed by an ADR or plan issue.
- The previous olliefms (v2) is a behavioural reference, not code to port.

Commands: npm test · npm run typecheck · npm run lint · npm run db:generate · npm run openapi · npm run scopes
Tests need Docker (testcontainers Postgres with pgvector).

Action input schemas are made `.strict()` automatically by the registry
(`mountActions` in src/actions/registry.ts), so a `ZodObject` action input
rejects unknown fields with a 400 without needing `.strict()` written at
each call site.

The better-auth CLI config lives at scripts/better-auth-cli-config.ts (not
under src/, so it isn't compiled into dist): `npx auth@<installed better-auth version>
generate --config scripts/better-auth-cli-config.ts --output <file>`, then compare
the output with src/db/schema.
