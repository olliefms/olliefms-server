# olliefms-server agent guide

Spec: ~/src/olliefms/olliefms-v3-spec.md. Plans: ~/src/olliefms/plans/.

Rules that are structural, not advisory:
- Access decisions live only in policies. Handlers return presented rows only.
- Every state change is a registered action. Every action writes an event in its transaction.
- Boot: migrate → bind HTTP → listener → jobs → recovery. Never do backlog work before bind.
- Within API major 1, only additive changes. Renames and removals go to /v2.
- v2 (../ollie) is a behavioural reference, not code to port.

Commands: npm test · npm run typecheck · npm run lint · npm run db:generate · npm run openapi
Tests need Docker (testcontainers Postgres with pgvector).
