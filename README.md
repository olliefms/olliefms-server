# olliefms-server

The TypeScript rewrite of the olliefms trucking TMS (v3). A self-hosted freight
transportation management API under `/v1`, with OpenAPI at `/openapi.json`.

## Quick start

```bash
cp .env.example .env
# Set AUTH_SECRET in .env, e.g. to the output of: openssl rand -base64 32
docker compose up
```

## Self-hosting

`docker compose up` starts Postgres, the API, and a Caddy proxy. The proxy is
the only published port. It sets `X-Forwarded-For`, and the API runs with
`TRUSTED_PROXY_HOPS=1`, so the API reads the client address the proxy appended.

Any other deployment needs a reverse proxy in front of the API and
`TRUSTED_PROXY_HOPS` set to how many proxies append to `X-Forwarded-For`.
With no proxy, set the hop count to 0. The API then uses the socket address
and ignores the header, because a client that connects directly can write any
value there.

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
