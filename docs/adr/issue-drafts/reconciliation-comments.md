# Reconciliation Comments for Open Upstream Issues

> **Status:** Drafts only — **not posted**. Post only after ADR-0001 is accepted and the corresponding plan issues are filed.

These comments reconcile ADR-0001 (`docs/adr/0001-auth.md`) and its PR chain (`#1`–`#21`) with open issues on `olliefms/olliefms-server`.

---

## Issue #13 — Plan (Phase 1b, task 3): API keys carry no more roles than their minter (ADV-5)

- **Overlap:** Plan PR #11 (`refactor(auth): remove API keys`)
- **Action:** Recommend closing as superseded once PR #11's plan issue is filed; no approval needed on #13.

### Draft comment

```markdown
Under ADR-0001 (`docs/adr/0001-auth.md`), user-minted `olld_` API keys are being removed outright pre-GA in favour of OAuth `client_credentials` service accounts (see plan issue for PR #11, `refactor(auth): remove API keys`).

Because the `apikey` table, `/v1/users/{id}/api-keys`, `src/auth/apiKeys.ts`, and `principalFromApiKey` are deleted in PR #11, there are no API keys left for ADV-5 to affect. This plan issue is superseded by PR #11 and does not need approval; we can close it once PR #11's plan issue is approved.
```

---

## Issue #7 — ADV-10: sign-in lockout can be used to DoS an account (and related auth/stream follow-ups)

- **Overlap:** Plan PRs #7, #13, #14, and #15
- **Action:** Carry ADV-10 into PR #15 (`feat(idp): sign-in and consent pages`) as a stated requirement; note token-endpoint impact in PR #14 and stream-expiry impact in PR #7.

### Draft comment

```markdown
Reconciling with ADR-0001 (`docs/adr/0001-auth.md`):

- **Sign-in lockout DoS (ADV-10):** In PR #13 the `auth_failure` sign-in limiter moves into the bounded built-in IdP module (`src/idp/`). ADV-10 is carried into PR #15 (`feat(idp): sign-in and consent pages`) as a stated requirement, and also applies to the built-in IdP's token endpoint in PR #14.
- **Permission changes on open SSE streams:** Under ADR-0001, authorization is scopes-only from short-lived JWT access tokens (15 minutes). PR #7 enforces stream termination at token `exp` in addition to heartbeat principal-status checks (`principal disable` ends streams within one heartbeat).
- **Live write queue and production event visibility:** Unaffected by the auth chain; remain tracked here.
```

---

## Issue #3 — In-app per-IP rate limiter (design note first)

- **Overlap:** Plan PRs #14 (`feat(idp): OAuth 2.1 / OIDC authorization server`) and #15 (`feat(idp): sign-in and consent pages`)
- **Action:** Produce the in-app rate-limiter design note before PR #14 starts.

### Draft comment

```markdown
Reconciling with ADR-0001 (`docs/adr/0001-auth.md`):

PRs #14 and #15 add built-in IdP endpoints (`/idp` authorize, token, passkey sign-in, and one-time password-reset/enrol links) as well as opt-in dynamic client registration in PR #17. A reverse-proxy-only limiter does not protect standalone deployments running without a custom rate-limiting proxy.

We are sequencing the in-app rate-limiter design note here as an explicit prerequisite before PR #14 starts, so the token, authorize, passkey, reset, and DCR endpoints share one consistent limiting strategy.
```

---

## Issue #19 — Events write lock and no-cursor streams

- **Overlap:** Plan PRs #4a (`feat(cli): olliefms CLI...`) and #16 (`feat(idp): env-file bootstrap and admin API`)
- **Action:** Confirm no conflict or added lock pressure from the auth chain.

### Draft comment

```markdown
Reconciling with ADR-0001 (`docs/adr/0001-auth.md`):

This issue is not blocked by the authentication PR chain. By design, mutating `olliefms` CLI commands (PR #4a) and built-in IdP admin operations (PR #16) write to an append-only `admin_audit` table in their own transaction and do **not** call `writeEvent`, matching the existing `AGENTS.md` rule for sign-in and credential mutations. They add no contention on `EVENTS_WRITE_LOCK`.
```

---

## Issue #12 — SSE heartbeat overlap and hidden-page cap

- **Overlap:** Plan PR #7 (`feat(auth): external issuer verifier`, SSE `exp` rule)
- **Action:** Coordinate ordering — land #12 first or fold the JWT `exp` check into the same heartbeat tick.

### Draft comment

```markdown
Reconciling with ADR-0001 (`docs/adr/0001-auth.md`):

PR #7 adds a JWT `exp` termination check to open SSE streams inside the same `streamPrincipalLive` heartbeat tick touched by this issue (and PR #12 does the same for truck-bound device credential expiry).

To avoid merge conflicts and overlapping heartbeat timers, we should either land #12 before PR #7 or fold the `exp` check directly into the updated heartbeat loop when PR #7 lands.
```

---

## Note on Merged PR #17 (`docs/STATE_MACHINES.md` and `writeEvent`-last rule)

PR #17 is already merged; no comment is needed. Its structural rule in `AGENTS.md` applies to this chain: PRs **#6** (principal directory), **#11** (API-key removal), **#12** (truck-bound device credentials), and **#14** (built-in IdP token/session states) each update `docs/STATE_MACHINES.md` in the same PR.
