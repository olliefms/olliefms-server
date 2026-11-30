# Plan (#1): `docs(adr): authentication architecture`

- **ADR:** `docs/adr/0001-auth.md`
- **Chain item:** #1
- **Needs:** none
- **Compatibility:** Docs only (declares `/v1` pre-GA until freeze)
- **State machines doc update:** No

## Goal

Agree on the target authentication and authorization architecture before writing code: OIDC resource-server core with a single configured issuer, concrete scope catalog with no runtime wildcards, `(issuer, sub)` principal directory, API-key removal in favour of service accounts, truck-bound PIN-less device credentials, an in-process `olliefms` admin CLI, and a bounded built-in OAuth 2.1 / OIDC IdP module under `src/idp/`.

## Scope Lock

### In scope
- Add `docs/adr/0001-auth.md` documenting the architecture, scope catalog and conventions, credential resolution, external issuer verification and error contract, built-in IdP specification, admin CLI, multi-IdP test matrix, delivery sequence, and open defaults.
- Amend `AGENTS.md` to record:
  - The module import boundary (`src/core/` and everything outside `src/idp/` must never import `src/idp/`; `src/idp/` imports core only via `src/core/auth/public.ts`; only composition roots `src/app.ts` and `src/cli/` dynamically load `src/idp/` when `OIDC_ISSUER` is unset; policies read scopes only).
  - That the "additive only within `/v1`" rule takes effect at GA, while breaking changes are permitted pre-GA when backed by an ADR or plan issue.
- Add per-PR plan issue drafts with scope locks and reconciliation comment drafts under `docs/adr/issue-drafts/`.

### Out of scope
- Any runtime code, schema, dependency, or `openapi.json` changes (those begin in #2).
- Posting or closing upstream issues or comments (drafts only until approved).
- Deployment-specific IdP runbooks or private CI workflows.

## Acceptance Criteria
- `docs/adr/0001-auth.md` is self-contained, consistent with `AGENTS.md` and `docs/STATE_MACHINES.md`, and free of deployment-specific names or URLs.
- `AGENTS.md` states the import boundary and pre-GA rule clearly.
- Every PR in the chain (`#1`–`#21`, including `#4a`) has a plan issue draft with an explicit scope lock, and open issues `#3`, `#7`, `#12`, `#13`, and `#19` have reconciliation comment drafts.
- `npm run lint`, `npm run typecheck`, and `npm run build` pass.
