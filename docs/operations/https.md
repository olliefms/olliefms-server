# HTTPS on your own domain

For whoever runs the server with the shipped `docker-compose.yml`. Its proxy,
Caddy, answers plain http on port 3000, on the machine itself only. Give it your addresses and it also
answers https on them, with certificates that it gets from Let's Encrypt (or
ZeroSSL) and renews by itself. The apps, phones and truck tablets need https.

For a server that only your own devices should reach, without a domain, see
[Tailscale](tailscale.md) instead. A new server needs the README's
[Quick start](../../README.md#quick-start) first.

## Before you start

- Pick an address for the server and one for each app, such as
  `api.example.com`, `fleet.example.com` and `driver.example.com`. Each app
  needs an address of its own.
- Point their DNS records (A, and AAAA if the machine has IPv6) at the machine.
- Open ports 80 and 443 to the internet, and let nothing else on the machine
  use them. Port 80 is for getting certificates and for sending visitors to https.

**The names become public.** Every certificate is listed in public certificate
logs.

## Set it up

1. In the server's folder, create `proxy/https.caddy`. Leave out an app that you
   don't host.

   ```caddyfile
   api.example.com {
   	import api
   }

   fleet.example.com {
   	reverse_proxy 127.0.0.1:8080
   }

   driver.example.com {
   	reverse_proxy 127.0.0.1:8081
   }
   ```

   Git ignores everything in `proxy/`, so an upgrade leaves it alone.

2. In `.env`:

   ```bash
   PUBLIC_BASE_URL=https://api.example.com
   # The name alone
   RP_ID=api.example.com
   # The apps' addresses
   CORS_ORIGINS=https://fleet.example.com,https://driver.example.com
   # From: openssl rand -hex 32
   TRUSTED_PROXY_SECRET=
   ```

   Sign-in from the apps works only when the first two match the https address.

   If people already use the server at another address, read
   [Changing the address](changing-address.md) first: passkeys belong to the old
   name.

3. Apply both. The restart is needed after every change in `proxy/`.

   ```bash
   docker compose up -d
   docker compose restart proxy
   ```

4. Open `https://api.example.com/v1/system/health`. The first certificate can take
   a minute. If it doesn't come, `docker compose logs proxy` says why: most often
   the DNS record or port 80. If `http://localhost:3000` on
   the machine itself stopped answering too, another program
   holds port 80 or 443, or `proxy/https.caddy` has a mistake.

Then host the [office app](https://github.com/olliefms/olliefms-app/blob/main/docs/self-hosting.md)
and the [driver app](https://github.com/olliefms/olliefms-driver/blob/main/docs/self-hosting.md)
on this machine with `-p 127.0.0.1:8080:8080` and `-p 127.0.0.1:8081:8080`, so
that only the proxy reaches them, and with `--restart unless-stopped`, so that
they come back after a reboot. Their guides run `olliefms` commands: write
`docker compose exec server olliefms` for them here.

## Good to know

- **Certificates** are kept in the `caddy` volume. Losing it only means getting
  them again, but certificate authorities limit how often, so don't delete it for
  no reason.
- **Your own proxy instead.** Stop the shipped one (`docker compose stop proxy`,
  and from then on start with `docker compose up -d server`), and send requests to
  `127.0.0.1:13000`. It has to replace `X-Forwarded-For` with the address it
  accepted, send `TRUSTED_PROXY_SECRET` in `X-OllieFMS-Proxy-Secret`, let
  uploads of `DOCUMENT_MAX_MB` through on `POST /v1/documents` (and 25 MB on `PUT /v1/imports/v2/*`, for a
  [move from v2](v2-migration.md)), and pass on
  `/v1/events/stream` and `/v1/me/changes/stream` without buffering.
  `nginx.conf.example` shows all four. Don't put it in front of port 3000: every
  person would then count as one client in the sign-in limits.
- **Upgrading** from a version without this page: port 3000 used to answer other
  computers too, over plain http, where anyone on the network can read passwords.
  Now it doesn't. If people or tablets use `http://...:3000`, put
  `PROXY_HTTP_BIND=0.0.0.0 ::` in `.env` until they have moved to the https
  address (`0.0.0.0` alone on a machine without IPv6). Then delete the line and run
  `docker compose up -d`. A proxy of yours on another machine, or in a container,
  that sends requests to port 3000 needs that line too, with the one address it uses. `docker compose up -d --build`
  builds the new server and makes the new volume. Before it, the proxy refused every document upload over 1 MiB,
  whatever `DOCUMENT_MAX_MB` said.
