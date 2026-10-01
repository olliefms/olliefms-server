# olliefms-server

The TypeScript rewrite of the olliefms trucking TMS (v3). A self-hosted freight
transportation management API under `/v1`, with OpenAPI at `/openapi.json`.

## Quick start

```bash
cp .env.example .env
# Set AUTH_SECRET in .env, e.g. to the output of: openssl rand -base64 32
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

## Reference

`openapi.json` in the repo root is the API contract, and `src/llms.txt` is the short overview served to
agents at `/llms.txt`.
