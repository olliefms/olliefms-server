# ADR-0001 Plan Issue Drafts and Reconciliation Comments

> **Status:** Drafts only — **not posted**. File upstream plan issues and reconciliation comments only when ready to open the corresponding upstream work.

These files hold the per-PR plan issues (each with a **Scope Lock**) and the reconciliation comments for existing open issues referenced by [ADR-0001](../0001-auth.md).

## Build Order (Product-Dependency Sequence)

An item starts only when everything in its **Needs** column is merged.

| Seq | Chain # | Draft | Needs | Notes |
|---|---|---|---|---|
| 1 | #1 | [pr-01-adr-auth-architecture.md](pr-01-adr-auth-architecture.md) | none | Docs only (this ADR, `AGENTS.md`, issue drafts) |
| 2 | #2 | [pr-02-concrete-scope-catalog.md](pr-02-concrete-scope-catalog.md) | none | First functional change; 86-scope catalog |
| 3 | #3 | [pr-03-policy-on-scopes.md](pr-03-policy-on-scopes.md) | #2 | Pre-GA breaking (sign-in body); `:self` & stop field rule |
| 4 | #4 | [pr-04-openapi-required-scopes.md](pr-04-openapi-required-scopes.md) | #2, #3 | Additive; `x-required-scopes`, `/v1/me` |
| 5 | #4a | [pr-04a-olliefms-cli-local-users.md](pr-04a-olliefms-cli-local-users.md) | #2 | Early CLI framework, `create-owner`, `user`, `admin_audit` |
| 6 | #5 | [pr-05-deps-better-auth-jose.md](pr-05-deps-better-auth-jose.md) | none | Owns `jose`; must land before #7 |
| 7 | #6 | [pr-06-principal-directory.md](pr-06-principal-directory.md) | #3 | `principal` table; updates `docs/STATE_MACHINES.md` |
| 8 | #7 | [pr-07-external-issuer-verifier.md](pr-07-external-issuer-verifier.md) | #5, #6 | `IssuerVerifier`, SSE `exp`; matrix (#19) starts here |
| 9 | #8 | [pr-08-provisioning-bootstrap-cli.md](pr-08-provisioning-bootstrap-cli.md) | #7, #4a | Provisioning, `OIDC_BOOTSTRAP_SUBJECT`, `principal`/`oidc` CLI |
| 10 | #9 | [pr-09-protected-resource-metadata.md](pr-09-protected-resource-metadata.md) | #8 | RFC 9728, error contract, OpenAPI schemes, `CORS_ORIGINS` |
| 11 | #10 | [pr-10-principals-admin-api.md](pr-10-principals-admin-api.md) | #8 | `/v1/principals` list/get/disable/enable |
| 12 | #11 | [pr-11-remove-api-keys.md](pr-11-remove-api-keys.md) | #8 | Pre-GA breaking; updates `docs/STATE_MACHINES.md`; supersedes #13 |
| 13 | #12 | [pr-12-truck-bound-device-credentials.md](pr-12-truck-bound-device-credentials.md) | #8 | Pre-GA breaking; must precede #18; updates `docs/STATE_MACHINES.md` |
| 14 | — | In-app rate-limiter design note (issue #3) | none | Design note prerequisite before #14 (see reconciliation comments) |
| 15 | #13 | [pr-13-extract-src-idp.md](pr-13-extract-src-idp.md) | #3, #4a | Mechanical extraction + import-boundary lint |
| 16 | #14 | [pr-14-idp-authorization-server.md](pr-14-idp-authorization-server.md) | #5, #7, #13, limiter note | Spike first; updates `docs/STATE_MACHINES.md` |
| 17 | #15 | [pr-15-idp-signin-consent-pages.md](pr-15-idp-signin-consent-pages.md) | #14 | Server-rendered `/idp` pages; carries issue #7 (ADV-10) |
| 18 | #16 | [pr-16-idp-bootstrap-admin-api.md](pr-16-idp-bootstrap-admin-api.md) | #15 | Env-file bootstrap, `/v1/idp/*`, one-time links |
| 19 | #17 | [pr-17-idp-dcr-service-accounts.md](pr-17-idp-dcr-service-accounts.md) | #14, #8 | Opt-in DCR, `client_credentials`, service-account CLI |
| 20 | #18 | [pr-18-remove-legacy-session-bearer.md](pr-18-remove-legacy-session-bearer.md) | #16, #12 | Pre-GA breaking; removes `/v1/auth/*` legacy bearer |
| 21 | #19 | [pr-19-multi-idp-matrix-docs.md](pr-19-multi-idp-matrix-docs.md) | #7 .. #17 | Hydra/Keycloak/Dex/Authentik matrix & `docs/identity-providers.md` |
| 22 | #20 | [pr-20-token-introspection-optional.md](pr-20-token-introspection-optional.md) | #7 | Optional (RFC 7662 opaque tokens); only if requested |
| 23 | #21 | [pr-21-idp-provisioning-hook-backlog.md](pr-21-idp-provisioning-hook-backlog.md) | #8 | Backlog (`OIDC_PROVISION_HOOK`); only if requested |

## Reconciliation Comments for Existing Open Issues

See [reconciliation-comments.md](reconciliation-comments.md) for draft comments targeting open issues **#13**, **#7**, **#3**, **#19**, and **#12** (plus the note on merged **#17**).

## Cross-Cutting PR Checklist

Every functional PR in this chain must:
- Regenerate `openapi.json` (`npm run openapi`) when routes or schemas change and verify zero drift.
- Pass `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build`.
- Update `docs/STATE_MACHINES.md` in the same PR whenever adding or changing states/transitions (`#6`, `#11`, `#12`, `#14`).
- Keep scope catalog, role bundles, route-walk tests, and `docs/scopes.md` in sync whenever scopes change.
