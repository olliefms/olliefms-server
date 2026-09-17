# olliefms-server

The TypeScript rewrite of the olliefms trucking TMS (v3). A self-hosted freight
transportation management API under `/v1`, with OpenAPI at `/openapi.json`.

## Quick start

```bash
cp .env.example .env   # or set DATABASE_URL, AUTH_SECRET, etc.
docker compose up
```

## Development

```bash
npm install
npm run dev
```

Commands:

```bash
npm test          # needs Docker (testcontainers Postgres with pgvector)
npm run typecheck
npm run lint
npm run build
npm run openapi    # writes openapi.json to the repo root
npm run db:generate
```

## Spec

See `~/src/olliefms/olliefms-v3-spec.md` in the workspace root.
