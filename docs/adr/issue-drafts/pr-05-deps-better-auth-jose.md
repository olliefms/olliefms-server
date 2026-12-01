# Plan (#5): `chore(deps): better-auth ≥1.7.29, add jose`

- **ADR:** `docs/adr/0001-auth.md` (§6, §7, §10)
- **Chain item:** #5
- **Needs:** none (**must land before #7**)
- **Compatibility:** Internal dependency update
- **State machines doc update:** No

## Goal

Install `jose` (used by `IssuerVerifier` in #7) and upgrade `better-auth` and its plugins to at least `1.7.29` to satisfy the `@better-auth/oauth-provider` peer dependency required in #14.

## Scope Lock

### In scope
- Bump `better-auth`, `@better-auth/core`, `@better-auth/api-key`, and `@better-auth/passkey` to `^1.7.29` (or latest compatible 1.7.x ≥1.7.29).
- Add `jose` to `dependencies` in `package.json` (this PR owns `jose`; #7 does not add it).
- Optionally evaluate and bump `@hono/node-server` to 2.x only if any remaining advisory is reachable in this server's runtime usage; otherwise leave untouched.
- Update `package-lock.json` and fix any minor type or API adjustments required by the `better-auth` patch bump.

### Out of scope
- Adding `@better-auth/oauth-provider` (#14) or `oidc-provider` (#7).
- Any auth behaviour changes, schema migrations, or OpenAPI changes.

## Acceptance Criteria
- `jose` is present in `package.json` `dependencies` and `better-auth` is `≥1.7.29`.
- `npm audit --omit=dev --audit-level=high` passes.
- `npm run lint`, `npm run typecheck`, `npm test`, `npm run openapi` (zero drift), `npm run build`, and the runtime Docker image gate pass.
